import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { engineSendInteractive } from '@/lib/automations/meta-send';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { pickAutoAssignAgent } from '@/lib/automations/auto-assign';
import {
  buildLeadPayload,
  markLeadExpired,
  notifyAgentOfLead,
  type LeadAlert,
} from '@/lib/whatsapp/agent-alert';

/**
 * GET /api/agent-alerts/cron
 *
 * Escalates leads nobody picked up.
 *
 * The team answers from their personal phone, so a lead that reaches
 * an inbox and stays there is a lead that rots. This sweep closes
 * that gap in two steps:
 *
 *   1. Nobody answered the alert within the account's timeout → ask
 *      the CUSTOMER whether they were helped ("were you helped?").
 *      One tap answers it.
 *   2. Still nothing after twice that timeout → hand the lead to
 *      another teammate and let them know.
 *
 * Each alert carries its own deadline, so several leads can be in
 * flight at once and each one escalates on its own clock.
 *
 * Auth: re-uses AUTOMATION_CRON_SECRET, like the automation and
 * inbox crons — one secret to provision.
 *
 * Hosting: hit it on a schedule (Vercel Cron / external pinger).
 * Every 5 minutes is plenty; the first step's deadline is measured
 * in minutes, so a slow cron shows up as a late check.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  const supplied = request.headers.get('x-cron-secret') ?? '';
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = supabaseAdmin();
  const summary = {
    accounts: 0,
    checked: 0,
    reassigned: 0,
    failed: 0,
  };

  const { data: accounts } = await db
    .from('accounts')
    .select('id, agent_alert_template, agent_alert_timeout_minutes')
    .not('agent_alert_template', 'is', null);

  for (const account of accounts ?? []) {
    if (!account.agent_alert_template) continue;
    summary.accounts++;
    const timeoutMs =
      Number(account.agent_alert_timeout_minutes || 15) * 60 * 1000;
    const now = Date.now();

    const { data: alerts } = await db
      .from('agent_alerts')
      .select('*')
      .eq('account_id', account.id)
      .in('status', ['sent', 'asked'])
      .order('created_at', { ascending: true })
      .limit(100);

    for (const row of alerts ?? []) {
      const alert = row as unknown as LeadAlert;
      const age = now - new Date(alert.created_at).getTime();

      // Step 1 — nobody answered: ask the customer.
      if (alert.status === 'sent' && age >= timeoutMs) {
        summary.checked++;
        const asked = await askCustomer({
          db,
          accountId: account.id,
          alert,
        });
        if (asked === 'failed') summary.failed++;
        continue;
      }

      // Step 2 — the customer didn't answer either: hand it over.
      if (alert.status === 'asked' && age >= timeoutMs * 2) {
        summary.reassigned++;
        await markLeadExpired(db, alert.id, 'no answer');
        await handOver(db, alert);
      }
    }
  }

  return NextResponse.json(summary);
}

/**
 * Ask the customer whether they were helped.
 *
 * The buttons carry the alert id, so the answer is attributed to
 * exactly this lead — and to nothing else.
 */
async function askCustomer(args: {
  db: ReturnType<typeof supabaseAdmin>;
  accountId: string;
  alert: LeadAlert;
}): Promise<'sent' | 'skipped' | 'failed'> {
  const { db, accountId, alert } = args;
  if (!alert.conversation_id || !alert.contact_id) return 'skipped';

  let agentName = '';
  const { data: agent } = await db
    .from('profiles')
    .select('full_name')
    .eq('user_id', alert.agent_id)
    .maybeSingle();
  agentName = agent?.full_name ?? '';
  const firstName = agentName.trim().split(/\s+/)[0] ?? '';

  let auditUserId: string;
  try {
    auditUserId = await resolveAuditUserId(db, accountId);
  } catch {
    return 'skipped';
  }

  try {
    await engineSendInteractive({
      accountId,
      userId: auditUserId,
      conversationId: alert.conversation_id,
      contactId: alert.contact_id,
      payload: {
        kind: 'buttons',
        body: firstName
          ? `¿Pudiste resolver tu consulta con ${firstName}?`
          : '¿Pudiste resolver tu consulta?',
        buttons: [
          {
            id: buildLeadPayload(alert.id, 'customer_ack'),
            title: 'Sí, gracias',
          },
          {
            id: buildLeadPayload(alert.id, 'customer_reassign'),
            title: 'No, otra persona',
          },
        ],
      },
    });
    await db
      .from('agent_alerts')
      .update({ status: 'asked' })
      .eq('id', alert.id);
    return 'sent';
  } catch (err) {
    console.error(
      '[agent-alerts] could not ask the customer:',
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
}

/**
 * Hand the lead to another teammate and let them know.
 */
async function handOver(
  db: ReturnType<typeof supabaseAdmin>,
  alert: LeadAlert
): Promise<void> {
  const { data: account } = await db
    .from('accounts')
    .select('agent_alert_template')
    .eq('id', alert.account_id)
    .maybeSingle();
  const picked = await pickAutoAssignAgent(alert.account_id, {
    excludeUserIds: [alert.agent_id],
    requirePhone: !!account?.agent_alert_template,
  });
  if (!picked) {
    console.warn(`[agent-alerts] nobody else can take alert ${alert.id}`);
    return;
  }
  if (alert.conversation_id) {
    await db
      .from('conversations')
      .update({
        assigned_agent_id: picked.user_id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', alert.conversation_id);
  }
  await notifyAgentOfLead({
    db,
    accountId: alert.account_id,
    agentId: picked.user_id,
    conversationId: alert.conversation_id,
    contactId: alert.contact_id,
    customerName: alert.customer_name,
    customerPhone: alert.customer_phone,
  });
}
