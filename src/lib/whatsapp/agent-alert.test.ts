import { describe, it, expect, vi, beforeEach } from 'vitest';

const sent: Array<{ conversationId: string; text: string }> = [];
vi.mock('@/lib/whatsapp/send-message', () => ({
  sendMessageToConversation: async (
    _db: unknown,
    _accountId: string,
    params: { conversationId: string; contentText: string }
  ) => {
    sent.push({
      conversationId: params.conversationId,
      text: params.contentText,
    });
    return { messageId: 'm1' };
  },
}));

import {
  buildAlertButtonParams,
  buildLeadPayload,
  classifyAgentReply,
  closeLead,
  composeAlertMessage,
  extractLeadCode,
  parseLeadPayload,
  resolveLeadReply,
} from './agent-alert';
import type { LeadAlert } from './agent-alert';
import { countBodyVars } from './template-validators';

// ------------------------------------------------------------
// A minimal chainable Supabase fake. It records the filters and
// resolves with the rows that match them, which is all
// `resolveLeadReply` needs.
// ------------------------------------------------------------
interface AlertRow {
  id: string;
  account_id: string;
  agent_id: string;
  conversation_id: string | null;
  contact_id: string | null;
  customer_name: string | null;
  customer_phone: string;
  whatsapp_message_id: string | null;
  code: string | null;
  status: LeadAlert['status'];
  reply: string | null;
  acknowledged_at: string | null;
  created_at: string;
}

