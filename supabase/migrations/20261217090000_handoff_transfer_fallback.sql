-- Human handoff: the failed-transfer fallback (docs/handoff-enquiries.md, "Failed-transfer fallback").
--
-- notifications.dedupe_key: makes one notification per event. The handoff follow-up writes
-- 'handoff:<lead id>'; unique per workspace, so of concurrent save_enquiry requests on the same
-- call exactly one notification commits and the others see a unique violation, which PostgreSQL
-- raises only after that row is committed. The agent promises a callback only when the
-- notification exists. Other notifications leave it null (NULLs never conflict).
-- New outcome 'rejected': the transferred leg's status in Sarvam's record said the destination
-- rejected the call. Written only from that record, never from a request.
-- Additive: one nullable column, a partial unique index on a small table, a wider CHECK (no table
-- rewrite; every existing row passes).

ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS dedupe_key text;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_dedupe_key_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_dedupe_key_check
  CHECK (char_length(dedupe_key) BETWEEN 1 AND 200);

CREATE UNIQUE INDEX IF NOT EXISTS notifications_org_dedupe_key_uidx
  ON public.notifications (organization_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_transfer_outcome_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_transfer_outcome_check
  CHECK (transfer_outcome IS NULL OR transfer_outcome IN
    ('connected', 'unanswered', 'busy', 'rejected', 'failed', 'not_attempted', 'attempted',
     'initiated', 'not_transferred'));
