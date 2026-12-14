// ============================================================
// Lead alerts — hand a lead to a teammate on their personal
// WhatsApp and keep the CRM informed about what happened.
//
// The sales team does not answer in the CRM inbox; they answer
// from their own phone. So the platform hands the lead over:
// the agent gets a WhatsApp message on their personal number with
// the customer's phone number and a one-tap "write to the
// customer" button.
//
// The loop closes on its own because the alert travels FROM the
// business number: when the agent replies to the alert, their
// answer lands back on the business number, the webhook sees it,
// and the CRM learns the lead was picked up — without the agent
// ever opening the app.
//
// Every lead handed over is one row in `agent_alerts`, so several
// leads can be in flight at once and each keeps its own deadline.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import { sendTemplateMessage, sendTextMessage } from '@/lib/whatsapp/meta-api';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils';
import {
  countBodyVars,
  extractVariableIndices,
} from '@/lib/whatsapp/template-validators';
import type { MessageTemplate, TemplateButton } from '@/types';

/** Prefix of the payload a lead-related button carries. */
export const LEAD_PAYLOAD_PREFIX = 'lead:';

/** Actions a lead button can carry. */
export const LEAD_ACTIONS = [
  'ack',
  'decline',
  'customer_ack',
  'customer_reassign',
] as const;
export type LeadAction = (typeof LEAD_ACTIONS)[number];

/** How long an alert may stay unanswered before the lead escalates. */
export const DEFAULT_ALERT_TIMEOUT_MINUTES = 15;

export interface LeadAlert {
  id: string;
  account_id: string;
  agent_id: string;
  conversation_id: string | null;
  contact_id: string | null;
  customer_name: string | null;
  customer_phone: string;
  whatsapp_message_id: string | null;
  code: string | null;
  status: 'sent' | 'asked' | 'acknowledged' | 'declined' | 'expired';
  reply: string | null;
  acknowledged_at: string | null;
  created_at: string;
}

/**
 * Parse a `lead:<uuid>:<action>` payload.
 *
 * The alert template's quick replies carry the id of the alert they
 * belong to, so a teammate juggling three leads can't be confused
 * about which one they just acknowledged.
 */
export function parseLeadPayload(
  payload: string | null | undefined
): { alertId: string; action: LeadAction } | null {
  if (!payload) return null;
  if (!payload.startsWith(LEAD_PAYLOAD_PREFIX)) return null;
  const rest = payload.slice(LEAD_PAYLOAD_PREFIX.length);
  const sep = rest.lastIndexOf(':');
  if (sep <= 0) return null;
  const alertId = rest.slice(0, sep);
  const action = rest.slice(sep + 1);
  if (!alertId || !LEAD_ACTIONS.includes(action as LeadAction)) return null;
  return { alertId, action: action as LeadAction };
}

/** Build the payload for a button of the given alert. */
export function buildLeadPayload(alertId: string, action: LeadAction): string {
  return `${LEAD_PAYLOAD_PREFIX}${alertId}:${action}`;
}

/**
 * Read the customer-facing phone of a teammate and normalize it for
 * Meta. Returns null when the teammate has no usable number — the
 * feature is opt-in per member and a missing number is not an error.
 */
export async function getAgentPhone(
  db: SupabaseClient,
  accountId: string,
  agentId: string
): Promise<{ phone: string; fullName: string } | null> {
  const { data } = await db
    .from('profiles')
    .select('full_name, phone')
    .eq('account_id', accountId)
    .eq('user_id', agentId)
    .maybeSingle();
  const raw = (data?.phone ?? '').trim();
  if (!raw) return null;
  const sanitized = sanitizePhoneForMeta(raw);
  if (!isValidE164(sanitized)) return null;
  return { phone: sanitized, fullName: data?.full_name ?? '' };
}

/**
 * Find the teammate whose personal number sent this message.
 *
 * The webhook calls this on every inbound: a message from a
 * teammate is not a customer message and must not create a contact,
 * a conversation or trigger the assistant.
 */
