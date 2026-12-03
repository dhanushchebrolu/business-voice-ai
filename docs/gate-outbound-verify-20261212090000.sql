-- Outbound gate: post-migration verification for 20261212090000 (voice_language_all_languages).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '7678069749886157684'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '20261212090000'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '20261212090000') = 'c01e450625ee61274c776ba4598fc643'
    AND ((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.agent_voice_language_settings'::regclass AND conname = 'agent_voice_language_policy' AND convalidated) LIKE '%cardinality(allowed_languages) <= 12)%'
     AND (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.agent_voice_language_settings'::regclass AND conname = 'agent_voice_language_policy' AND convalidated) LIKE '%default_language = ANY (allowed_languages)%'
     AND (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.agent_voice_language_settings'::regclass AND conname = 'agent_voice_language_policy' AND convalidated) LIKE '%allowed_languages @> ARRAY[''English''::text, ''Hindi''::text]%'),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', ((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.agent_voice_language_settings'::regclass AND conname = 'agent_voice_language_policy' AND convalidated) LIKE '%cardinality(allowed_languages) <= 12)%'
     AND (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.agent_voice_language_settings'::regclass AND conname = 'agent_voice_language_policy' AND convalidated) LIKE '%default_language = ANY (allowed_languages)%'
     AND (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.agent_voice_language_settings'::regclass AND conname = 'agent_voice_language_policy' AND convalidated) LIKE '%allowed_languages @> ARRAY[''English''::text, ''Hindi''::text]%'),
  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
