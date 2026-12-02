-- Restore rehearsal only (docs/production-backup-and-restore-rehearsal.md, part B). NEVER run against production.
-- Local restore target only: make the default privileges of role postgres in schema public match
-- production's BEFORE schema.sql creates objects. The local stack grants ALL on new tables,
-- functions and sequences to anon, authenticated and service_role; production does not.
-- schema.sql then adds production's own defaults (ALTER DEFAULT PRIVILEGES ...) and grants.

-- Guard: refuse production (its PostgreSQL system identifier), before any statement below runs.
-- Run inside the restore's single transaction, so a refusal changes nothing.
DO $guard$
BEGIN
  IF (SELECT system_identifier FROM pg_control_system()) = 7678069749886157684 THEN
    RAISE EXCEPTION 'REFUSED: this is production (system identifier 7678069749886157684). This script is for a local restore target only.';
  END IF;
END
$guard$;

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" REVOKE ALL ON TABLES FROM "anon", "authenticated", "service_role";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" REVOKE ALL ON FUNCTIONS FROM "anon", "authenticated", "service_role";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" REVOKE ALL ON SEQUENCES FROM "anon", "authenticated", "service_role";