export async function findTeamMemberByPhone(
  db: SupabaseClient,
  accountId: string,
  phone: string
): Promise<{ user_id: string; full_name: string } | null> {
  const sanitized = sanitizePhoneForMeta(phone);
  if (!sanitized || !isValidE164(sanitized)) return null;
  const { data } = await db
    .from('profiles')
    .select('user_id, full_name, phone')
    .eq('account_id', accountId)
    .not('phone', 'is', null)
    .limit(50);
  for (const row of (data ?? []) as Array<{
    user_id: string;
    full_name: string | null;
    phone: string | null;
  }>) {
    if (!row.phone) continue;
    const candidate = sanitizePhoneForMeta(row.phone);
    if (!candidate) continue;
    // Compare on digits only: a teammate may have typed the number
    // with spaces, dashes or a trunk prefix.
    if (candidate.replace(/\D/g, '') === sanitized.replace(/\D/g, '')) {
      return { user_id: row.user_id, full_name: row.full_name ?? '' };
    }
  }
  return null;
}

/** Substitute `{{placeholders}}` in a message. */
export function composeTemplate(
  template: string,
  vars: Record<string, string>
): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    out = out.replaceAll(`{{${key}}}`, value);
  }
  return out.trim();
}

/** Substitute the placeholders of the account's alert message. */
export function composeAlertMessage(
  template: string,
  vars: {
    agentName: string;
    customerName: string;
    customerPhone: string;
    alertCode: string;
  }
): string {
  return composeTemplate(template, {
    agent_name: vars.agentName || 'there',
    customer_name: vars.customerName || vars.customerPhone,
    customer_phone: vars.customerPhone,
    alert_code: vars.alertCode,
  });
}

/**
 * Per-button overrides for the alert send.
 *
 * Quick replies carry the alert id so the reply is attributed to
 * exactly one lead; the "write to the customer" URL button carries
 * the customer's phone so the agent doesn't have to copy it.
 */
export function buildAlertButtonParams(
  buttons: TemplateButton[] | undefined,
  alertId: string,
  customerPhone: string
): string[] {
  const out: string[] = [];
  let quickReplyIndex = 0;
  (buttons ?? []).forEach((button, i) => {
    if (button.type === 'QUICK_REPLY') {
      // The quick replies carry the alert id in their payload, so a tap
      // says WHICH lead it was about — even when the teammate answers
      // from a number we don't know. Meta accepts overriding the
      // payload at send time even on accounts that refuse it at
      // creation time, so the override always goes out.
      if (quickReplyIndex < 2) {
        const action: LeadAction = quickReplyIndex === 0 ? 'ack' : 'decline';
        out[i] = buildLeadPayload(alertId, action);
      }
      quickReplyIndex++;
      return;
    }
    if (button.type === 'URL') {
      // Only a URL button WITH a variable takes a parameter — Meta
      // rejects a parameter on a static URL.
      if (extractVariableIndices(button.url).length > 0) {
        out[i] = customerPhone;
      }
    }
  });
  return out;
}

/** Short code shown in the alert so a teammate can name the lead. */
export function makeAlertCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 3; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

export interface NotifyLeadArgs {
  accountId: string;
  /** The teammate the lead was handed to. */
  agentId: string;
  conversationId: string | null;
  contactId: string | null;
  customerName: string | null;
  customerPhone: string;
  db?: SupabaseClient;
}

/**
 * Send the lead to a teammate on their personal WhatsApp.
 *
 * Returns the created alert id, or null when the alert was not
 * sent (feature off, no template, no number on the profile, a
 * template we can't fill, or a duplicate alert for the same lead).
 * Never throws: a failed alert must not break the assignment.
 */
