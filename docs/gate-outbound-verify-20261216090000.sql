-- Outbound gate: post-migration verification for 20261216090000 (handoff_transfer_destination).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '7678069749886157684'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '20261216090000'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '20261216090000') = '97d1445004ca764c6c42563c56a6e2bb'
    AND (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = 'transfer_verified_number')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = 'transfer_verified_at')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = 'transfer_verification_interaction_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_end_reason')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_leg_status')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_checked_at')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_attempts')
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_configs_transfer_verified_check' AND conrelid = 'public.agent_configs'::regclass)
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_transfer_evidence_check' AND conrelid = 'public.leads'::regclass)
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_evidence_check' AND conrelid = 'public.leads'::regclass)) LIKE '%transfer_attempts%'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%not_transferred%'
     AND to_regclass('public.idx_leads_transfer_pending') IS NOT NULL
     AND NOT has_table_privilege('authenticated', 'public.agent_configs', 'UPDATE')),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = 'transfer_verified_number')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = 'transfer_verified_at')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = 'transfer_verification_interaction_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_end_reason')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_leg_status')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_checked_at')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_attempts')
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_configs_transfer_verified_check' AND conrelid = 'public.agent_configs'::regclass)
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_transfer_evidence_check' AND conrelid = 'public.leads'::regclass)
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_evidence_check' AND conrelid = 'public.leads'::regclass)) LIKE '%transfer_attempts%'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%not_transferred%'
     AND to_regclass('public.idx_leads_transfer_pending') IS NOT NULL
     AND NOT has_table_privilege('authenticated', 'public.agent_configs', 'UPDATE')),
  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
