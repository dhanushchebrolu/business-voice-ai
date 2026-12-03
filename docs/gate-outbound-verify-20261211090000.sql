-- Outbound gate: post-migration verification for 20261211090000 (sarvam_mcp_connection).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '7678069749886157684'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '20261211090000'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '20261211090000') = '9364da15d9a1bde79144e0ebde3f20fb'
    AND ((SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sarvam_mcp_connections'
         AND column_name IN ('id', 'client_id', 'redirect_uri', 'encrypted_tokens', 'access_expires_at', 'connected_by', 'connected_at', 'last_error', 'updated_at'))
         = 'access_expires_at:timestamp with time zone:YES:-,client_id:text:NO:-,connected_at:timestamp with time zone:YES:-,connected_by:uuid:YES:-,encrypted_tokens:text:YES:-,id:text:NO:''default''::text,last_error:text:YES:-,redirect_uri:text:NO:-,updated_at:timestamp with time zone:NO:now()'
     AND (SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sarvam_mcp_oauth_states'
         AND column_name IN ('state_hash', 'code_verifier', 'created_by', 'created_at', 'expires_at', 'consumed_at'))
         = 'code_verifier:text:NO:-,consumed_at:timestamp with time zone:YES:-,created_at:timestamp with time zone:NO:now(),created_by:uuid:NO:-,expires_at:timestamp with time zone:NO:-,state_hash:text:NO:-'
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.sarvam_mcp_connections'))
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sarvam_mcp_connections')
     AND NOT has_table_privilege('anon', 'public.sarvam_mcp_connections', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND NOT has_table_privilege('authenticated', 'public.sarvam_mcp_connections', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND has_table_privilege('service_role', 'public.sarvam_mcp_connections', 'SELECT, INSERT, UPDATE, DELETE')
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.sarvam_mcp_oauth_states'))
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sarvam_mcp_oauth_states')
     AND NOT has_table_privilege('anon', 'public.sarvam_mcp_oauth_states', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND NOT has_table_privilege('authenticated', 'public.sarvam_mcp_oauth_states', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND has_table_privilege('service_role', 'public.sarvam_mcp_oauth_states', 'SELECT, INSERT, UPDATE, DELETE')),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', ((SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sarvam_mcp_connections'
         AND column_name IN ('id', 'client_id', 'redirect_uri', 'encrypted_tokens', 'access_expires_at', 'connected_by', 'connected_at', 'last_error', 'updated_at'))
         = 'access_expires_at:timestamp with time zone:YES:-,client_id:text:NO:-,connected_at:timestamp with time zone:YES:-,connected_by:uuid:YES:-,encrypted_tokens:text:YES:-,id:text:NO:''default''::text,last_error:text:YES:-,redirect_uri:text:NO:-,updated_at:timestamp with time zone:NO:now()'
     AND (SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sarvam_mcp_oauth_states'
         AND column_name IN ('state_hash', 'code_verifier', 'created_by', 'created_at', 'expires_at', 'consumed_at'))
         = 'code_verifier:text:NO:-,consumed_at:timestamp with time zone:YES:-,created_at:timestamp with time zone:NO:now(),created_by:uuid:NO:-,expires_at:timestamp with time zone:NO:-,state_hash:text:NO:-'
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.sarvam_mcp_connections'))
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sarvam_mcp_connections')
     AND NOT has_table_privilege('anon', 'public.sarvam_mcp_connections', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND NOT has_table_privilege('authenticated', 'public.sarvam_mcp_connections', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND has_table_privilege('service_role', 'public.sarvam_mcp_connections', 'SELECT, INSERT, UPDATE, DELETE')
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.sarvam_mcp_oauth_states'))
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sarvam_mcp_oauth_states')
     AND NOT has_table_privilege('anon', 'public.sarvam_mcp_oauth_states', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND NOT has_table_privilege('authenticated', 'public.sarvam_mcp_oauth_states', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND has_table_privilege('service_role', 'public.sarvam_mcp_oauth_states', 'SELECT, INSERT, UPDATE, DELETE')),
  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