export async function notifyAgentOfLead(
  args: NotifyLeadArgs
): Promise<{ alertId: string } | null> {
  const db = args.db ?? supabaseAdmin();
  try {
    const { data: account } = await db
      .from('accounts')
      .select('agent_alert_template, agent_alert_message')
      .eq('id', args.accountId)
      .maybeSingle();
    const templateName = account?.agent_alert_template?.trim();
    if (!templateName) return null; // feature off for this account

    const agent = await getAgentPhone(db, args.accountId, args.agentId);
    if (!agent) return null;

    // One open alert per lead. A customer writing three times must
    // not produce three alerts for the same teammate.
    if (args.conversationId) {
      const { data: existing } = await db
        .from('agent_alerts')
        .select('id')
        .eq('agent_id', args.agentId)
        .eq('conversation_id', args.conversationId)
        .in('status', ['sent', 'asked'])
        .maybeSingle();
      if (existing) return null;
    }

    const { data: template } = await db
      .from('message_templates')
      .select('*')
      .eq('account_id', args.accountId)
      .eq('name', templateName)
      .maybeSingle();
    const tpl = (template as MessageTemplate | null) ?? null;
    if (tpl && countBodyVars(tpl.body_text ?? '') !== 1) {
      console.warn(
        `[agent-alert] template "${templateName}" must have exactly one body variable ({{1}}) — no alert sent.`
      );
      return null;
    }

    const { data: config } = await db
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', args.accountId)
      .maybeSingle();
    if (!config) return null;

    const customerPhone = sanitizePhoneForMeta(args.customerPhone);
    // The display form keeps the "+": WhatsApp only turns a number into
    // a tappable chat link when it is written the international way.
    // Without it the teammate sees bare digits and has to write them
    // down by hand.
    const customerPhoneDisplay = customerPhone ? `+${customerPhone}` : '';
    // The short code lets a teammate juggling several leads name the
    // one they mean ("ok A7F").
    const code = makeAlertCode();
    const text = composeAlertMessage(account?.agent_alert_message ?? '', {
      agentName: agent.fullName,
      customerName: args.customerName ?? '',
      customerPhone: customerPhoneDisplay,
      alertCode: code,
    });
    if (!text) return null;

    const { data: alert, error: alertErr } = await db
      .from('agent_alerts')
      .insert({
        account_id: args.accountId,
        agent_id: args.agentId,
        conversation_id: args.conversationId,
        contact_id: args.contactId,
        customer_name: args.customerName,
        customer_phone: customerPhone,
        code,
        status: 'sent',
      })
      .select('id')
      .single();
    if (alertErr || !alert) {
      console.error('[agent-alert] could not record the alert:', alertErr);
      return null;
    }

    try {
      const accessToken = decrypt(config.access_token);
      let messageId = '';

      if (tpl) {
        try {
          const result = await sendTemplateMessage({
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: agent.phone,
            templateName: tpl.name,
            language: tpl.language ?? 'en_US',
            template: tpl,
            messageParams: {
              body: [text],
              buttonParams: buildAlertButtonParams(
                tpl.buttons,
                alert.id as string,
                customerPhone
              ),
            },
          });
          messageId = result.messageId;
        } catch (err) {
          // Most likely the template is still pending approval (Meta
          // answers with a bare "Invalid parameter"). The lead must not
          // be lost over that — fall back to free-form text, which Meta
          // accepts as long as the teammate has messaged this number
          // within the last 24 hours.
          console.warn(
            `[agent-alert] template send failed for "${tpl.name}" — falling back to a plain message:`,
            err instanceof Error ? err.message : err
          );
        }
      }

      if (!messageId) {
        const result = await sendTextMessage({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: agent.phone,
          text,
        });
        messageId = result.messageId;
      }

      await db
        .from('agent_alerts')
        .update({ whatsapp_message_id: messageId })
        .eq('id', alert.id);
      return { alertId: alert.id as string };
    } catch (err) {
      // The alert never left the building — drop the row so the
      // deadline cron doesn't chase a lead nobody was told about.
      await db.from('agent_alerts').delete().eq('id', alert.id);
      console.error('[agent-alert] could not send the alert:', err);
      return null;
    }
  } catch (err) {
    console.error('[agent-alert] notify failed:', err);
    return null;
  }
}

/**
 * Pull the alert code out of a free-text reply.
 *
 * The code ("H56") is what tells the system WHICH lead a reply is
 * about — and it is the only thing that survives a teammate replying
 * from a different number. The token must stand alone, so ordinary
 * words ("MÁS", "OK") don't look like codes.
 */
export function extractLeadCode(
  text: string | null | undefined
): string | null {
  if (!text) return null;
  const m = text
    .toUpperCase()
    .match(/(?:^|\s)([A-HJ-NP-Z2-9]{3})(?=\s|$|[.,!?;:])/);
  return m ? m[1] : null;
}

/**
 * Find the open alert a reply refers to, by its code.
 *
 * Deliberately independent of who sent it: a teammate replying from a
 * second phone must still be understood, and the code is unguessable
 * enough that a customer quoting it by accident is a non-event (the
 * lookup only matches an alert that is still open).
 */
