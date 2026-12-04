-- Outbound gate: post-migration verification for 20261215090000 (sarvam_agent_events_detail_update).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '7678069749886157684'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '20261215090000'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '20261215090000') = '348575e8fa7970fb78218377ab6ed2da'
    AND (has_column_privilege('service_role', 'public.sarvam_agent_events', 'detail', 'UPDATE')
     AND NOT has_table_privilege('service_role', 'public.sarvam_agent_events', 'UPDATE')
     AND NOT has_column_privilege('service_role', 'public.sarvam_agent_events', 'kind', 'UPDATE')
     AND NOT has_column_privilege('service_role', 'public.sarvam_agent_events', 'status', 'UPDATE')
     AND NOT has_column_privilege('service_role', 'public.sarvam_agent_events', 'organization_id', 'UPDATE')
     AND NOT has_any_column_privilege('anon', 'public.sarvam_agent_events', 'UPDATE')
     AND NOT has_any_column_privilege('authenticated', 'public.sarvam_agent_events', 'UPDATE')),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', (has_column_privilege('service_role', 'public.sarvam_agent_events', 'detail', 'UPDATE')
     AND NOT has_table_privilege('service_role', 'public.sarvam_agent_events', 'UPDATE')
     AND NOT has_column_privilege('service_role', 'public.sarvam_agent_events', 'kind', 'UPDATE')
     AND NOT has_column_privilege('service_role', 'public.sarvam_agent_events', 'status', 'UPDATE')
     AND NOT has_column_privilege('service_role', 'public.sarvam_agent_events', 'organization_id', 'UPDATE')
     AND NOT has_any_column_privilege('anon', 'public.sarvam_agent_events', 'UPDATE')
     AND NOT has_any_column_privilege('authenticated', 'public.sarvam_agent_events', 'UPDATE')),
  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
