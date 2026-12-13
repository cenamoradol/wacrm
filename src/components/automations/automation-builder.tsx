'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronDown,
  Plus,
  Trash2,
  GripVertical,
  MessageSquare,
  FileText,
  Tag,
  TagIcon,
  UserCheck,
  PencilLine,
  Briefcase,
  Hourglass,
  GitBranch,
  Webhook,
  CircleSlash,
  Zap,
  Loader2,
  ArrowDown,
  ArrowUp,
  MousePointerClick,
  List,
  Sparkles,
  Image,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type {
  AccountMember,
  AutomationStepType,
  AutomationTriggerType,
  CustomField,
  InteractiveMessagePayload,
  KeywordMatchTriggerConfig,
  MessageTemplate,
  Tag as TagRecord,
} from '@/types';
import {
  InteractiveBuilder,
  blankButtonsPayload,
  blankListPayload,
} from '@/components/interactive/interactive-builder';
import { interactivePayloadPreviewText } from '@/lib/whatsapp/interactive';
import { canSendMessages } from '@/lib/auth/roles';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';
import {
  validateStepsForActivation,
  validateTriggerForActivation,
  type ValidationIssue,
} from '@/lib/automations/validate';
import { AutomationValidationPanel } from './validation-panel';

// ------------------------------------------------------------
// Types (builder-local — mirror the flattened rows we POST)
// ------------------------------------------------------------

export interface BuilderStep {
  /** Client id; the API assigns real UUIDs server-side. */
  cid: string;
  step_type: AutomationStepType;
  step_config: Record<string, unknown>;
  branches?: { yes: BuilderStep[]; no: BuilderStep[] };
}

export interface BuilderInitial {
  id?: string;
  name: string;
  description: string;
  trigger_type: AutomationTriggerType;
  trigger_config: Record<string, unknown>;
  is_active: boolean;
  steps: BuilderStep[];
}

// ------------------------------------------------------------
// Step metadata — one source of truth for icon + label + border color
// ------------------------------------------------------------

interface StepMeta {
  label: string;
  icon: typeof Zap;
  /** Left-border accent color per spec. */
  border: string;
}

const STEP_META: Record<AutomationStepType, StepMeta> = {
  send_message: {
    label: 'send_message',
    icon: MessageSquare,
    border: 'border-l-primary',
  },
  send_buttons: {
    label: 'send_buttons',
    icon: MousePointerClick,
    border: 'border-l-primary',
  },
  send_list: { label: 'send_list', icon: List, border: 'border-l-primary' },
  send_template: {
    label: 'send_template',
    icon: FileText,
    border: 'border-l-primary',
  },
  add_tag: { label: 'add_tag', icon: Tag, border: 'border-l-primary' },
  remove_tag: {
    label: 'remove_tag',
    icon: TagIcon,
    border: 'border-l-primary',
  },
  assign_conversation: {
    label: 'assign_conversation',
    icon: UserCheck,
    border: 'border-l-primary',
  },
  update_contact_field: {
    label: 'update_contact_field',
    icon: PencilLine,
    border: 'border-l-primary',
  },
  create_deal: {
    label: 'create_deal',
    icon: Briefcase,
    border: 'border-l-primary',
  },
  wait: { label: 'wait', icon: Hourglass, border: 'border-l-border' },
  condition: {
    label: 'condition',
    icon: GitBranch,
    border: 'border-l-amber-500',
  },
  send_webhook: {
    label: 'send_webhook',
    icon: Webhook,
    border: 'border-l-primary',
  },
  close_conversation: {
    label: 'close_conversation',
    icon: CircleSlash,
    border: 'border-l-primary',
  },
  llm_draft_message: {
    label: 'llm_draft_message',
    icon: Sparkles,
    border: 'border-l-primary',
  },
  extract_vars: {
    label: 'extract_vars',
    icon: Sparkles,
    border: 'border-l-primary',
  },
  send_images: {
    label: 'send_images',
    icon: Image,
    border: 'border-l-primary',
  },
};

const ADDABLE_STEPS: AutomationStepType[] = [
  'send_message',
  'send_buttons',
  'send_list',
  'send_template',
  'add_tag',
  'remove_tag',
  'assign_conversation',
  'update_contact_field',
  'create_deal',
  'wait',
  'condition',
  'send_webhook',
  'llm_draft_message',
  'extract_vars',
  'send_images',
  'close_conversation',
];

const TRIGGER_OPTIONS: { value: AutomationTriggerType }[] = [
  { value: 'new_message_received' },
  { value: 'first_inbound_message' },
  { value: 'keyword_match' },
  { value: 'interactive_reply' },
  { value: 'new_contact_created' },
  { value: 'conversation_assigned' },
  { value: 'tag_added' },
  { value: 'time_based' },
  { value: 'llm_condition' },
];

function cid(): string {
  return (
    'c_' +
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36))
  );
}

// The send_buttons / send_list step_config IS an InteractiveMessagePayload,
// but step_config is typed generically as Record<string, unknown>. These two
// helpers hold the single unavoidable structural cast in one place so a
// payload-shape change has one seam to update instead of four scattered
// `as unknown as` sites.
function toStepConfig(p: InteractiveMessagePayload): Record<string, unknown> {
  return p as unknown as Record<string, unknown>;
}
function asInteractive(
  cfg: Record<string, unknown>
): InteractiveMessagePayload {
  return cfg as unknown as InteractiveMessagePayload;
}

function blankConfig(type: AutomationStepType): Record<string, unknown> {
  switch (type) {
    case 'send_message':
      return { text: '', list_path: '', item_template: '' };
    case 'send_buttons':
      return toStepConfig(blankButtonsPayload());
    case 'send_list':
      return toStepConfig(blankListPayload());
    case 'send_template':
      return { template_name: '', language: 'en_US' };
    case 'add_tag':
    case 'remove_tag':
      return { tag_id: '' };
    case 'assign_conversation':
      return { mode: 'round_robin' };
    case 'update_contact_field':
      return { field: 'name', value: '' };
    case 'create_deal':
      return { pipeline_id: '', stage_id: '', title: '', value: 0 };
    case 'wait':
      return { amount: 1, unit: 'hours' };
    case 'condition':
      return { subject: 'tag_presence', operand: '', value: '' };
    case 'send_webhook':
      return {
        url: '',
        headers: {},
        body_template: '',
        method: 'POST',
        query_params: {},
      };
    case 'llm_draft_message':
      return { prompt: '' };
    case 'extract_vars':
      return { prompt: '', fields: {} };
    case 'send_images':
      return { image_path: '', caption: '', max_images: 5 };
    case 'close_conversation':
      return {};
    default:
      return {};
  }
}

// ------------------------------------------------------------
// Account resources (tags, members, approved templates, pipelines)
//
// Loaded once at the builder root and shared via context so the
// tag / agent / template pickers below can offer existing resources
// by name instead of asking the user to paste raw UUIDs. Every picker
// falls back to a raw input when its list is empty (fresh account or
// an older deployment), so an automation is always authorable.
// ------------------------------------------------------------

interface AutomationResources {
  tags: TagRecord[];
  members: AccountMember[];
  templates: MessageTemplate[];
  customFields: CustomField[];
  pipelines: PipelineOption[];
  stages: PipelineStageOption[];
}

interface PipelineOption {
  id: string;
  name: string;
}

interface PipelineStageOption {
  id: string;
  name: string;
  pipeline_id: string;
  position: number;
}

const ResourcesContext = createContext<AutomationResources>({
  tags: [],
  members: [],
  templates: [],
  customFields: [],
  pipelines: [],
  stages: [],
});

function useResources(): AutomationResources {
  return useContext(ResourcesContext);
}