export async function findLeadByCode(
  db: SupabaseClient,
  accountId: string,
  text: string | null | undefined
): Promise<LeadAlert | null> {
  const code = extractLeadCode(text);
  if (!code) return null;
  const { data } = await db
    .from('agent_alerts')
    .select('*')
    .eq('account_id', accountId)
    .eq('code', code)
    .in('status', ['sent', 'asked'])
    .order('created_at', { ascending: true })
    .limit(1);
  const alert = (data ?? [])[0] as LeadAlert | undefined;
  return alert ?? null;
}

/**
 * Attribute a reply that names a lead by its code.
 *
 * Used when the reply arrives from a number we don't know as a
 * teammate: the code still says which lead it is about.
 */
export async function resolveLeadByCode(args: {
  db: SupabaseClient;
  accountId: string;
  text: string | null | undefined;
}): Promise<LeadResolution | null> {
  const alert = await findLeadByCode(args.db, args.accountId, args.text);
  if (!alert) return null;
  const action = classifyAgentReply(args.text ?? '');
  if (!action) return null;
  return { alertId: alert.id, action, alert };
}

/**
 * Attribute a tap on the alert's own buttons.
 *
 * The quick replies carry the alert id in their payload, so the tap
 * says exactly which lead it was about — and it stays true even when
 * the teammate taps from a number we don't know.
 */
export async function resolveLeadByPayload(args: {
  db: SupabaseClient;
  accountId: string;
  payload: string | null | undefined;
}): Promise<LeadResolution | null> {
  const parsed = parseLeadPayload(args.payload);
  if (!parsed) return null;
  const alert = await loadAlert(args.db, args.accountId, parsed.alertId);
  if (!alert) return null;
  // Already handled — a second tap must not re-open or re-assign.
  if (alert.status !== 'sent' && alert.status !== 'asked') return null;
  return { alertId: alert.id, action: parsed.action, alert };
}

/**
 * Guess what a teammate meant by their reply.
 *
 * Deliberately conservative: an unrecognised message changes
 * nothing, because guessing wrong would close a live lead.
 *
 * The button labels count too — on accounts where Meta refuses
 * quick-reply payloads the tap comes back as plain text ("Ya lo
 * atendí"), and that has to mean the same thing as typing "ok".
 */
export function classifyAgentReply(text: string): LeadAction | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  if (
    /no puedo|no lo puedo|no gracias|pasame|otra persona|reasign|no estoy|no ahora|no puedo ahora/.test(
      t
    )
  ) {
    return 'decline';
  }
  if (
    /(^|\s)(ok|oka|okay|listo|list[aá]s|hecho|recibido|entendido|perfecto|ya est[aá]|voy|dale|gracias|confirmado|atend[ií]do)(\s|$|[!.,])/.test(
      t
    ) ||
    // The label of the "Ya lo atendí" quick reply.
    /ya lo atend[ií]/.test(t)
  ) {
    return 'ack';
  }
  return null;
}

export interface ResolveReplyArgs {
  accountId: string;
  /** Set when the reply came from a teammate's personal number. */
  agentId?: string | null;
  /** Set when the reply came from the customer's own thread. */
  conversationId?: string | null;
  /** The button payload the customer tapped. */
  replyId?: string | null;
  /** The Meta id of the message the reply quotes. */
  quotedMessageId?: string | null;
  /** Free text of the reply. */
  text?: string | null;
  db?: SupabaseClient;
}

export interface LeadResolution {
  alertId: string;
  action: LeadAction;
  alert: LeadAlert;
}

/**
 * Attribute a reply to a lead alert.
 *
 * Three ways to attribute, best first:
 *   1. the button payload names the alert (exact),
 *   2. the reply quotes the alert message (exact),
 *   3. a bare "ok" from a teammate with one open lead (exact),
 *      or with several, the oldest one (best effort).
 */
