-- Rollback of 20261216090000_handoff_transfer_destination.sql. Run only after the Worker that reads
-- and writes these columns has been rolled back: an older Worker never uses them.
-- Drops the verified team numbers (owners verify again after a later re-release) and Sarvam's
-- recorded transfer results; the leads and their enquiries stay. Results the old outcome list does
-- not know become 'attempted' again. Export them first if they are still needed:
--   COPY (SELECT id, organization_id, transfer_outcome, transfer_end_reason, transfer_leg_status,
--                transfer_checked_at, transfer_attempts FROM public.leads
--          WHERE transfer_checked_at IS NOT NULL OR transfer_attempts > 0)
--     TO STDOUT WITH CSV HEADER;
BEGIN;
DROP INDEX IF EXISTS public.idx_leads_transfer_pending;
UPDATE public.leads SET transfer_outcome = 'attempted'
 WHERE transfer_outcome IN ('initiated', 'not_transferred');
ALTER TABLE public.leads
  DROP CONSTRAINT IF EXISTS leads_transfer_evidence_check,
  DROP CONSTRAINT IF EXISTS leads_transfer_outcome_check,
  DROP COLUMN IF EXISTS transfer_attempts,
  DROP COLUMN IF EXISTS transfer_checked_at,
  DROP COLUMN IF EXISTS transfer_leg_status,
  DROP COLUMN IF EXISTS transfer_end_reason;
ALTER TABLE public.leads ADD CONSTRAINT leads_transfer_outcome_check
  CHECK (transfer_outcome IS NULL OR transfer_outcome IN
    ('connected', 'unanswered', 'busy', 'failed', 'not_attempted', 'attempted'));
ALTER TABLE public.agent_configs
  DROP CONSTRAINT IF EXISTS agent_configs_transfer_verified_check,
  DROP COLUMN IF EXISTS transfer_verification_interaction_id,
  DROP COLUMN IF EXISTS transfer_verified_at,
  DROP COLUMN IF EXISTS transfer_verified_number;
COMMIT;
