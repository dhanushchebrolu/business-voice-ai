-- Rollback of 20261217090000_handoff_transfer_fallback.sql. Run only after the Worker that writes
-- notifications.dedupe_key has been rolled back (an older Worker never uses it), and before any
-- rollback of 20261216090000 (whose outcome list has no 'rejected'). The notifications already
-- sent and the leads stay. 'rejected' results become 'failed', the nearest older outcome.
-- Export them first if needed:
--   COPY (SELECT id, organization_id, transfer_outcome FROM public.leads
--          WHERE transfer_outcome = 'rejected') TO STDOUT WITH CSV HEADER;
BEGIN;
UPDATE public.leads SET transfer_outcome = 'failed' WHERE transfer_outcome = 'rejected';
ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_transfer_outcome_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_transfer_outcome_check
  CHECK (transfer_outcome IS NULL OR transfer_outcome IN
    ('connected', 'unanswered', 'busy', 'failed', 'not_attempted', 'attempted',
     'initiated', 'not_transferred'));
DROP INDEX IF EXISTS public.notifications_org_dedupe_key_uidx;
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS notifications_dedupe_key_check,
  DROP COLUMN IF EXISTS dedupe_key;
COMMIT;
