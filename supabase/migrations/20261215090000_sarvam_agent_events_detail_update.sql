-- The call outcome's lead outbox needs to mark its row done (docs/handoff-enquiries.md).
--
-- record_call_outcome and the reconciliation sweep save a call's due lead, then write the lead's
-- id (or why it was skipped) into that call_outcome row's detail (completeDueLead). The table was
-- created with SELECT, INSERT and DELETE for service_role only (20261111090300), so that UPDATE
-- was refused ("permission denied for table sarvam_agent_events", first seen in production on
-- 2026-12-04 08:13 UTC): the lead itself was saved, but its row stayed due and every retry failed.
--
-- Grants UPDATE of the detail column alone, to service_role alone. Kind, status, organization,
-- integration and interaction stay unchangeable, and anon/authenticated still have nothing. The
-- opt-out trigger on UPDATE OF detail already exists (20261209100000) and is SECURITY DEFINER.
-- Idempotent: granting a privilege that is already held changes nothing.

GRANT UPDATE (detail) ON public.sarvam_agent_events TO service_role;