function ResourcesProvider({ children }: { children: ReactNode }) {
  const [tags, setTags] = useState<TagRecord[]>([]);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [pipelines, setPipelines] = useState<PipelineOption[]>([]);
  const [stages, setStages] = useState<PipelineStageOption[]>([]);

  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();

    // Tags, templates and custom fields come straight from the DB — RLS
    // scopes them to the caller's account. Only APPROVED templates can
    // actually be sent (anything else 400s at send time), matching the
    // broadcast picker.
    void (async () => {
      const [tagsRes, templatesRes, customFieldsRes, pipelinesRes, stagesRes] =
        await Promise.all([
          supabase.from('tags').select('*').order('name'),
          supabase
            .from('message_templates')
            .select('*')
            .eq('status', 'APPROVED')
            .order('name'),
          supabase.from('custom_fields').select('*').order('field_name'),
          supabase.from('pipelines').select('id, name').order('name'),
          supabase
            .from('pipeline_stages')
            .select('id, name, pipeline_id, position')
            .order('position'),
        ]);
      if (cancelled) return;
      setTags((tagsRes.data as TagRecord[] | null) ?? []);
      setTemplates((templatesRes.data as MessageTemplate[] | null) ?? []);
      setCustomFields((customFieldsRes.data as CustomField[] | null) ?? []);
      setPipelines((pipelinesRes.data as PipelineOption[] | null) ?? []);
      setStages((stagesRes.data as PipelineStageOption[] | null) ?? []);
    })();

    // Members go through the API so we inherit its email-visibility
    // rules (agents/viewers don't see emails). Unreachable on older
    // deployments → pickers fall back to a raw agent-id input.
    void (async () => {
      try {
        const res = await fetch('/api/account/members', { cache: 'no-store' });
        if (!res.ok) return;
        const json = (await res.json()) as { members?: AccountMember[] };
        if (!cancelled) setMembers(json.members ?? []);
      } catch {
        // Members endpoint absent — caller falls back to raw input.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ResourcesContext.Provider
      value={{ tags, members, templates, customFields, pipelines, stages }}
    >
      {children}
    </ResourcesContext.Provider>
  );
}

const SELECT_CLASS =
  'w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none';

/** Tag dropdown by name + color, storing the tag's id. Falls back to a
 *  raw id input when no tags exist yet. */
function TagSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { tags } = useResources();
  if (tags.length === 0) {
    return (
      <Input
        placeholder={t('tags.placeholder')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    );
  }
  const selected = tags.find((t) => t.id === value);
  return (
    <div className="flex items-center gap-2">
      <span
        className="border-border h-3 w-3 shrink-0 rounded-full border"
        style={{ backgroundColor: selected?.color ?? 'transparent' }}
        aria-hidden
      />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">{t('tags.select')}</option>
        {tags.map((tg) => (
          <option key={tg.id} value={tg.id}>
            {tg.name}
          </option>
        ))}
        {/* Preserve a saved tag that's since been deleted so editing an
            existing automation doesn't silently drop it. */}
        {value && !selected && (
          <option value={value}>{t('tags.unknown', { id: value })}</option>
        )}
      </select>
    </div>
  );
}

/** Contact-field dropdown for "Update Contact Field": built-in columns plus
 *  any account custom fields (stored as `custom:<id>`). A saved custom field
 *  that's since been deleted is preserved as a labelled option so editing an
 *  existing automation doesn't silently drop it. */
function ContactFieldSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { customFields } = useResources();
  const customValue = value.startsWith('custom:') ? value : '';
  const knownCustom =
    customValue && customFields.some((f) => `custom:${f.id}` === customValue);
  return (
    <select
      value={value || 'name'}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="name">{t('fields.name')}</option>
      <option value="email">{t('fields.email')}</option>
      <option value="company">{t('fields.company')}</option>
      {customFields.length > 0 && (
        <optgroup label={t('fields.customFields')}>
          {customFields.map((f) => (
            <option key={f.id} value={`custom:${f.id}`}>
              {f.field_name}
            </option>
          ))}
        </optgroup>
      )}
      {customValue && !knownCustom && (
        <option value={customValue}>
          {t('fields.unknown', { id: customValue })}
        </option>
      )}
    </select>
  );
}

/** Agent dropdown by name, storing the member's user_id. Falls back to
 *  a raw id input when the member list is unavailable. */
function AgentSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { members } = useResources();
  if (members.length === 0) {
    return (
      <Input
        placeholder={t('agents.placeholder')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    );
  }
  const selected = members.find((m) => m.user_id === value);
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">{t('agents.select')}</option>
      {members.map((m) => (
        <option key={m.user_id} value={m.user_id}>
          {m.full_name || m.email || m.user_id}
        </option>
      ))}
      {value && !selected && (
        <option value={value}>{t('agents.unknown', { id: value })}</option>
      )}
    </select>
  );
}

/**
 * Multi-select of the team members that participate in auto-assignment.
 *
 * `value === undefined` means "no explicit list" — every member who can
 * reply participates (the original behaviour), so the box shows every
 * eligible member checked. The first edit writes the list explicitly,
 * after which unchecked members are skipped by the rotation.
 *
 * Viewers are not offered: they are read-only and can't reply, so they
 * must never receive a conversation.
 */
function ParticipantMultiSelect({
  value,
  onChange,
  t,
}: {
  value: string[] | undefined;
  onChange: (ids: string[]) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { members } = useResources();
  const eligible = members.filter((m) => canSendMessages(m.role));
  if (eligible.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        {t('agents.placeholder', { defaultValue: 'No team members yet' })}
      </p>
    );
  }
  const selected = value ?? eligible.map((m) => m.user_id);
  const toggle = (id: string) =>
    onChange(
      selected.includes(id)
        ? selected.filter((x) => x !== id)
        : [...selected, id]
    );
  return (
    <div className="border-border bg-muted max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
      {eligible.map((m) => (
        <label
          key={m.user_id}
          className="text-foreground flex cursor-pointer items-center gap-2 text-xs"
        >
          <input
            type="checkbox"
            checked={selected.includes(m.user_id)}
            onChange={() => toggle(m.user_id)}
            className="accent-primary h-3.5 w-3.5"
          />
          <span>{m.full_name || m.email || m.user_id}</span>
        </label>
      ))}
    </div>
  );
}

/** Pipeline + stage picker for Create Deal. The automation stores ids because
 *  the engine writes directly to deals, but authors should choose by name. */