export async function resolveLeadReply(
  args: ResolveReplyArgs
): Promise<LeadResolution | null> {
  const db = args.db ?? supabaseAdmin();
  try {
    const payload = parseLeadPayload(args.replyId);
    if (payload) {
      const alert = await loadAlert(db, args.accountId, payload.alertId);
      if (alert) return { alertId: alert.id, action: payload.action, alert };
      return null;
    }

    if (args.quotedMessageId) {
      const { data } = await db
        .from('agent_alerts')
        .select('*')
        .eq('account_id', args.accountId)
        .eq('whatsapp_message_id', args.quotedMessageId)
        .in('status', ['sent', 'asked'])
        .maybeSingle();
      const alert = data as LeadAlert | null;
      if (alert) {
        const action =
          args.agentId && args.text
            ? (classifyAgentReply(args.text) ?? 'ack')
            : 'ack';
        return { alertId: alert.id, action, alert };
      }
    }

    if (args.agentId) {
      const action = args.text ? classifyAgentReply(args.text) : null;
      if (!action) return null;
      const { data } = await db
        .from('agent_alerts')
        .select('*')
        .eq('account_id', args.accountId)
        .eq('agent_id', args.agentId)
        .in('status', ['sent', 'asked'])
        .order('created_at', { ascending: true })
        .limit(25);
      const alerts = (data ?? []) as LeadAlert[];
      if (!alerts.length) return null;
      // A code in the reply names the lead ("ok A7F"). Without one,
      // a bare "ok" is taken as the oldest open lead.
      const haystack = (args.text ?? '').toLowerCase();
      const byCode = alerts.find(
        (a) => a.code && haystack.includes(a.code.toLowerCase())
      );
      const alert = byCode ?? alerts[0];
      return { alertId: alert.id, action, alert };
    }

    return null;
  } catch (err) {
    console.error('[agent-alert] could not resolve the reply:', err);
    return null;
  }
}

/** Load one alert of the account. */
export async function loadAlert(
  db: SupabaseClient,
  accountId: string,
  alertId: string
): Promise<LeadAlert | null> {
  const { data } = await db
    .from('agent_alerts')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', alertId)
    .maybeSingle();
  return (data as LeadAlert | null) ?? null;
}

/**
 * Close a lead: the agent took it, or the customer confirmed they
 * were helped. The customer thread is closed so it stops looking like
 * an open case in the inbox — and the customer gets a closing message
 * so the case doesn't just go silent on them.
 */
export async function closeLead(
  db: SupabaseClient,
  alert: LeadAlert,
  reply: string | null
): Promise<void> {
  await db
    .from('agent_alerts')
    .update({
      status: 'acknowledged',
      acknowledged_at: new Date().toISOString(),
      reply,
    })
    .eq('id', alert.id);
  if (alert.conversation_id) {
    await db
      .from('conversations')
      .update({ status: 'closed', updated_at: new Date().toISOString() })
      .eq('id', alert.conversation_id);
  }
  await sendThankYou(db, alert);
}

/**
 * Tell the customer their case is being taken care of.
 *
 * Without this the customer sees silence: the lead moved to a
 * teammate's personal phone and the thread just stopped. Best-effort
 * — a failed thank-you must never undo the close.
 */
async function sendThankYou(
  db: SupabaseClient,
  alert: LeadAlert
): Promise<void> {
  if (!alert.conversation_id) return;
  try {
    const { data: account } = await db
      .from('accounts')
      .select('agent_alert_thankyou_message')
      .eq('id', alert.account_id)
      .maybeSingle();
    const template = (account?.agent_alert_thankyou_message ?? '').trim();
    if (!template) return;

    let agentName = '';
    const { data: agent } = await db
      .from('profiles')
      .select('full_name')
      .eq('user_id', alert.agent_id)
      .maybeSingle();
    agentName = agent?.full_name ?? '';

    const text = composeTemplate(template, {
      agent_name: agentName,
      agent_first_name: agentName.trim().split(/\s+/)[0] ?? '',
    });
    if (!text) return;

    await sendMessageToConversation(db, alert.account_id, {
      conversationId: alert.conversation_id,
      messageType: 'text',
      contentText: text,
      // A closing message is not a step of an active flow — it must
      // not pause the run.
      skipFlowPause: true,
    });
  } catch (err) {
    console.error('[agent-alert] could not send the thank-you:', err);
  }
}

/** Mark a lead as unanswered — it will be escalated by the cron. */
export async function markLeadExpired(
  db: SupabaseClient,
  alertId: string,
  reply: string | null = null
): Promise<void> {
  await db
    .from('agent_alerts')
    .update({ status: 'expired', reply })
    .eq('id', alertId);
}
