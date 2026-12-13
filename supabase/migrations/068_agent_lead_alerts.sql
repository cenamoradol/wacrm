-- ============================================================
-- 068_agent_lead_alerts.sql
--
-- Notify a teammate on their PERSONAL WhatsApp when a lead is
-- assigned to them, and keep the CRM informed about what happened.
--
-- The problem this solves: the sales team does not answer in the
-- CRM inbox — they answer from their own phone. The business number
-- sends the lead to the agent, the agent talks to the customer
-- directly, and the CRM is left with a conversation nobody ever
-- touched. Leads rot, customers wait.
--
-- The mechanism:
--   1. A lead is assigned to an agent (an `assign_conversation`
--      step, or the AI assistant handing off).
--   2. The platform sends the AGENT a WhatsApp template on the
--      agent's personal number (profiles.phone) telling them they
--      have a customer and which number to write to.
--   3. The agent replies to that alert from their own phone. That
--      reply lands on the BUSINESS number, so the webhook sees it
--      and the CRM learns the agent took the lead — without the
--      agent ever opening the app.
--   4. An alert nobody answers is escalated by the cron: the
--      customer is asked whether they were helped, and if nobody
--      answers that either, the lead is reassigned.
--
-- Each alert is one row in `agent_alerts`, so several leads can be
-- in flight at once and each one keeps its own deadline.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- The agent's personal WhatsApp number.
--
-- Nullable: an account may not use this feature at all, and an
-- agent who has no number simply is not picked by the rotation.
-- ------------------------------------------------------------
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS phone TEXT;

-- Lookup by phone happens on every inbound message (to recognise a
-- teammate replying to an alert) and on every rotation.
CREATE INDEX IF NOT EXISTS idx_profiles_phone
  ON profiles (phone)
  WHERE phone IS NOT NULL AND phone <> '';

-- ------------------------------------------------------------
-- Per-account configuration for the agent alert.
--
-- `agent_alert_template` is the NAME of an approved Meta message
-- template (the one the admin submits under Settings → Templates).
-- Empty = the feature is off: no alert is ever sent.
--
-- The alert goes from the business number to a teammate's personal
-- number, which Meta treats as a business-initiated conversation —
-- so free-form text is rejected outside the 24h window and a
-- template is required.
-- ------------------------------------------------------------
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS agent_alert_template TEXT;

-- The text the agent receives. Placeholders are substituted by the
-- sender: {{agent_name}}, {{customer_name}}, {{customer_phone}}.
-- Kept customer-facing-free on purpose (it is team-facing copy), so
-- it does not belong in the translation catalogue.
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS agent_alert_message TEXT NOT NULL DEFAULT
    'Hola {{agent_name}}, tenés un cliente nuevo: {{customer_name}}.
📞 {{customer_phone}}
Alerta {{alert_code}} — respondé "ok" cuando lo tomes.';

-- Minutes of silence before the lead is escalated.
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS agent_alert_timeout_minutes INTEGER NOT NULL DEFAULT 15;

ALTER TABLE accounts
  DROP CONSTRAINT IF EXISTS accounts_agent_alert_timeout_minutes_positive;
ALTER TABLE accounts
  ADD CONSTRAINT accounts_agent_alert_timeout_minutes_positive
  CHECK (agent_alert_timeout_minutes > 0);

-- The message the customer receives when the lead is handed to a
-- teammate. Empty = send nothing (the lead still gets assigned).
ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS handoff_message TEXT;

-- ------------------------------------------------------------
-- Ownership across a `wait`.
--
-- The automation engine refuses to send a message on a conversation
-- that a human owns — unless THIS run assigned it ("assign, then
-- introduce yourself" is legitimate). A run that parks at a `wait`
-- step and resumes later would lose that exemption, so the
-- assignments travel with the pending execution.
-- ------------------------------------------------------------
ALTER TABLE automation_pending_executions
  ADD COLUMN IF NOT EXISTS assigned_conversation_ids UUID[] NOT NULL DEFAULT '{}';

-- ------------------------------------------------------------
-- AGENT ALERTS
--
-- One row per lead handed to a teammate. The table is both the
-- audit trail ("who was told about which customer, and what
-- happened") and the queue the escalation cron works on.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_alerts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- The teammate the lead was handed to.
  agent_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The customer thread the lead belongs to.
  conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  customer_name TEXT,
  customer_phone TEXT NOT NULL,
  -- Meta's id of the alert message, so a reply that quotes it can
  -- be attributed to this exact alert.
  whatsapp_message_id TEXT,
  -- Short human code shown in the alert ("Alerta A7F") so an agent
  -- juggling several leads can disambiguate a plain-text reply.
  code TEXT,
  status TEXT NOT NULL DEFAULT 'sent'
    CHECK (status IN ('sent', 'asked', 'acknowledged', 'declined', 'expired')),
  -- What the agent replied, when we could tell.
  reply TEXT,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The escalation cron scans for open alerts, oldest first.
CREATE INDEX IF NOT EXISTS idx_agent_alerts_open
  ON agent_alerts (account_id, created_at)
  WHERE status IN ('sent', 'asked');

-- Per agent: the pending alerts, oldest first. Used to attribute a
-- bare "ok" to the oldest open lead and to avoid duplicate alerts
-- for the same customer.
CREATE INDEX IF NOT EXISTS idx_agent_alerts_agent_open
  ON agent_alerts (agent_id, created_at)
  WHERE status IN ('sent', 'asked');

-- Reply attribution by quoted message id.
CREATE INDEX IF NOT EXISTS idx_agent_alerts_message
  ON agent_alerts (whatsapp_message_id)
  WHERE whatsapp_message_id IS NOT NULL;

ALTER TABLE agent_alerts ENABLE ROW LEVEL SECURITY;

-- Read-only for members; writes happen exclusively through the
-- service role (the engine and the webhook).
DROP POLICY IF EXISTS agent_alerts_select ON agent_alerts;
CREATE POLICY agent_alerts_select ON agent_alerts FOR SELECT
  USING (
    account_id IN (
      SELECT p.account_id FROM profiles p WHERE p.user_id = auth.uid()
    )
  );

GRANT SELECT ON agent_alerts TO authenticated;

-- ------------------------------------------------------------
-- Lead reply codes.
--
-- The buttons of the agent-alert template carry a payload that
-- encodes WHICH alert they belong to, so a teammate juggling three
-- leads cannot be confused. The pattern is:
--
--   lead:<alert uuid>:ack     → the agent took the lead
--   lead:<alert uuid>:decline → the agent can't take it
--
-- The customer-side check (sent by the escalation cron) uses the
-- same shape with a `customer` source. The payload is built in
-- `src/lib/whatsapp/agent-alert.ts`.
-- ------------------------------------------------------------
