'use client';

/**
 * Lead alerts over WhatsApp.
 *
 * The sales team answers from their own phone, not from the CRM
 * inbox. This panel configures how a lead reaches them: which
 * template travels to their personal WhatsApp, what it says, and how
 * long nobody may stay silent before the lead is escalated.
 *
 * Writes go straight to `accounts`; the `accounts_update` RLS policy
 * (migration 017) already restricts that to admins+, so non-admins
 * see read-only controls.
 */

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Bell, Loader2, TriangleAlert } from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { countBodyVars } from '@/lib/whatsapp/template-validators';
import { useTranslations } from 'next-intl';

const NO_TEMPLATE = '__none__';

interface TemplateRow {
  name: string;
  body_text: string;
  buttons: unknown;
  status: string | null;
}

interface Teammate {
  user_id: string;
  full_name: string | null;
  phone: string | null;
  account_role: string | null;
}

export function AgentAlertSettings() {
  const supabase = useMemo(() => createClient(), []);
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const t = useTranslations('Settings.agentAlert');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [template, setTemplate] = useState('');
  const [message, setMessage] = useState('');
  const [thankyou, setThankyou] = useState('');
  const [timeout, setTimeoutMinutes] = useState('15');
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [teammates, setTeammates] = useState<Teammate[]>([]);
  const [loaded, setLoaded] = useState({
    template: '',
    message: '',
    thankyou: '',
    timeout: '15',
  });

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;

    (async () => {
      setLoading(true);
      const { data, error } = await supabase
        .from('accounts')
        .select(
          'agent_alert_template, agent_alert_message, agent_alert_thankyou_message, agent_alert_timeout_minutes'
        )
        .eq('id', accountId)
        .maybeSingle();
      if (cancelled) return;
      if (error) {
        toast.error(t('loadFailed'));
        setLoading(false);
        return;
      }
      const nextTemplate = data?.agent_alert_template ?? '';
      const nextMessage = data?.agent_alert_message ?? '';
      const nextThankyou = data?.agent_alert_thankyou_message ?? '';
      const nextTimeout = String(data?.agent_alert_timeout_minutes ?? 15);
      setTemplate(nextTemplate);
      setMessage(nextMessage);
      setThankyou(nextThankyou);
      setTimeoutMinutes(nextTimeout);
      setLoaded({
        template: nextTemplate,
        message: nextMessage,
        thankyou: nextThankyou,
        timeout: nextTimeout,
      });

      const { data: tpls } = await supabase
        .from('message_templates')
        .select('name, body_text, buttons, status')
        .eq('account_id', accountId)
        .order('name', { ascending: true });
      if (!cancelled) setTemplates((tpls ?? []) as TemplateRow[]);

      // Who can actually receive a lead? A teammate without a number
      // on their profile is skipped by the rotation, so the admin
      // needs to see it before wondering where the lead went.
      const { data: people } = await supabase
        .from('profiles')
        .select('user_id, full_name, phone, account_role')
        .eq('account_id', accountId)
        .order('full_name', { ascending: true });
      if (!cancelled) setTeammates((people ?? []) as Teammate[]);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [accountId, supabase, t]);

  const minutesValue = Number(timeout);
  const minutesValid = Number.isFinite(minutesValue) && minutesValue > 0;
  const dirty =
    template !== loaded.template ||
    message.trim() !== loaded.message.trim() ||
    thankyou.trim() !== loaded.thankyou.trim() ||
    minutesValue !== Number(loaded.timeout);

  const selected = templates.find((tpl) => tpl.name === template) ?? null;
  const bodyVars = selected ? countBodyVars(selected.body_text) : 0;
  const approved = selected?.status === 'APPROVED';
  const usable = !!selected && approved && bodyVars === 1;

  async function handleSave() {
    if (!accountId || saving) return;
    if (!minutesValid) {
      toast.error(t('invalidTimeout'));
      return;
    }
    setSaving(true);
    const { error } = await supabase
      .from('accounts')
      .update({
        agent_alert_template: template || null,
        agent_alert_message: message.trim(),
        agent_alert_thankyou_message: thankyou.trim(),
        agent_alert_timeout_minutes: minutesValue,
      })
      .eq('id', accountId);
    if (error) {
      toast.error(t('saveFailed'));
    } else {
      setLoaded({
        template,
        message: message.trim(),
        thankyou: thankyou.trim(),
        timeout,
      });
      toast.success(t('saveSuccess'));
    }
    setSaving(false);
  }

  if (loading || profileLoading) {
    return (
      <div className="text-muted-foreground flex items-center justify-center py-8">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
      </div>
    );
  }

  const disabled = !canEditSettings || saving;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Bell className="text-primary h-4 w-4" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!canEditSettings && (
          <p className="border-border bg-muted/40 text-muted-foreground rounded-md border px-3 py-2 text-sm">
            {t('adminOnlyHint')}
          </p>
        )}

        <div className="space-y-2">
          <Label htmlFor="agent-alert-template">{t('templateLabel')}</Label>
          <Select
            value={template || NO_TEMPLATE}
            onValueChange={(v) => setTemplate(!v || v === NO_TEMPLATE ? '' : v)}
            disabled={disabled}
          >
            <SelectTrigger id="agent-alert-template">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_TEMPLATE}>{t('templateNone')}</SelectItem>
              {templates.map((tpl) => (
                <SelectItem key={tpl.name} value={tpl.name}>
                  {tpl.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-muted-foreground text-xs">{t('templateDesc')}</p>
        </div>

        {selected && !approved && (
          <Alert variant="destructive">
            <TriangleAlert className="h-4 w-4" />
            <AlertTitle>{t('notApprovedTitle')}</AlertTitle>
            <AlertDescription>{t('notApprovedDesc')}</AlertDescription>
          </Alert>
        )}
        {selected && approved && bodyVars !== 1 && (
          <Alert variant="destructive">
            <TriangleAlert className="h-4 w-4" />
            <AlertTitle>{t('bodyVarsTitle')}</AlertTitle>
            <AlertDescription>{t('bodyVarsDesc')}</AlertDescription>
          </Alert>
        )}
        {usable && (
          <p className="text-muted-foreground text-xs">{t('readyHint')}</p>
        )}

        <div className="space-y-2">
          <Label htmlFor="agent-alert-message">{t('messageLabel')}</Label>
          <Textarea
            id="agent-alert-message"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            rows={5}
            disabled={disabled}
          />
          <p className="text-muted-foreground text-xs">{t('messageDesc')}</p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="agent-alert-thankyou">{t('thankyouLabel')}</Label>
          <Textarea
            id="agent-alert-thankyou"
            value={thankyou}
            onChange={(e) => setThankyou(e.target.value)}
            placeholder={t('thankyouPlaceholder')}
            rows={3}
            disabled={disabled}
          />
          <p className="text-muted-foreground text-xs">{t('thankyouDesc')}</p>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="agent-alert-timeout">{t('timeoutLabel')}</Label>
            <p className="text-muted-foreground text-xs">{t('timeoutDesc')}</p>
          </div>
          <Input
            id="agent-alert-timeout"
            type="number"
            min={1}
            max={1440}
            value={timeout}
            onChange={(e) => setTimeoutMinutes(e.target.value)}
            disabled={disabled}
            className="w-24"
          />
        </div>

        <div className="flex items-center justify-end">
          <Button onClick={handleSave} disabled={disabled || !dirty}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('save')}
          </Button>
        </div>

        {teammates.length > 0 && (
          <div className="space-y-2 border-t pt-4">
            <p className="text-foreground text-sm font-medium">
              {t('teamTitle')}
            </p>
            <p className="text-muted-foreground text-xs">{t('teamDesc')}</p>
            <ul className="space-y-1">
              {teammates.map((person) => (
                <li
                  key={person.user_id}
                  className="flex items-center justify-between gap-3 text-sm"
                >
                  <span className="text-foreground truncate">
                    {person.full_name || person.user_id}
                  </span>
                  {person.phone ? (
                    <span className="text-muted-foreground truncate text-xs">
                      {person.phone}
                    </span>
                  ) : (
                    <span className="text-muted-foreground text-xs">
                      {t('noPhone')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