function alert(overrides: Partial<AlertRow> = {}): AlertRow {
  return {
    id: 'alert-1',
    account_id: 'acct-1',
    agent_id: 'agent-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    customer_name: 'Carlos',
    customer_phone: '+5491100000000',
    whatsapp_message_id: 'wamid.1',
    code: 'ABC',
    status: 'sent',
    reply: null,
    acknowledged_at: null,
    created_at: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeDb(rows: AlertRow[]) {
  const filters: Record<string, unknown> = {};
  const match = () =>
    rows.filter((row) =>
      Object.entries(filters).every(([col, value]) => {
        if (Array.isArray(value))
          return value.includes(row[col as keyof AlertRow]);
        return row[col as keyof AlertRow] === value;
      })
    );
  const chain: Record<string, unknown> = {
    select: () => chain,
    eq: (col: string, value: unknown) => {
      filters[col] = value;
      return chain;
    },
    in: (col: string, values: unknown[]) => {
      filters[col] = values;
      return chain;
    },
    order: () => chain,
    limit: () => chain,
    maybeSingle: async () => ({ data: match()[0] ?? null }),
    then: (resolve: (v: unknown) => void) => resolve({ data: match() }),
  };
  return { from: () => chain } as never;
}

describe('parseLeadPayload', () => {
  it('reads the alert id and the action out of a payload', () => {
    expect(parseLeadPayload('lead:abc-123:ack')).toEqual({
      alertId: 'abc-123',
      action: 'ack',
    });
  });

  it('ignores payloads that are not ours', () => {
    expect(parseLeadPayload('menu_option_1')).toBeNull();
    expect(parseLeadPayload('lead:abc-123:explode')).toBeNull();
    expect(parseLeadPayload('lead:')).toBeNull();
    expect(parseLeadPayload(null)).toBeNull();
  });

  it('round-trips with buildLeadPayload', () => {
    const payload = buildLeadPayload('abc-123', 'customer_reassign');
    expect(parseLeadPayload(payload)).toEqual({
      alertId: 'abc-123',
      action: 'customer_reassign',
    });
  });
});

describe('classifyAgentReply', () => {
  it('recognises an acknowledgement', () => {
    for (const text of ['ok', 'OK!', 'listo', 'hecho', 'recibido', 'voy']) {
      expect(classifyAgentReply(text)).toBe('ack');
    }
  });

  it('recognises the label of the acknowledgement quick reply', () => {
    // On accounts where Meta refuses quick-reply payloads the tap
    // comes back as plain text — it has to mean the same thing.
    expect(classifyAgentReply('Ya lo atendí')).toBe('ack');
    expect(classifyAgentReply('ya lo atendi')).toBe('ack');
  });

  it('recognises a refusal', () => {
    for (const text of [
      'no puedo',
      'No puedo ahora',
      'pasame a otro',
      'no estoy',
    ]) {
      expect(classifyAgentReply(text)).toBe('decline');
    }
  });

  it('leaves an unrecognised message alone', () => {
    // Guessing wrong would close a live lead, so silence is the
    // only safe answer here.
    expect(classifyAgentReply('hola, te escribo por el auto')).toBeNull();
    expect(classifyAgentReply('')).toBeNull();
  });
});

describe('composeAlertMessage', () => {
  it('fills the placeholders', () => {
    expect(
      composeAlertMessage(
        'Hola {{agent_name}}, tenés a {{customer_name}} ({{customer_phone}}) — alerta {{alert_code}}',
        {
          agentName: 'Ana',
          customerName: 'Carlos',
          customerPhone: '+5491100000000',
          alertCode: 'A7F',
        }
      )
    ).toBe('Hola Ana, tenés a Carlos (+5491100000000) — alerta A7F');
  });

  it('falls back to the phone when the customer has no name', () => {
    expect(
      composeAlertMessage('{{customer_name}}', {
        agentName: 'Ana',
        customerName: '',
        customerPhone: '+5491100000000',
        alertCode: 'A7F',
      })
    ).toBe('+5491100000000');
  });
});

describe('countBodyVars', () => {
  it('counts distinct body variables', () => {
    expect(countBodyVars('Hola {{1}}')).toBe(1);
    expect(countBodyVars('Hola {{1}}, {{2}}')).toBe(2);
    expect(countBodyVars('Hola {{1}} {{1}}')).toBe(1);
    expect(countBodyVars('Hola')).toBe(0);
  });
});

describe('buildAlertButtonParams', () => {
  it('ties each quick reply to the alert and passes the phone to the URL button', () => {
    const params = buildAlertButtonParams(
      [
        { type: 'QUICK_REPLY', text: 'Ya lo atendí', payload: 'a' },
        { type: 'QUICK_REPLY', text: 'No puedo', payload: 'd' },
        { type: 'URL', text: 'Escribir', url: 'https://wa.me/{{1}}' },
      ],
      'alert-9',
      '+5491100000000'
    );
    expect(params[0]).toBe('lead:alert-9:ack');
    expect(params[1]).toBe('lead:alert-9:decline');
    expect(params[2]).toBe('+5491100000000');
  });

  it('always ties the quick replies to the alert, even without a template payload', () => {
    // Meta accepts overriding the payload at send time even on
    // accounts that refuse it at creation time — and the override is
    // what makes a tap say WHICH lead it was about.
    const params = buildAlertButtonParams(
      [
        { type: 'QUICK_REPLY', text: 'Ya lo atendí' },
        { type: 'QUICK_REPLY', text: 'No puedo' },
      ],
      'alert-9',
      '+5491100000000'
    );
    expect(params[0]).toBe('lead:alert-9:ack');
    expect(params[1]).toBe('lead:alert-9:decline');
  });

  it('leaves a static URL button without a parameter', () => {
    // Meta rejects a parameter on a URL that has no variable.
    const params = buildAlertButtonParams(
      [{ type: 'URL', text: 'Escribir', url: 'https://example.com' }],
      'alert-9',
      '+5491100000000'
    );
    expect(params[0]).toBeUndefined();
  });
});

describe('extractLeadCode', () => {
  it('reads the code out of a reply', () => {
    expect(extractLeadCode('ok H56')).toBe('H56');
    expect(extractLeadCode('H56')).toBe('H56');
    expect(extractLeadCode('ok h56')).toBe('H56');
    expect(extractLeadCode('no puedo H56')).toBe('H56');
  });

  it('ignores ordinary words and partial tokens', () => {
    // The code must stand alone — "MÁS" and "ok" are not codes.
    expect(extractLeadCode('ok')).toBeNull();
    expect(extractLeadCode('MÁS')).toBeNull();
    expect(extractLeadCode('xH56')).toBeNull();
    expect(extractLeadCode('H56x')).toBeNull();
    expect(extractLeadCode(null)).toBeNull();
  });
});

describe('closeLead', () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it('closes the thread and thanks the customer', async () => {
    const db = {
      from: (table: string) => {
        if (table === 'accounts') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    agent_alert_thankyou_message:
                      'Gracias {{agent_first_name}}!',
                  },
                }),
              }),
            }),
          };
        }
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { full_name: 'Saod Ruiz' } }),
              }),
            }),
          };
        }
        // conversations + agent_alerts
        return {
          update: () => ({ eq: () => Promise.resolve({ error: null }) }),
        };
      },
    } as never;

    await closeLead(db, alert({ id: 'a1' }), 'ok');

    expect(sent).toHaveLength(1);
    expect(sent[0].conversationId).toBe('conv-1');
    expect(sent[0].text).toBe('Gracias Saod!');
  });

  it('closes silently when the account has no thank-you message', async () => {
    const db = {
      from: (table: string) => {
        if (table === 'accounts') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { agent_alert_thankyou_message: null },
                }),
              }),
            }),
          };
        }
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { full_name: 'Saod' } }),
              }),
            }),
          };
        }
        return {
          update: () => ({ eq: () => Promise.resolve({ error: null }) }),
        };
      },
    } as never;

    await closeLead(db, alert({ id: 'a1' }), 'ok');
    expect(sent).toHaveLength(0);
  });
});

