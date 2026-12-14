-- ============================================================
-- 069_agent_thankyou.sql
--
-- Close the loop with the customer.
--
-- When a teammate takes a lead ("ok") — or the customer confirms
-- they were helped — the customer is left with silence: nobody told
-- them what happened to their case. This adds the closing message
-- the customer reads.
--
-- The text lives on the account (team-facing copy, editable per
-- account), with the same placeholders as the alert message so it can
-- name the agent.
--
-- Empty = send nothing (the lead still closes, silently).
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS agent_alert_thankyou_message TEXT;

-- Same default as the alert message: the customer should always be
-- told something. Admins can blank it out per account.
UPDATE accounts
   SET agent_alert_thankyou_message =
       '¡Gracias! Tu caso ya está atendido por {{agent_name}}. Cualquier cosa que necesites, escríbenos por aquí.'
 WHERE agent_alert_thankyou_message IS NULL;

-- Lookup by the short code the alert carries ("ok H56"). A reply that
-- names its code is understood even when it comes from a number the
-- platform doesn't know as a teammate's.
CREATE INDEX IF NOT EXISTS idx_agent_alerts_code
  ON agent_alerts (code)
  WHERE code IS NOT NULL;
