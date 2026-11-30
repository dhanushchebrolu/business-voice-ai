-- Rollback of 20261205100000_closed_customer_outbound_guards.sql.
-- NOT run automatically. Permitted only while the build that was live before the release still
-- serves all traffic (an abandoned release). PROHIBITED once the release Worker is deployed
-- (docs/production-deployment-runbook.md, step 15). The release
-- Worker places no outbound call without authorize_outbound_dial. Removing this removes the
-- database's refusal of calls and number assignments for closed customers, the admin pause and
-- do-not-call checks, the protection of do-not-contact leads and the recording of call opt-outs.
-- Contacts already put on the do-not-call list stay; only the recorded dial authorization times
-- are lost. Re-runnable.

DROP TRIGGER IF EXISTS trg_call_logs_opt_out ON public.call_logs;
DROP TRIGGER IF EXISTS trg_sarvam_agent_events_opt_out ON public.sarvam_agent_events;
DROP TRIGGER IF EXISTS trg_leads_do_not_contact_truncate_guard ON public.leads;
DROP TRIGGER IF EXISTS trg_leads_do_not_contact_guard ON public.leads;
DROP TRIGGER IF EXISTS trg_leads_outbound_serialize ON public.leads;
DROP TRIGGER IF EXISTS trg_contacts_outbound_serialize ON public.contacts;
DROP TRIGGER IF EXISTS trg_phone_numbers_admin_pause_change ON public.phone_numbers;
DROP TRIGGER IF EXISTS trg_phone_numbers_admin_pause ON public.phone_numbers;
DROP FUNCTION IF EXISTS public.opt_out_from_call_record();
DROP FUNCTION IF EXISTS public.opt_out_from_agent_outcome();
DROP FUNCTION IF EXISTS public.apply_call_opt_out(uuid, text);
DROP FUNCTION IF EXISTS public.call_result_says_opt_out(jsonb);
DROP FUNCTION IF EXISTS public.reverse_lead_opt_out(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.leads_do_not_contact_truncate_guard();
DROP FUNCTION IF EXISTS public.leads_do_not_contact_guard();
DROP TABLE IF EXISTS public.lead_opt_out_reversal_tickets;
DROP FUNCTION IF EXISTS public.serialize_with_outbound_dial();
DROP TRIGGER IF EXISTS trg_phone_numbers_closed_customer ON public.phone_numbers;
DROP TRIGGER IF EXISTS trg_call_logs_outbound_eligibility ON public.call_logs;
DROP FUNCTION IF EXISTS public.guard_closed_customer_number();
DROP FUNCTION IF EXISTS public.authorize_outbound_dial(uuid);
DROP FUNCTION IF EXISTS public.enforce_outbound_eligibility();
DROP FUNCTION IF EXISTS public.outbound_ineligibility(uuid, uuid);
DROP FUNCTION IF EXISTS public.outbound_destination_suppressed(uuid, text);
DROP FUNCTION IF EXISTS public.outbound_admin_paused(uuid);
ALTER TABLE public.call_logs DROP COLUMN IF EXISTS dial_authorized_at;
