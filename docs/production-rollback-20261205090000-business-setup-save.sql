-- Rollback of 20261205090000_business_setup_save.sql.
-- NOT run automatically. Permitted only while the build that was live before the release still
-- serves all traffic (an abandoned release). PROHIBITED once the release Worker is deployed
-- (docs/production-deployment-runbook.md, step 15). The older
-- wizard never calls these functions, so leaving them is harmless; the newer one cannot save
-- without them. Drops only functions; every row saved through them stays. Re-runnable.

DO $$
BEGIN
  -- The guard calls lock_business_setup: dropping it underneath would break those inserts.
  IF to_regprocedure('public.one_setup_per_customer()') IS NOT NULL THEN
    RAISE EXCEPTION 'ROLLBACK_REFUSED: roll back 20261206090000 (the guard) first';
  END IF;
END $$;
DROP FUNCTION IF EXISTS public.save_business_setup(uuid, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.lock_business_setup(uuid);
