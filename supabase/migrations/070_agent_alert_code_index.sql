-- ============================================================
-- 070_agent_alert_code_index.sql
--
-- Lookup by the short code the lead alert carries ("ok H56").
--
-- A reply that names its code is understood even when it comes from
-- a number the platform doesn't know as a teammate's (the teammate
-- answered from a second phone) — so the code has to be indexed to
-- stay cheap on the webhook's hot path.
--
-- Idempotent — safe to re-run.
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_agent_alerts_code
  ON agent_alerts (code)
  WHERE code IS NOT NULL;
