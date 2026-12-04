-- Rollback of 20261215090000_sarvam_agent_events_detail_update.sql: service_role can no longer
-- update a call outcome's detail. No data changes; completeDueLead fails again as it did before
-- (the lead is still saved, its outcome row stays due).
BEGIN;
REVOKE UPDATE (detail) ON public.sarvam_agent_events FROM service_role;
COMMIT;
