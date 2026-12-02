-- Rollback of 20261211090000_sarvam_mcp_connection.sql.
-- NOT run automatically. Removes the agent builder's Sarvam sign-in store; the stored (encrypted)
-- Sarvam tokens and pending sign-ins are lost, so an admin connects Sarvam again after a
-- re-apply. Nothing else reads these tables: the operator bridge and the pipeline work without
-- them. Re-runnable.

DROP TABLE IF EXISTS public.sarvam_mcp_oauth_states;
DROP TABLE IF EXISTS public.sarvam_mcp_connections;