function DealPipelineFields({
  pipelineId,
  stageId,
  onChange,
  t,
}: {
  pipelineId: string;
  stageId: string;
  onChange: (patch: { pipeline_id: string; stage_id: string }) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { pipelines, stages } = useResources();

  if (pipelines.length === 0) {
    return (
      <>
        <FieldBlock label={t('pipelines.pipelineIdLabel')}>
          <Input
            value={pipelineId}
            onChange={(e) =>
              onChange({ pipeline_id: e.target.value, stage_id: stageId })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t('pipelines.stageIdLabel')}>
          <Input
            value={stageId}
            onChange={(e) =>
              onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    );
  }

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId);
  const stageOptions = stages.filter((s) => s.pipeline_id === pipelineId);
  const selectedStage = stageOptions.find((s) => s.id === stageId);

  return (
    <>
      <FieldBlock label={t('pipelines.pipelineLabel')}>
        <select
          value={pipelineId}
          onChange={(e) => {
            const nextPipelineId = e.target.value;
            const firstStage = stages.find(
              (s) => s.pipeline_id === nextPipelineId
            );
            onChange({
              pipeline_id: nextPipelineId,
              stage_id: firstStage?.id ?? '',
            });
          }}
          className={SELECT_CLASS}
        >
          <option value="">{t('pipelines.selectPipeline')}</option>
          {pipelines.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {pipelineId && !selectedPipeline && (
            <option value={pipelineId}>
              {t('pipelines.unknownPipeline', { id: pipelineId })}
            </option>
          )}
        </select>
      </FieldBlock>
      <FieldBlock label={t('pipelines.stageLabel')}>
        <select
          value={stageId}
          onChange={(e) =>
            onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
          }
          className={SELECT_CLASS}
          disabled={!pipelineId || stageOptions.length === 0}
        >
          <option value="">
            {pipelineId
              ? t('pipelines.selectStage')
              : t('pipelines.selectPipelineFirst')}
          </option>
          {stageOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          {stageId && pipelineId && !selectedStage && (
            <option value={stageId}>
              {t('pipelines.unknownStage', { id: stageId })}
            </option>
          )}
        </select>
      </FieldBlock>
    </>
  );
}

/** Template dropdown showing approved templates by name + language,
 *  storing both template_name and language. Falls back to manual name +
 *  language inputs when no approved templates are synced yet. */
function SendTemplateFields({
  templateName,
  language,
  onChange,
  t,
}: {
  templateName: string;
  language: string;
  onChange: (patch: { template_name: string; language: string }) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { templates } = useResources();

  if (templates.length === 0) {
    return (
      <>
        <FieldBlock label={t('templates.templateNameLabel')}>
          <Input
            value={templateName}
            onChange={(e) =>
              onChange({ template_name: e.target.value, language })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t('templates.languageLabel')}>
          <Input
            value={language}
            onChange={(e) =>
              onChange({
                template_name: templateName,
                language: e.target.value,
              })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    );
  }

  // Encode name + language in the option value so two templates that
  // share a name across languages stay distinct.
  const toValue = (name: string, lang: string) => `${name}::${lang}`;
  const current = templateName ? toValue(templateName, language) : '';
  const hasMatch = templates.some(
    (t) => toValue(t.name, t.language ?? 'en_US') === current
  );

  return (
    <FieldBlock label={t('templates.templateLabel')}>
      <select
        value={current}
        onChange={(e) => {
          const [name, lang] = e.target.value.split('::');
          onChange({ template_name: name ?? '', language: lang ?? '' });
        }}
        className={SELECT_CLASS}
      >
        <option value="">{t('templates.select')}</option>
        {templates.map((tmpl) => {
          const lang = tmpl.language ?? 'en_US';
          return (
            <option key={tmpl.id} value={toValue(tmpl.name, lang)}>
              {tmpl.name} ({lang})
            </option>
          );
        })}
        {current && !hasMatch && (
          <option value={current}>
            {t('templates.unknown', {
              name: templateName,
              lang: language || t('templates.unknownLang'),
            })}
          </option>
        )}
      </select>
    </FieldBlock>
  );
}

// ------------------------------------------------------------
// Main builder component
// ------------------------------------------------------------

function nonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

export function AutomationBuilder({ initial }: { initial: BuilderInitial }) {
  const router = useRouter();
  const t = useTranslations('Automations.builder');
  const isEditing = !!initial.id;
  const [state, setState] = useState<BuilderInitial>(initial);
  const [saving, setSaving] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Mirror the server's activation gate (validate.ts) on the client so
  // the Save button is disabled while there are fixable issues and the
  // user sees a hint instead of an opaque 400 toast on click.
  // Inactive drafts are allowed to have issues — they're not blocked.
  // ponytail: same gate as src/app/api/automations/[id]/route.ts — keep in sync if you add new validation rules.
  const activationIssues = useMemo<ValidationIssue[]>(() => {
    if (!state.is_active) return [];
    return [
      ...validateTriggerForActivation(state.trigger_type, state.trigger_config),
      ...validateStepsForActivation(state.steps as never),
    ];
  }, [state.is_active, state.trigger_type, state.trigger_config, state.steps]);
  const activationBlocked = state.is_active && activationIssues.length > 0;

  function patchTop<K extends keyof BuilderInitial>(
    key: K,
    value: BuilderInitial[K]
  ) {
    setState((s) => ({ ...s, [key]: value }));
  }

  // --- Step tree mutations (immutable) ---

  function updateStep(
    path: StepPath,
    updater: (s: BuilderStep) => BuilderStep
  ) {
    setState((s) => ({ ...s, steps: mapAtPath(s.steps, path, updater) }));
  }

  function addStepAt(
    parent: ParentScope,
    index: number,
    type: AutomationStepType
  ) {
    const node: BuilderStep = {
      cid: cid(),
      step_type: type,
      step_config: blankConfig(type),
      branches: type === 'condition' ? { yes: [], no: [] } : undefined,
    };
    setState((s) => ({ ...s, steps: insertAt(s.steps, parent, index, node) }));
    setExpandedId(node.cid);
  }

  function deleteStepAt(path: StepPath) {
    setState((s) => ({ ...s, steps: removeAt(s.steps, path) }));
  }

  function moveStepAt(path: StepPath, direction: -1 | 1) {
    setState((s) => ({ ...s, steps: moveAt(s.steps, path, direction) }));
  }

  async function save() {
    setSaving(true);
    try {
      const payload = {
        name: state.name || 'Untitled automation',
        description: state.description || null,
        trigger_type: state.trigger_type,
        trigger_config: state.trigger_config,
        is_active: state.is_active,
        steps: toApiSteps(state.steps),
      };

      const res = isEditing
        ? await fetch(`/api/automations/${initial.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch(`/api/automations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });

      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        // If the server blocked activation with validation issues,
        // surface the first concrete problem so the user can fix it
        // without opening DevTools for the full array.
        const firstIssue: { path?: string; message?: string } | undefined =
          body?.issues?.[0];
        if (firstIssue?.message) {
          toast.error(firstIssue.message, {
            description: firstIssue.path ? `at ${firstIssue.path}` : undefined,
          });
        } else {
          toast.error(body?.error ?? t('toasts.saveFailed'));
        }
        return;
      }
      toast.success(isEditing ? t('toasts.saved') : t('toasts.created'));
      if (!isEditing && body?.automation?.id) {
        router.replace(`/automations/${body.automation.id}/edit`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="bg-background fixed inset-0 flex flex-col">
      {/* Top bar. At sub-sm widths the "Active" label is hidden and the
          switch moves to the right of the save button, so the name input
          gets maximum width. */}
      <header className="border-border bg-card/80 flex flex-shrink-0 items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        <button
          type="button"
          onClick={() => router.push('/automations')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md transition-colors"
          aria-label={t('backToAutomations')}
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <input
          value={state.name}
          onChange={(e) => patchTop('name', e.target.value)}
          placeholder={t('untitled')}
          className="text-foreground placeholder:text-muted-foreground focus:bg-muted min-w-0 flex-1 rounded-md bg-transparent px-2 py-1 text-sm font-semibold focus:outline-none sm:text-base"
        />
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <span className="hidden sm:inline">{t('active')}</span>
          <Switch
            checked={state.is_active}
            onCheckedChange={(v) => patchTop('is_active', !!v)}
            aria-label={t('activeAria')}
          />
        </div>
        <Button
          onClick={save}
          disabled={saving || activationBlocked}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {isEditing ? t('save') : t('saveDraft')}
        </Button>
        {activationBlocked && (
          <span className="text-destructive hidden text-xs font-medium sm:inline">
            {activationIssues.length === 1
              ? '1 issue to fix'
              : `${activationIssues.length} issues to fix`}
          </span>
        )}
      </header>

      {/* Inline validation panel — surfaces every issue inline so users
          see exactly which field to fix (the previous "N issues to fix"
          counter in the header didn't tell them which field). */}
      {state.is_active && (
        <div className="mx-auto w-full max-w-2xl px-4 pt-4">
          <AutomationValidationPanel issues={activationIssues} />
        </div>
      )}

      {/* Canvas */}
      <div className="relative flex-1 overflow-y-auto">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] [background-size:20px_20px]" />
        <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-0 px-4 py-10">
          <ResourcesProvider>
            <TriggerCard
              type={state.trigger_type}
              config={state.trigger_config}
              onTypeChange={(tVal) => patchTop('trigger_type', tVal)}
              onConfigChange={(c) => patchTop('trigger_config', c)}
              t={t}
            />
            <StepList
              steps={state.steps}
              parentPath={[]}
              expandedId={expandedId}
              setExpandedId={setExpandedId}
              updateStep={updateStep}
              addStepAt={addStepAt}
              deleteStepAt={deleteStepAt}
              moveStepAt={moveStepAt}
            />
          </ResourcesProvider>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// Trigger card
// ------------------------------------------------------------

function TriggerCard({
  type,
  config,
  onTypeChange,
  onConfigChange,
  t,
}: {
  type: AutomationTriggerType;
  config: Record<string, unknown>;
  onTypeChange: (t: AutomationTriggerType) => void;
  onConfigChange: (c: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const [open, setOpen] = useState(false);
  return (
    // Card width: full on mobile, fixed 320px on sm+. The canvas wrapper
    // (max-w-2xl + px-4) keeps this tidy on tablet/desktop.
    <div className="z-10 w-full max-w-[320px] sm:w-80">
      <div className="border-border bg-card rounded-lg border border-l-4 border-l-blue-500 shadow-lg">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 px-4 py-3 text-left"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-blue-500/10 text-blue-400">
            <Zap className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11px] tracking-wide text-blue-300 uppercase">
              {t('trigger')}
            </div>
            <div className="text-foreground truncate text-sm font-medium">
              {t(`triggers.${type}.label`)}
            </div>
          </div>
          <ChevronDown
            className={cn(
              'text-muted-foreground h-4 w-4 transition-transform',
              open && 'rotate-180'
            )}
          />
        </button>
        {open && (
          <div className="border-border space-y-3 border-t px-4 py-3">
            <div>
              <label className="text-muted-foreground mb-1 block text-xs font-medium">
                {t('triggerType')}
              </label>
              <select
                value={type}
                onChange={(e) =>
                  onTypeChange(e.target.value as AutomationTriggerType)
                }
                className="border-border bg-muted text-foreground focus:border-primary w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
              >
                {TRIGGER_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {t(`triggers.${o.value}.label`)}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground mt-1 text-[11px]">
                {t(`triggers.${type}.hint`)}
              </p>
            </div>
            {type === 'keyword_match' && (
              <KeywordMatchConfig
                config={config as unknown as KeywordMatchTriggerConfig}
                onChange={onConfigChange}
                t={t}
              />
            )}
            {type === 'interactive_reply' && (
              <InteractiveReplyConfig
                config={config}
                onChange={onConfigChange}
                t={t}
              />
            )}
            {type === 'tag_added' && (
              <div>
                <label className="text-muted-foreground mb-1 block text-xs font-medium">
                  Tag
                </label>
                <TagSelect
                  value={(config.tag_id as string) ?? ''}
                  onChange={(v) => onConfigChange({ ...config, tag_id: v })}
                  t={t}
                />
              </div>
            )}
            {type === 'time_based' && (
              <div>
                <label className="text-muted-foreground mb-1 block text-xs font-medium">
                  {t('schedule')}
                </label>
                <Input
                  placeholder="Cron expression or HH:mm"
                  value={(config.schedule as string) ?? ''}
                  onChange={(e) =>
                    onConfigChange({ ...config, schedule: e.target.value })
                  }
                  className="bg-muted text-foreground"
                />
                <p className="text-muted-foreground mt-1 text-[11px]">
                  {t('scheduleHint')}
                </p>
              </div>
            )}
            {type === 'llm_condition' && (
              <div>
                <label className="text-muted-foreground mb-1 block text-xs font-medium">
                  {t('conditionPromptLabel')}
                </label>
                <Textarea
                  value={(config.condition_prompt as string) ?? ''}
                  onChange={(e) =>
                    onConfigChange({
                      ...config,
                      condition_prompt: e.target.value,
                    })
                  }
                  placeholder={t('conditionPromptPlaceholder')}
                  className="bg-muted text-foreground min-h-20"
                />
                <p className="text-muted-foreground mt-1 text-[11px]">
                  {t('conditionPromptHint')}
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function KeywordMatchConfig({
  config,
  onChange,
  t,
}: {
  config: KeywordMatchTriggerConfig;
  onChange: (c: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const keywords = config?.keywords ?? [];
  // Keep a local draft string so the comma and trailing space aren't
  // stripped on every keystroke (which made multi-word, comma-separated
  // entry like "SEO, search engine optimization" impossible to type).
  // We only parse into the keywords array on blur, then re-display the
  // cleaned, rejoined form. Seeded once on mount; this component remounts
  // when the trigger type changes, so the seed stays in sync.
  const [draft, setDraft] = useState(keywords.join(', '));

  // Persist the default the <select> displays. The dropdown falls back to
  // "contains" for display, but leaving it untouched would otherwise omit
  // match_type from the saved config — and activation validation then
  // rejected it (trigger.match_type). Seed once on mount; the component
  // remounts when the trigger type changes, matching the keywords draft.
  useEffect(() => {
    if (config?.match_type == null) {
      onChange({ ...config, match_type: 'contains' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function commit() {
    const parsed = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    setDraft(parsed.join(', '));
    onChange({ ...config, keywords: parsed });
  }

  return (
    <div className="space-y-2">
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          {t('keywords')}
        </label>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
          }}
          placeholder={t('keywordsHint')}
          className="bg-muted text-foreground"
        />
      </div>
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          {t('config.matchType')}
        </label>
        <select
          value={config?.match_type ?? 'contains'}
          onChange={(e) =>
            onChange({
              ...config,
              match_type: e.target.value as 'exact' | 'contains',
            })
          }
          className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
        >
          <option value="contains">{t('config.matchContains')}</option>
          <option value="exact">{t('config.matchExact')}</option>
        </select>
      </div>
    </div>
  );
}

function InteractiveReplyConfig({
  config,
  onChange,
  t,
}: {
  config: Record<string, unknown>;
  onChange: (c: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const ids = (config?.reply_ids as string[] | undefined) ?? [];
  // Same local-draft-then-commit pattern as KeywordMatchConfig so
  // commas + spaces survive keystrokes.
  const [draft, setDraft] = useState(ids.join(', '));

  function commit() {
    const parsed = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    setDraft(parsed.join(', '));
    onChange({ ...config, reply_ids: parsed });
  }

  return (
    <div>
      <label className="text-muted-foreground mb-1 block text-xs font-medium">
        {t('replyIds')}
      </label>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }}
        placeholder={t('replyIdsHint')}
        className="bg-muted text-foreground font-mono"
      />
      <p className="text-muted-foreground mt-1 text-[11px]">
        {t('replyIdsHelp')}
      </p>
    </div>
  );
}

// ------------------------------------------------------------
// Step list + card + connectors
// ------------------------------------------------------------

type ParentScope =
  | { kind: 'root' }
  | { kind: 'branch'; parentCid: string; branch: 'yes' | 'no' };

type StepPath = (
  | { kind: 'root'; index: number }
  | { kind: 'branch'; parentCid: string; branch: 'yes' | 'no'; index: number }
)[];

interface StepListProps {
  steps: BuilderStep[];
  parentPath: StepPath;
  /** Optional override for the parent scope — used by ConditionBranches
   *  so the path stays clean (one branch marker, not two). When omitted,
   *  parentScope is derived from `parentPath[length-1]`. */
  parentScope?: ParentScope;
  expandedId: string | null;
  setExpandedId: (id: string | null) => void;
  updateStep: (
    path: StepPath,
    updater: (s: BuilderStep) => BuilderStep
  ) => void;
  addStepAt: (
    parent: ParentScope,
    index: number,
    type: AutomationStepType
  ) => void;
  deleteStepAt: (path: StepPath) => void;
  moveStepAt: (path: StepPath, direction: -1 | 1) => void;
}

function StepList(props: StepListProps) {
  const {
    steps,
    parentPath,
    parentScope: parentScopeOverride,
    ...rest
  } = props;
  // Caller-supplied scope wins (ConditionBranches uses this to avoid
  // double-stamping the path); otherwise derive from the path tail.
  const parentScope: ParentScope =
    parentScopeOverride ??
    (parentPath.length === 0
      ? { kind: 'root' }
      : (() => {
          const last = parentPath[parentPath.length - 1];
          if (last.kind !== 'branch') return { kind: 'root' } as const;
          return {
            kind: 'branch',
            parentCid: last.parentCid,
            branch: last.branch,
          } as const;
        })());

  return (
    // `w-full min-w-0` is required when this list is rendered inside a
    // narrower container (e.g. a YES/NO branch column ~194px wide):
    // without it, the list expands to fit its content's intrinsic width
    // and child cards with `w-full` end up wider than the column,
    // overflowing horizontally and colliding with sibling branches.
    <div className="flex w-full min-w-0 flex-col items-center">
      <AddButton onPick={(t) => props.addStepAt(parentScope, 0, t)} />
      {steps.map((step, idx) => (
        <StepRenderer
          key={step.cid}
          step={step}
          index={idx}
          total={steps.length}
          parentScope={parentScope}
          parentPath={parentPath}
          {...rest}
        />
      ))}
    </div>
  );
}

function StepRenderer({
  step,
  index,
  total,
  parentScope,
  parentPath,
  ...props
}: {
  step: BuilderStep;
  index: number;
  total: number;
  parentScope: ParentScope;
  parentPath: StepPath;
} & Omit<StepListProps, 'steps' | 'parentPath'>) {
  const t = useTranslations('Automations.builder');
  const path: StepPath = [
    ...parentPath,
    parentScope.kind === 'root'
      ? { kind: 'root', index }
      : {
          kind: 'branch',
          parentCid: parentScope.parentCid,
          branch: parentScope.branch,
          index,
        },
  ];
  const meta = STEP_META[step.step_type];
  const Icon = meta.icon;
  const expanded = props.expandedId === step.cid;
  const isCondition = step.step_type === 'condition';
  // A step nested inside a YES/NO branch lives in a grid cell that's
  // ~half the canvas width — fixed 320px cards overflow horizontally
  // and visually collide with the sibling branch's card. Stretch to
  // the column width in that case; keep the larger fixed widths for
  // the main flow so it stays recognisable.
  const inBranch = parentScope.kind === 'branch';
  const width = inBranch
    ? 'w-full'
    : isCondition
      ? 'w-full max-w-[400px] sm:w-[400px]'
      : 'w-full max-w-[320px] sm:w-80';

  return (
    <>
      <div className={cn('z-10 flex flex-col', width)}>
        <div
          className={cn(
            'border-border bg-card rounded-lg border border-l-4 shadow-lg',
            meta.border
          )}
        >
          <button
            type="button"
            onClick={() => props.setExpandedId(expanded ? null : step.cid)}
            className="flex w-full items-center gap-3 px-4 py-3 text-left"
          >
            <GripVertical
              className="text-muted-foreground h-4 w-4 flex-shrink-0"
              aria-hidden
            />
            <div className="bg-muted text-muted-foreground flex h-8 w-8 items-center justify-center rounded-md">
              <Icon className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-muted-foreground text-[11px] tracking-wide uppercase">
                {isCondition
                  ? 'Condition'
                  : step.step_type === 'wait'
                    ? 'Wait'
                    : 'Action'}
              </div>
              <div className="text-foreground truncate text-sm font-medium">
                {t(`steps.${meta.label}`)}
              </div>
              <div className="text-muted-foreground truncate text-[11px]">
                {previewFor(step)}
              </div>
            </div>
            <ChevronDown
              className={cn(
                'text-muted-foreground h-4 w-4 transition-transform',
                expanded && 'rotate-180'
              )}
            />
          </button>
          {expanded && (
            <div className="border-border border-t px-4 py-3">
              <StepEditor
                step={step}
                onChange={(next) => props.updateStep(path, () => next)}
              />
              <div className="border-border mt-3 flex items-center justify-between gap-2 border-t pt-3">
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === 0}
                    aria-label="Move up"
                    onClick={() => props.moveStepAt(path, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === total - 1}
                    aria-label="Move down"
                    onClick={() => props.moveStepAt(path, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => props.deleteStepAt(path)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t('delete', { defaultValue: 'Delete' })}
                </Button>
              </div>
            </div>
          )}
        </div>

        {isCondition && (
          <ConditionBranches step={step} parentPath={path} {...props} />
        )}
      </div>

      {/* A condition branches into Yes/No (rendered above by
          ConditionBranches), so it has no linear "continue" path — adding
          the trailing connector here would produce a spurious third output. */}
      {!isCondition && (
        <AddButton onPick={(t) => props.addStepAt(parentScope, index + 1, t)} />
      )}
    </>
  );
}

function ConditionBranches({
  step,
  parentPath,
  ...props
}: {
  step: BuilderStep;
  parentPath: StepPath;
} & Omit<StepListProps, 'steps' | 'parentPath'>) {
  const t = useTranslations('Automations.builder');
  const yes = step.branches?.yes ?? [];
  const no = step.branches?.no ?? [];
  // Pass parentScope as a prop instead of stuffing a placeholder branch
  // marker into parentPath — the previous approach yielded paths with two
  // consecutive branch markers, which made `mapAtPath` recurse into the
  // child step's `branches` (undefined for non-condition steps) and
  // silently drop the update, leaving inputs in the Yes/No branches
  // read-only from the user's POV.
  const yesScope: ParentScope = {
    kind: 'branch',
    parentCid: step.cid,
    branch: 'yes',
  };
  const noScope: ParentScope = {
    kind: 'branch',
    parentCid: step.cid,
    branch: 'no',
  };
  return (
    // Stack Yes/No vertically on mobile — two columns at 375px would
    // cram each branch to ~170px which is too narrow for the nested
    // cards. Two-column grid returns on sm+.
    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
      <BranchColumn label={t('branches.yes')} color="text-primary">
        <StepList
          {...props}
          steps={yes}
          parentPath={parentPath}
          parentScope={yesScope}
        />
      </BranchColumn>
      <BranchColumn label={t('branches.no')} color="text-rose-400">
        <StepList
          {...props}
          steps={no}
          parentPath={parentPath}
          parentScope={noScope}
        />
      </BranchColumn>
    </div>
  );
}

function BranchColumn({
  label,
  color,
  children,
}: {
  label: string;
  color: string;
  children: React.ReactNode;
}) {
  return (
    // `min-w-0` lets the grid cell shrink below its content's intrinsic
    // min-width — without it, a 320px child forces the column wider than
    // its (canvas/2) allocation and the sibling branch's card collides.
    <div className="flex min-w-0 flex-col items-center">
      <div className={cn('mb-2 text-[11px] font-semibold uppercase', color)}>
        {label}
      </div>
      {children}
    </div>
  );
}

function AddButton({ onPick }: { onPick: (t: AutomationStepType) => void }) {
  const t = useTranslations('Automations.builder');
  return (
    <div className="relative flex flex-col items-center">
      <div className="bg-border h-4 w-[2px]" aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger
          className="border-border bg-background text-muted-foreground hover:border-primary hover:bg-primary/10 hover:text-primary data-[popup-open]:border-primary data-[popup-open]:bg-primary/20 data-[popup-open]:text-primary flex h-8 w-8 items-center justify-center rounded-full border-2 border-dashed transition-colors"
          aria-label={t('addStep')}
        >
          <Plus className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="border-border bg-popover max-h-80 min-w-56 overflow-y-auto"
        >
          {ADDABLE_STEPS.map((tp) => {
            const Icon = STEP_META[tp].icon;
            return (
              <DropdownMenuItem key={tp} onClick={() => onPick(tp)}>
                <Icon className="h-4 w-4" />
                {t(`steps.${STEP_META[tp].label}`)}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="bg-border h-4 w-[2px]" aria-hidden />
    </div>
  );
}

// ------------------------------------------------------------
// Per-step config editor
// ------------------------------------------------------------

function StepEditor({
  step,
  onChange,
}: {
  step: BuilderStep;
  onChange: (s: BuilderStep) => void;
}) {
  const t = useTranslations('Automations.builder');
  const cfg = step.step_config;
  const set = (patch: Record<string, unknown>) =>
    onChange({ ...step, step_config: { ...cfg, ...patch } });

  switch (step.step_type) {
    case 'send_message':
      return (
        <>
          <FieldBlock label={t('config.messageText')}>
            <Textarea
              value={(cfg.text as string) ?? ''}
              onChange={(e) => set({ text: e.target.value })}
              placeholder={t('config.placeholderMessageText')}
              className="bg-muted text-foreground min-h-24"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.messageTextListHint', {
                defaultValue:
                  'Or fill list_path + item_template below to render an array into one message (skips the list_path field above).',
              })}
            </p>
          </FieldBlock>
          <FieldBlock label={t('config.messageListPathLabel')}>
            <Input
              value={(cfg.list_path as string) ?? ''}
              onChange={(e) => set({ list_path: e.target.value })}
              placeholder={t('config.messageListPathPlaceholder')}
              className="bg-muted text-foreground font-mono text-xs"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.messageListPathHint', {
                defaultValue:
                  'Path with [*] to iterate. When set, item_template renders per item using any field of the array (for example loop.title), and all items join into ONE WhatsApp message.',
              })}
            </p>
          </FieldBlock>
          <FieldBlock label={t('config.messageItemTemplateLabel')}>
            <Textarea
              value={(cfg.item_template as string) ?? ''}
              onChange={(e) => set({ item_template: e.target.value })}
              placeholder={t('config.messageItemTemplatePlaceholder')}
              className="bg-muted text-foreground min-h-24 font-mono text-xs"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.messageItemTemplateHint', {
                defaultValue:
                  "Per-item template. Use '{{ loop.index }}. {{ loop.title }}' for numbered list, '{{ loop.<field> }}' for any field on the array item.",
              })}
            </p>
          </FieldBlock>
        </>
      );
    case 'send_buttons':
    case 'send_list':
      // The whole step_config IS the interactive payload; the shared
      // builder edits it in place (and enforces Meta's limits + preview).
      return (
        <InteractiveBuilder
          value={asInteractive(cfg)}
          onChange={(payload) =>
            onChange({ ...step, step_config: toStepConfig(payload) })
          }
        />
      );
    case 'send_template':
      return (
        <SendTemplateFields
          templateName={(cfg.template_name as string) ?? ''}
          language={(cfg.language as string) ?? ''}
          onChange={(patch) => set(patch)}
          t={t}
        />
      );
    case 'add_tag':
    case 'remove_tag':
      return (
        <FieldBlock label={t('config.tagLabel')}>
          <TagSelect
            value={(cfg.tag_id as string) ?? ''}
            onChange={(v) => set({ tag_id: v })}
            t={t}
          />
        </FieldBlock>
      );
    case 'assign_conversation':
      return (
        <>
          <FieldBlock label={t('config.modeLabel')}>
            <select
              value={(cfg.mode as string) ?? 'round_robin'}
              onChange={(e) => set({ mode: e.target.value })}
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="round_robin">
                {t('config.modes.round_robin')}
              </option>
              <option value="specific">{t('config.modes.specific')}</option>
            </select>
            <p className="text-muted-foreground mt-1 text-[11px]">
              {((cfg.mode as string) ?? 'round_robin') === 'specific'
                ? t('config.modes.specificHint', {
                    defaultValue:
                      'Always assigns to the agent you pick, even when the conversation already has an owner.',
                  })
                : t('config.modes.round_robinHint', {
                    defaultValue:
                      'Picks the next team member automatically: prefers whoever is online, then the one with the fewest open conversations, then whoever has been idle the longest. A conversation that already has an owner is left alone.',
                  })}
            </p>
          </FieldBlock>
          {((cfg.mode as string) ?? 'round_robin') !== 'specific' && (
            <>
              <FieldBlock label={t('config.participantsLabel')}>
                <ParticipantMultiSelect
                  value={cfg.participant_ids as string[] | undefined}
                  onChange={(ids) => set({ participant_ids: ids })}
                  t={t}
                />
                <p className="text-muted-foreground mt-1 text-[11px]">
                  {t('config.participantsHint', {
                    defaultValue:
                      'Only the checked members receive conversations. Unchecked members are skipped by the rotation.',
                  })}
                </p>
              </FieldBlock>
              {/* Hand the lead over again when the teammate who had it
                  didn't take it. The rotation then picks somebody
                  else — the current owner is left out of the pool. */}
              <FieldBlock label={t('config.reassignLabel')}>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={!!cfg.reassign_if_owned}
                    onChange={(e) =>
                      set({ reassign_if_owned: e.target.checked })
                    }
                    className="accent-primary h-4 w-4"
                  />
                  <span className="text-muted-foreground text-[11px]">
                    {t('config.reassignHint')}
                  </span>
                </label>
              </FieldBlock>
            </>
          )}
          {/* Introduction message — sent to the customer as soon as
              the assignment lands, so the new agent can greet them
              without typing. */}
          <FieldBlock label={t('config.introMessageLabel')}>
            <Textarea
              value={(cfg.intro_message as string) ?? ''}
              onChange={(e) => set({ intro_message: e.target.value })}
              placeholder={t('config.introMessagePlaceholder')}
              className="bg-muted text-foreground min-h-20"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.introMessageHint')}
            </p>
          </FieldBlock>
          {cfg.mode === 'specific' && (
            <FieldBlock label={t('config.agentLabel')}>
              <AgentSelect
                value={(cfg.agent_id as string) ?? ''}
                onChange={(v) => set({ agent_id: v })}
                t={t}
              />
            </FieldBlock>
          )}
        </>
      );
    case 'update_contact_field':
      return (
        <>
          <FieldBlock label={t('config.fieldLabel')}>
            <ContactFieldSelect
              value={(cfg.field as string) ?? 'name'}
              onChange={(v) => set({ field: v })}
              t={t}
            />
          </FieldBlock>
          <FieldBlock label={t('config.valueLabel')}>
            <Input
              value={(cfg.value as string) ?? ''}
              onChange={(e) => set({ value: e.target.value })}
              placeholder={t('config.placeholderValue')}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
        </>
      );
    case 'create_deal':
      return (
        <>
          <DealPipelineFields
            pipelineId={(cfg.pipeline_id as string) ?? ''}
            stageId={(cfg.stage_id as string) ?? ''}
            onChange={(patch) => set(patch)}
            t={t}
          />
          <FieldBlock label={t('config.titleLabel')}>
            <Input
              value={(cfg.title as string) ?? ''}
              onChange={(e) => set({ title: e.target.value })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t('config.valueLabel')}>
            <Input
              type="number"
              value={(cfg.value as number) ?? 0}
              onChange={(e) => set({ value: Number(e.target.value) })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
        </>
      );
    case 'wait':
      return (
        <div className="grid grid-cols-2 gap-2">
          <FieldBlock label={t('config.amountLabel')}>
            <Input
              type="number"
              min={1}
              value={(cfg.amount as number) ?? 1}
              onChange={(e) =>
                set({ amount: Math.max(1, Number(e.target.value)) })
              }
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t('config.unitLabel')}>
            <select
              value={(cfg.unit as string) ?? 'hours'}
              onChange={(e) => set({ unit: e.target.value })}
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="minutes">{t('config.units.minutes')}</option>
              <option value="hours">{t('config.units.hours')}</option>
              <option value="days">{t('config.units.days')}</option>
            </select>
          </FieldBlock>
        </div>
      );
    case 'condition': {
      // Two helper sets so the operand placeholder and the value-input
      // visibility track the picked subject. `vars_value` is the only
      // one that also surfaces an operator dropdown.
      const subject = (cfg.subject as string) ?? 'tag_presence';
      const operandPlaceholder =
        subject === 'time_of_day'
          ? t('config.placeholderTime')
          : subject === 'contact_field'
            ? t('config.placeholderContact')
            : subject === 'tag_presence'
              ? t('config.placeholderTag')
              : subject === 'vars_value'
                ? t('config.placeholderVarsValue')
                : '';
      const operator = (cfg.operator as string) ?? 'is_empty';
      const showValueInput =
        subject === 'contact_field' ||
        subject === 'message_content' ||
        (subject === 'vars_value' &&
          ['equals', 'not_equals', 'contains'].includes(operator));
      return (
        <>
          <FieldBlock label={t('config.subjectLabel')}>
            <select
              value={subject}
              onChange={(e) => {
                // Switching subject resets operator so a leftover
                // `equals` from one subject can't leak into another
                // (vars_value is the only one that uses operator).
                set({ subject: e.target.value, operator: 'is_empty' });
              }}
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="tag_presence">
                {t('config.subjects.tag_presence')}
              </option>
              <option value="contact_field">
                {t('config.subjects.contact_field')}
              </option>
              <option value="message_content">
                {t('config.subjects.message_content')}
              </option>
              <option value="time_of_day">
                {t('config.subjects.time_of_day')}
              </option>
              <option value="vars_value">
                {t('config.subjects.vars_value')}
              </option>
            </select>
          </FieldBlock>
          <FieldBlock label={t('config.operandLabel')}>
            <Input
              placeholder={operandPlaceholder}
              value={(cfg.operand as string) ?? ''}
              onChange={(e) => set({ operand: e.target.value })}
              className={cn(
                'bg-muted text-foreground',
                !nonEmptyString(cfg.operand) &&
                  'border-destructive focus-visible:ring-destructive'
              )}
              aria-invalid={!nonEmptyString(cfg.operand)}
            />
            {!nonEmptyString(cfg.operand) && (
              <p className="text-destructive mt-1 text-xs">
                {t('config.operandRequired', {
                  defaultValue: 'Required to save an active automation',
                })}
              </p>
            )}
          </FieldBlock>
          {subject === 'vars_value' && (
            <>
              <FieldBlock
                label={t('config.operatorLabel', { defaultValue: 'Operator' })}
              >
                <select
                  value={operator}
                  onChange={(e) => set({ operator: e.target.value })}
                  className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
                >
                  <option value="is_empty">
                    {t('config.operators.is_empty')}
                  </option>
                  <option value="is_not_empty">
                    {t('config.operators.is_not_empty')}
                  </option>
                  <option value="equals">{t('config.operators.equals')}</option>
                  <option value="not_equals">
                    {t('config.operators.not_equals')}
                  </option>
                  <option value="contains">
                    {t('config.operators.contains')}
                  </option>
                </select>
              </FieldBlock>
              <p className="text-muted-foreground -mt-2 text-[11px]">
                {t('config.varsValueHint')}
              </p>
            </>
          )}
          {showValueInput && (
            <FieldBlock label="Value">
              <Input
                value={(cfg.value as string) ?? ''}
                onChange={(e) => set({ value: e.target.value })}
                className="bg-muted text-foreground"
              />
            </FieldBlock>
          )}
        </>
      );
    }
    case 'send_webhook': {
      // Determine the implicit method so the toggle reflects the user's
      // current intent without forcing them to flip it on every save.
      const method: 'GET' | 'POST' =
        (cfg.method as 'GET' | 'POST') ??
        ((cfg.query_params as Record<string, unknown> | undefined) &&
        Object.keys(cfg.query_params as Record<string, unknown>).length > 0
          ? 'GET'
          : 'POST');
      const useGet = method === 'GET';
      const queryParams =
        (cfg.query_params as Record<string, string> | undefined) ?? {};
      const queryParamEntries = Object.entries(queryParams);
      return (
        <>
          <FieldBlock label={t('config.urlLabel')}>
            <Input
              value={(cfg.url as string) ?? ''}
              onChange={(e) => set({ url: e.target.value })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t('config.methodLabel')}>
            <select
              value={method}
              onChange={(e) =>
                set({ method: e.target.value as 'GET' | 'POST' })
              }
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="POST">POST (JSON body)</option>
              <option value="GET">GET (query params)</option>
            </select>
          </FieldBlock>
          {useGet ? (
            <FieldBlock label={t('config.queryParamsLabel')}>
              <div className="space-y-2">
                {queryParamEntries.map(([k, v], i) => (
                  <div key={`${i}-${k}`} className="flex items-center gap-2">
                    <Input
                      value={k}
                      onChange={(e) => {
                        const next: Record<string, string> = {};
                        for (const [ek, ev] of queryParamEntries) {
                          if (ek === k) next[e.target.value] = ev;
                          else next[ek] = ev;
                        }
                        set({ query_params: next });
                      }}
                      placeholder={t('config.queryParamKeyPlaceholder')}
                      className="bg-muted text-foreground flex-1 font-mono text-xs"
                    />
                    <span className="text-muted-foreground">=</span>
                    <Input
                      value={v}
                      onChange={(e) =>
                        set({
                          query_params: { ...queryParams, [k]: e.target.value },
                        })
                      }
                      placeholder={t('config.queryParamValuePlaceholder')}
                      className="bg-muted text-foreground flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        const next = { ...queryParams };
                        delete next[k];
                        set({ query_params: next });
                      }}
                      aria-label={t('delete', { defaultValue: 'Delete' })}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const next = { ...queryParams };
                    // Find a unique key placeholder.
                    let i = 1;
                    while (`param_${i}` in next) i++;
                    next[`param_${i}`] = '';
                    set({ query_params: next });
                  }}
                >
                  {t('config.addQueryParam', { defaultValue: '+ Add param' })}
                </Button>
              </div>
              <p className="text-muted-foreground mt-1 text-[11px]">
                {t('config.queryParamsHint', {
                  defaultValue:
                    "Each value supports '{{ vars.foo }}' placeholders. Params whose value interpolates to empty are dropped from the URL entirely (no ?key= sent).",
                })}
              </p>
            </FieldBlock>
          ) : (
            <FieldBlock label={t('config.bodyTemplateLabel')}>
              <Textarea
                value={(cfg.body_template as string) ?? ''}
                onChange={(e) => set({ body_template: e.target.value })}
                className="bg-muted text-foreground min-h-20 font-mono text-xs"
              />
            </FieldBlock>
          )}
          <FieldBlock label={t('config.headersLabel')}>
            <Textarea
              value={JSON.stringify(cfg.headers ?? {}, null, 2)}
              onChange={(e) => {
                try {
                  set({ headers: JSON.parse(e.target.value) });
                } catch {
                  // Invalid JSON mid-edit: store raw string for now so the
                  // user can keep typing. The runner will skip / fail if
                  // it's still invalid at execution time.
                  set({
                    headers: e.target.value as unknown as Record<
                      string,
                      string
                    >,
                  });
                }
              }}
              placeholder={t('config.placeholderHeaders')}
              className="bg-muted text-foreground min-h-16 font-mono text-xs"
            />
          </FieldBlock>
          <p className="text-muted-foreground text-[11px]">
            {t('config.webhookResponseHint', {
              defaultValue:
                'The webhook response (parsed JSON or raw text) is stored in vars.webhook_response and the status in vars.webhook_status. Reference them in template placeholders or in a downstream LLM draft step.',
            })}
          </p>
        </>
      );
    }
    case 'llm_draft_message':
      return (
        <>
          <FieldBlock label={t('config.llmDraftPromptLabel')}>
            <Textarea
              value={(cfg.prompt as string) ?? ''}
              onChange={(e) => set({ prompt: e.target.value })}
              placeholder={t('config.llmDraftPromptPlaceholder')}
              className="bg-muted text-foreground min-h-24"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.llmDraftPromptHint', {
                defaultValue:
                  'The LLM receives this prompt + the recent conversation + all accumulated vars (including vars.webhook_response from any send_webhook step above). Requires AI Assistant to be configured.',
              })}
            </p>
          </FieldBlock>
        </>
      );
    case 'extract_vars': {
      // Field key → primitive type map. Edits replace the whole map
      // (small, predictable for v1 — most flows have 2-4 fields).
      const fields =
        (cfg.fields as
          Record<string, 'string' | 'number' | 'boolean'> | undefined) ?? {};
      const fieldEntries = Object.entries(fields);
      return (
        <>
          <FieldBlock label={t('config.extractVarsPromptLabel')}>
            <Textarea
              value={(cfg.prompt as string) ?? ''}
              onChange={(e) => set({ prompt: e.target.value })}
              placeholder={t('config.extractVarsPromptPlaceholder')}
              className="bg-muted text-foreground min-h-20"
            />
          </FieldBlock>
          <FieldBlock label={t('config.extractVarsFieldsLabel')}>
            <div className="space-y-2">
              {fieldEntries.map(([name, type]) => (
                <div key={name} className="flex items-center gap-2">
                  <Input
                    value={name}
                    onChange={(e) => {
                      const next: Record<
                        string,
                        'string' | 'number' | 'boolean'
                      > = {};
                      for (const [en, et] of fieldEntries) {
                        if (en === name) next[e.target.value] = et;
                        else next[en] = et;
                      }
                      set({ fields: next });
                    }}
                    placeholder={t('config.extractVarsFieldNamePlaceholder')}
                    className="bg-muted text-foreground flex-1 font-mono text-xs"
                  />
                  <select
                    value={type}
                    onChange={(e) =>
                      set({
                        fields: {
                          ...fields,
                          [name]: e.target.value as
                            'string' | 'number' | 'boolean',
                        },
                      })
                    }
                    className="border-border bg-muted text-foreground w-32 rounded-md border px-2 py-1.5 text-sm"
                  >
                    <option value="string">string</option>
                    <option value="number">number</option>
                    <option value="boolean">boolean</option>
                  </select>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => {
                      const next = { ...fields };
                      delete next[name];
                      set({ fields: next });
                    }}
                    aria-label={t('delete', { defaultValue: 'Delete' })}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const next = { ...fields };
                  let i = 1;
                  while (`field_${i}` in next) i++;
                  next[`field_${i}`] = 'string';
                  set({ fields: next });
                }}
              >
                {t('config.addField', { defaultValue: '+ Add field' })}
              </Button>
            </div>
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.extractVarsHint', {
                defaultValue:
                  "Each defined field is written to vars.{name} after a successful extraction. Fields the LLM can't extract are simply omitted (vars stays undefined, so query_params drops the param). Requires AI Assistant to be configured.",
              })}
            </p>
          </FieldBlock>
          <FieldBlock
            label={t('config.extractVarsReferencePathLabel', {
              defaultValue: 'Reference vocabulary (optional)',
            })}
          >
            <Input
              value={(cfg.reference_path as string) ?? ''}
              onChange={(e) => set({ reference_path: e.target.value })}
              placeholder={t('config.extractVarsReferencePathPlaceholder', {
                defaultValue: 'vars.webhook_response',
              })}
              className="bg-muted text-foreground font-mono text-xs"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.extractVarsReferencePathHint', {
                defaultValue:
                  'Path to a prior step\'s output (usually the JSON body of a send_webhook step). The LLM uses it to match customer typos and aliases to canonical names — e.g. customer writes "crv" and the catalog says "CR-V". Leave empty for plain free-form extraction.',
              })}
            </p>
          </FieldBlock>
        </>
      );
    }
    case 'send_images': {
      return (
        <>
          <FieldBlock label={t('config.imagePathLabel')}>
            <Input
              value={(cfg.image_path as string) ?? ''}
              onChange={(e) => set({ image_path: e.target.value })}
              placeholder={t('config.imagePathPlaceholder')}
              className="bg-muted text-foreground font-mono text-xs"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.imagePathHint', {
                defaultValue:
                  'Path with [*] wildcards to iterate image URLs. Example: vars.webhook_response.results[*].media[0].url. Each resolved URL becomes one WhatsApp image message.',
              })}
            </p>
          </FieldBlock>
          <FieldBlock label={t('config.imageCaptionLabel')}>
            <Textarea
              value={(cfg.caption as string) ?? ''}
              onChange={(e) => set({ caption: e.target.value })}
              placeholder={t('config.imageCaptionPlaceholder')}
              className="bg-muted text-foreground min-h-24"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.imageCaptionHint', {
                defaultValue:
                  "Caption rendered under each image (same bubble). Use '{{ loop.index }}' for the 1-based iteration position and '{{ loop.<field> }}' for fields of the current array item. Example: '{{ loop.index }}. {{ loop.title }}' — ${{ loop.price }}",
              })}
            </p>
          </FieldBlock>
          <FieldBlock label={t('config.maxImagesLabel')}>
            <Input
              type="number"
              min={1}
              max={50}
              value={(cfg.max_images as number) ?? 5}
              onChange={(e) =>
                set({ max_images: Math.max(1, Number(e.target.value)) })
              }
              className="bg-muted text-foreground"
            />
            <p className="text-muted-foreground mt-1 text-[11px]">
              {t('config.maxImagesHint', {
                defaultValue:
                  "Cap on images sent (default 5). Prevents a runaway webhook from spamming the customer's chat.",
              })}
            </p>
          </FieldBlock>
        </>
      );
    }
    case 'close_conversation':
      return (
        <p className="text-muted-foreground text-xs">
          {t('config.closeConversationHint', {
            defaultValue:
              'Sets the conversation status to "closed". No configuration needed.',
          })}
        </p>
      );
    default:
      return null;
  }
}

function FieldBlock({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-2 last:mb-0">
      <label className="text-muted-foreground mb-1 block text-xs font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

function previewFor(step: BuilderStep): string {
  switch (step.step_type) {
    case 'send_message':
      if (
        (step.step_config.list_path as string) &&
        (step.step_config.item_template as string)
      ) {
        return `list: ${step.step_config.list_path}`;
      }
      return (step.step_config.text as string) || 'no text yet';
    case 'send_buttons':
    case 'send_list':
      return (
        interactivePayloadPreviewText(asInteractive(step.step_config)) ||
        'no body yet'
      );
    case 'send_template':
      return (step.step_config.template_name as string) || 'pick a template';
    case 'wait':
      return `${step.step_config.amount ?? '?'} ${step.step_config.unit ?? ''}`;
    case 'condition':
      return `when ${step.step_config.subject ?? '?'}`;
    case 'send_webhook':
      return (step.step_config.url as string) || 'no url';
    default:
      return '';
  }
}

// ------------------------------------------------------------
// Tree mutation helpers
// ------------------------------------------------------------

function insertAt(
  steps: BuilderStep[],
  parent: ParentScope,
  index: number,
  node: BuilderStep
): BuilderStep[] {
  if (parent.kind === 'root') {
    const copy = [...steps];
    copy.splice(index, 0, node);
    return copy;
  }
  return steps.map((s) => {
    if (s.cid !== parent.parentCid || !s.branches) return s;
    const list = [...s.branches[parent.branch]];
    list.splice(index, 0, node);
    return { ...s, branches: { ...s.branches, [parent.branch]: list } };
  });
}

function mapAtPath(
  steps: BuilderStep[],
  path: StepPath,
  updater: (s: BuilderStep) => BuilderStep
): BuilderStep[] {
  if (path.length === 0) return steps;
  const head = path[0];
  const rest = path.slice(1);

  if (head.kind === 'root') {
    return steps.map((s, i) => {
      if (i !== head.index) return s;
      return rest.length === 0
        ? updater(s)
        : { ...s, branches: walkBranches(s.branches, rest, updater) };
    });
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s;
    const bucket = s.branches[head.branch];
    const updated = bucket.map((child, i) => {
      if (i !== head.index) return child;
      return rest.length === 0
        ? updater(child)
        : { ...child, branches: walkBranches(child.branches, rest, updater) };
    });
    return { ...s, branches: { ...s.branches, [head.branch]: updated } };
  });
}

function walkBranches(
  branches: BuilderStep['branches'],
  path: StepPath,
  updater: (s: BuilderStep) => BuilderStep
): BuilderStep['branches'] {
  if (!branches) return branches;
  const head = path[0];
  if (head.kind !== 'branch') return branches;
  const bucket = branches[head.branch];
  const rest = path.slice(1);
  const updated = bucket.map((child, i) => {
    if (i !== head.index) return child;
    return rest.length === 0
      ? updater(child)
      : { ...child, branches: walkBranches(child.branches, rest, updater) };
  });
  return { ...branches, [head.branch]: updated };
}

function removeAt(steps: BuilderStep[], path: StepPath): BuilderStep[] {
  if (path.length === 0) return steps;
  const head = path[0];
  const rest = path.slice(1);
  if (head.kind === 'root') {
    if (rest.length === 0) return steps.filter((_, i) => i !== head.index);
    return steps.map((s, i) =>
      i !== head.index
        ? s
        : { ...s, branches: removeFromBranches(s.branches, rest) }
    );
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s;
    const bucket = s.branches[head.branch];
    const next =
      rest.length === 0
        ? bucket.filter((_, i) => i !== head.index)
        : bucket.map((child, i) =>
            i !== head.index
              ? child
              : { ...child, branches: removeFromBranches(child.branches, rest) }
          );
    return { ...s, branches: { ...s.branches, [head.branch]: next } };
  });
}

function removeFromBranches(
  branches: BuilderStep['branches'],
  path: StepPath
): BuilderStep['branches'] {
  if (!branches) return branches;
  const head = path[0];
  if (head.kind !== 'branch') return branches;
  const rest = path.slice(1);
  const bucket = branches[head.branch];
  const next =
    rest.length === 0
      ? bucket.filter((_, i) => i !== head.index)
      : bucket.map((child, i) =>
          i !== head.index
            ? child
            : { ...child, branches: removeFromBranches(child.branches, rest) }
        );
  return { ...branches, [head.branch]: next };
}

function moveAt(
  steps: BuilderStep[],
  path: StepPath,
  direction: -1 | 1
): BuilderStep[] {
  if (path.length === 0) return steps;
  const head = path[0];
  const rest = path.slice(1);
  const swap = <T,>(arr: T[], i: number) => {
    const j = i + direction;
    if (j < 0 || j >= arr.length) return arr;
    const copy = [...arr];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    return copy;
  };
  if (head.kind === 'root') {
    if (rest.length === 0) return swap(steps, head.index);
    return steps.map((s, i) =>
      i !== head.index
        ? s
        : { ...s, branches: moveInBranches(s.branches, rest, direction) }
    );
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s;
    const bucket = s.branches[head.branch];
    const next = rest.length === 0 ? swap(bucket, head.index) : bucket;
    return { ...s, branches: { ...s.branches, [head.branch]: next } };
  });
}

