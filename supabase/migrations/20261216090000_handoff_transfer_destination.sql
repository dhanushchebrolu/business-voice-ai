-- Human handoff: a verified team destination per agent, and the transfer result Sarvam reports
-- (docs/handoff-enquiries.md, "Live transfer").
--
-- agent_configs: the owner's team number stays in transfer_number and the on/off switch in
-- capabilities (transfer_to_human). A real caller is transferred only once that exact number has
-- passed a supervised test transfer: transfer_verified_number holds the E.164 number that passed,
-- so changing the number un-verifies it with no extra write. Only the server writes these columns
-- (authenticated has no INSERT/UPDATE on agent_configs since 20260908110000).
--
-- leads: what Sarvam's call record said about a transfer ClickAI asked for. transfer_end_reason is
-- the call's end_reason (CALL_TRANSFER when the platform transferred the live call),
-- transfer_leg_status the transferred leg's status when Sarvam's record carries one (raw, as given).
-- transfer_attempts counts the transfers ClickAI started on the call: a new one only after the
-- previous one was reported failed, so every attempt before the last one failed, and
-- transfer_outcome is always the latest attempt's result.
-- New outcomes: initiated (the platform transferred the call; whether the team answered is not
-- reported) and not_transferred (the call ended without a transfer). Additive: nullable columns,
-- plus the counter, which defaults to 0 (no table rewrite).

ALTER TABLE public.agent_configs
  ADD COLUMN IF NOT EXISTS transfer_verified_number text,
  ADD COLUMN IF NOT EXISTS transfer_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS transfer_verification_interaction_id text;

ALTER TABLE public.agent_configs DROP CONSTRAINT IF EXISTS agent_configs_transfer_verified_check;
ALTER TABLE public.agent_configs ADD CONSTRAINT agent_configs_transfer_verified_check
  CHECK (
    (transfer_verified_number IS NULL OR transfer_verified_number ~ '^\+[1-9][0-9]{6,14}$')
    AND char_length(transfer_verification_interaction_id) <= 200
  );

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS transfer_end_reason text,
  ADD COLUMN IF NOT EXISTS transfer_leg_status text,
  ADD COLUMN IF NOT EXISTS transfer_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS transfer_attempts integer NOT NULL DEFAULT 0;

ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_transfer_outcome_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_transfer_outcome_check
  CHECK (transfer_outcome IS NULL OR transfer_outcome IN
    ('connected', 'unanswered', 'busy', 'failed', 'not_attempted', 'attempted',
     'initiated', 'not_transferred'));

ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_transfer_evidence_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_transfer_evidence_check
  CHECK (char_length(transfer_end_reason) <= 100 AND char_length(transfer_leg_status) <= 200
         AND transfer_attempts BETWEEN 0 AND 1000);

-- The transfer-result sweep: transfers still waiting for Sarvam's call record.
CREATE INDEX IF NOT EXISTS idx_leads_transfer_pending
  ON public.leads (handoff_at)
  WHERE transfer_outcome = 'attempted';
