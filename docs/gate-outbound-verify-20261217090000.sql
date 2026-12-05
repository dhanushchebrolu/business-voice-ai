-- Outbound gate: post-migration verification for 20261217090000 (handoff_transfer_fallback).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '7678069749886157684'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '20261217090000'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '20261217090000') = 'd90481f887ff46ad0de63cc52f186c17'
    AND ((SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications'
         AND column_name IN ('dedupe_key')) = 'dedupe_key:text:YES:-'
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notifications_dedupe_key_check' AND conrelid = 'public.notifications'::regclass AND convalidated)
     AND (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'notifications_org_dedupe_key_uidx') = 'CREATE UNIQUE INDEX notifications_org_dedupe_key_uidx ON public.notifications USING btree (organization_id, dedupe_key) WHERE (dedupe_key IS NOT NULL)'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%''rejected''%'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%''not_transferred''%'),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', ((SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications'
         AND column_name IN ('dedupe_key')) = 'dedupe_key:text:YES:-'
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notifications_dedupe_key_check' AND conrelid = 'public.notifications'::regclass AND convalidated)
     AND (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'notifications_org_dedupe_key_uidx') = 'CREATE UNIQUE INDEX notifications_org_dedupe_key_uidx ON public.notifications USING btree (organization_id, dedupe_key) WHERE (dedupe_key IS NOT NULL)'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%''rejected''%'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%''not_transferred''%'),
  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
