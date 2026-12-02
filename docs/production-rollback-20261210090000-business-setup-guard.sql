-- Rollback of 20261210090000_business_setup_guard.sql.
-- NOT run automatically. Safe with either version of the code, and the only migration of this
-- release that may be rolled back while the release Worker is live: it only removes the guard, so
-- an old wizard tab behaves as it did before and the new wizard is unaffected. No row changes.
-- Re-runnable.

DROP TRIGGER IF EXISTS trg_businesses_one_per_customer ON public.businesses;
DROP TRIGGER IF EXISTS trg_agent_configs_one_per_customer ON public.agent_configs;
DROP FUNCTION IF EXISTS public.one_setup_per_customer();