describe('resolveLeadReply — attribution', () => {
  it('attributes by button payload', async () => {
    const rows = [alert({ id: 'alert-2' })];
    const resolution = await resolveLeadReply({
      db: makeDb(rows),
      accountId: 'acct-1',
      replyId: buildLeadPayload('alert-2', 'ack'),
    });
    expect(resolution?.alertId).toBe('alert-2');
    expect(resolution?.action).toBe('ack');
  });

  it('attributes by the quoted alert message', async () => {
    const rows = [alert({ id: 'alert-3', whatsapp_message_id: 'wamid.3' })];
    const resolution = await resolveLeadReply({
      db: makeDb(rows),
      accountId: 'acct-1',
      agentId: 'agent-1',
      quotedMessageId: 'wamid.3',
      text: 'ok',
    });
    expect(resolution?.alertId).toBe('alert-3');
    expect(resolution?.action).toBe('ack');
  });

  it('falls back to the oldest open lead for a bare "ok"', async () => {
    const rows = [
      alert({ id: 'older', created_at: '2026-12-01T09:00:00.000Z' }),
      alert({ id: 'newer', created_at: '2026-12-01T11:00:00.000Z' }),
    ];
    const resolution = await resolveLeadReply({
      db: makeDb(rows),
      accountId: 'acct-1',
      agentId: 'agent-1',
      text: 'ok',
    });
    // The oldest open lead — a bare "ok" can't say which one it was.
    expect(resolution?.alertId).toBe('older');
  });

  it('uses the alert code in the reply to pick the right lead', async () => {
    const rows = [
      alert({
        id: 'older',
        code: 'AAA',
        created_at: '2026-12-01T09:00:00.000Z',
      }),
      alert({
        id: 'newer',
        code: 'XYZ',
        created_at: '2026-12-01T11:00:00.000Z',
      }),
    ];
    const resolution = await resolveLeadReply({
      db: makeDb(rows),
      accountId: 'acct-1',
      agentId: 'agent-1',
      text: 'ok XYZ',
    });
    expect(resolution?.alertId).toBe('newer');
  });

  it('ignores a message it cannot interpret', async () => {
    const rows = [alert()];
    const resolution = await resolveLeadReply({
      db: makeDb(rows),
      accountId: 'acct-1',
      agentId: 'agent-1',
      text: 'te escribo por el auto que vi en la web',
    });
    expect(resolution).toBeNull();
  });
});