function moveInBranches(
  branches: BuilderStep['branches'],
  path: StepPath,
  direction: -1 | 1
): BuilderStep['branches'] {
  if (!branches) return branches;
  const head = path[0];
  if (head.kind !== 'branch') return branches;
  const rest = path.slice(1);
  const bucket = branches[head.branch];
  const swap = <T,>(arr: T[], i: number) => {
    const j = i + direction;
    if (j < 0 || j >= arr.length) return arr;
    const copy = [...arr];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    return copy;
  };
  const next = rest.length === 0 ? swap(bucket, head.index) : bucket;
  return { ...branches, [head.branch]: next };
}

// ------------------------------------------------------------
// Serialize builder tree → API payload (flattened shape)
// ------------------------------------------------------------

interface ApiStep {
  step_type: string;
  step_config: Record<string, unknown>;
  branches?: { yes?: ApiStep[]; no?: ApiStep[] };
}

export function toApiSteps(steps: BuilderStep[]): ApiStep[] {
  return steps.map((s) => ({
    step_type: s.step_type,
    step_config: s.step_config,
    branches: s.branches
      ? { yes: toApiSteps(s.branches.yes), no: toApiSteps(s.branches.no) }
      : undefined,
  }));
}

/**
 * Convert server-returned step tree (from loadStepsTree) into the
 * builder-local shape with client ids.
 */
export interface ServerStepNode {
  id: string;
  step_type: string;
  step_config: Record<string, unknown>;
  branches: { yes: ServerStepNode[]; no: ServerStepNode[] };
}

export function fromServerSteps(nodes: ServerStepNode[]): BuilderStep[] {
  return nodes.map((n) => ({
    cid: cid(),
    step_type: n.step_type as AutomationStepType,
    step_config: n.step_config ?? {},
    branches:
      n.step_type === 'condition'
        ? {
            yes: fromServerSteps(n.branches?.yes ?? []),
            no: fromServerSteps(n.branches?.no ?? []),
          }
        : undefined,
  }));
}
