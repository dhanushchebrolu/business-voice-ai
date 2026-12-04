-- Outbound gate: post-migration verification for 20261214090000 (call_handoff_enquiries).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '7678069749886157684'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '20261214090000'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '20261214090000') = '879c7416f188607d657eceb091e313ae'
    AND (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'interaction_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'agent_config_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'enquiry_question')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'unanswered_reason')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'handoff_consent')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_outcome')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'handoff_at')
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_handoff_consent_check' AND conrelid = 'public.leads'::regclass)
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_enquiry_lengths_check' AND conrelid = 'public.leads'::regclass)
     AND to_regclass('public.idx_leads_handoff') IS NOT NULL),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'interaction_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'agent_config_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'enquiry_question')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'unanswered_reason')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'handoff_consent')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'transfer_outcome')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'handoff_at')
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_handoff_consent_check' AND conrelid = 'public.leads'::regclass)
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_enquiry_lengths_check' AND conrelid = 'public.leads'::regclass)
     AND to_regclass('public.idx_leads_handoff') IS NOT NULL),
  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
