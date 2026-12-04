-- Rollback of 20261214090000_call_handoff_enquiries.sql. Run only after the Worker that writes
-- these columns has been rolled back: an older Worker never reads or writes them.
-- Drops the saved enquiry details (question, reason, consent, transfer result); the leads
-- themselves (name, phone, asked_about) stay. Export them first if they are still needed:
--   COPY (SELECT id, organization_id, interaction_id, enquiry_question, unanswered_reason,
--                handoff_consent, transfer_outcome, handoff_at
--         FROM public.leads WHERE handoff_at IS NOT NULL) TO STDOUT WITH CSV HEADER;
BEGIN;
DROP INDEX IF EXISTS public.idx_leads_handoff;
ALTER TABLE public.leads
  DROP CONSTRAINT IF EXISTS leads_enquiry_lengths_check,
  DROP CONSTRAINT IF EXISTS leads_transfer_outcome_check,
  DROP CONSTRAINT IF EXISTS leads_handoff_consent_check,
  DROP COLUMN IF EXISTS handoff_at,
  DROP COLUMN IF EXISTS transfer_outcome,
  DROP COLUMN IF EXISTS handoff_consent,
  DROP COLUMN IF EXISTS unanswered_reason,
  DROP COLUMN IF EXISTS enquiry_question,
  DROP COLUMN IF EXISTS agent_config_id,
  DROP COLUMN IF EXISTS interaction_id;
COMMIT;
