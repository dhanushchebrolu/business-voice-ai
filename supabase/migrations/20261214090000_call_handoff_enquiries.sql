-- Human handoff and unanswered enquiries, for every customer's agent (docs/handoff-enquiries.md).
--
-- When the agent cannot answer, the call's lead (the one row per call that request_callback and
-- record_call_outcome already share, by its deterministic id) also records the question, why the
-- agent could not answer, whether the caller wanted to be connected to the team, and what the
-- transfer did. The tenant dashboard reads leads under the existing "tenant leads" policy, so no
-- new access rule is needed. Additive and nullable: existing rows and writers are untouched.

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS interaction_id text,
  ADD COLUMN IF NOT EXISTS agent_config_id uuid REFERENCES public.agent_configs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS enquiry_question text,
  ADD COLUMN IF NOT EXISTS unanswered_reason text,
  ADD COLUMN IF NOT EXISTS handoff_consent text,
  ADD COLUMN IF NOT EXISTS transfer_outcome text,
  ADD COLUMN IF NOT EXISTS handoff_at timestamptz;

ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_handoff_consent_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_handoff_consent_check
  CHECK (handoff_consent IS NULL OR handoff_consent IN ('accepted', 'declined'));

-- attempted: handed to the platform's call transfer, which reports no result to ClickAI.
-- connected / unanswered / busy are written only from a result the platform itself reports.
ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_transfer_outcome_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_transfer_outcome_check
  CHECK (transfer_outcome IS NULL OR transfer_outcome IN
    ('connected', 'unanswered', 'busy', 'failed', 'not_attempted', 'attempted'));

ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_enquiry_lengths_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_enquiry_lengths_check
  CHECK (char_length(enquiry_question) <= 2000 AND char_length(unanswered_reason) <= 200
         AND char_length(interaction_id) <= 200);

-- The dashboard's "needs follow-up" list, newest first, per workspace.
CREATE INDEX IF NOT EXISTS idx_leads_handoff
  ON public.leads (organization_id, handoff_at DESC)
  WHERE handoff_at IS NOT NULL;
