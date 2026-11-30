-- Who may be dialled, checked by the database itself. The application already checks; these checks
-- run in the same transaction as the write, so a change made at the same moment cannot slip
-- between the check and the write. A check locks the customer row FOR SHARE; a closure, a new
-- admin pause and a new do-not-call entry lock it too, so each either commits first and is seen,
-- or waits until the check has committed.
--
--   trg_call_logs_outbound_eligibility   BEFORE INSERT of a new outbound call (SQLSTATE PC002,
--                                        message "CUSTOMER_NOT_ELIGIBLE: <reason>"): closed
--                                        customer, phone lock, admin pause, ineligible number,
--                                        do-not-call destination. Nothing is reserved.
--   authorize_outbound_dial(call)        called right before the provider request; checks all of
--                                        the above again, the emergency stop, calling hours, the
--                                        age of the reservation (5 minutes) and, for a campaign
--                                        call, that the campaign runs and still claims the
--                                        contact; then records call_logs.dial_authorized_at once.
--   trg_phone_numbers_closed_customer    BEFORE INSERT or UPDATE of a number (SQLSTATE PC003,
--                                        message "CUSTOMER_CLOSED: ..."). Suspending, releasing,
--                                        switching off and other writes stay possible.
--   admin pause                          a pause hold (phone_numbers.metadata admin_hold, any
--                                        source but "inbound_off") on any number the customer
--                                        still uses stops all their outbound calls. A hold that
--                                        cannot be read counts as a pause.
--   apply_call_opt_out (triggers)        an opt-out said on a Sarvam call puts the other party on
--                                        the do-not-call list, once per call. The number is the
--                                        call record's own (inbound: the caller; outbound: the
--                                        number dialled), never anything the agent said or sent.
--   do-not-contact leads                 cannot be cleared, renumbered, moved or deleted, by any
--                                        role; only reverse_lead_opt_out (signed-in owner or
--                                        admin, with a reason, audited) clears one.
--
-- Apply BEFORE deploying the Worker that calls authorize_outbound_dial (it dials nothing without
-- it). With the older Worker: editing a do-not-contact lead's status is refused. No existing row
-- changes (earlier opt-outs are not backfilled). Re-runnable.
-- Rollback: docs/production-rollback-20261205100000-closed-customer-outbound-guards.sql

ALTER TABLE public.call_logs ADD COLUMN IF NOT EXISTS dial_authorized_at timestamptz;

-- A pause an admin put on any number the customer still uses. Unreadable holds count.
CREATE OR REPLACE FUNCTION public.outbound_admin_paused(_org uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.phone_numbers
     WHERE organization_id = _org
       AND status NOT IN ('released', 'suspended')
       AND metadata ? 'admin_hold'
       AND (metadata -> 'admin_hold' ->> 'source') IS DISTINCT FROM 'inbound_off')
$$;

-- Whether this customer may not call this number: an opted-out contact, or a do-not-contact lead
-- (leads are typed by people, so their digits are compared, with or without +91 or a leading 0).
CREATE OR REPLACE FUNCTION public.outbound_destination_suppressed(_org uuid, _destination text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
      SELECT 1 FROM public.contacts
       WHERE organization_id = _org AND phone = _destination AND opted_out)
    OR EXISTS (
      SELECT 1 FROM public.leads
       WHERE organization_id = _org AND status = 'do_not_contact'
         AND regexp_replace(phone, '[^0-9]', '', 'g') IN (
               substr(_destination, 2),
               CASE WHEN _destination LIKE '+91%' THEN substr(_destination, 4) END,
               CASE WHEN _destination LIKE '+91%' THEN '0' || substr(_destination, 4) END))
$$;

-- Why this customer (and number) may not make an outbound call now, or NULL. Locks the customer
-- row until the end of the transaction. The number is read without a lock: locking it here
-- could deadlock with a number change that is waiting for the customer row.
CREATE OR REPLACE FUNCTION public.outbound_ineligibility(_org uuid, _phone_number_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  lifecycle text;
BEGIN
  SELECT lifecycle_status::text INTO lifecycle
    FROM public.organizations WHERE id = _org FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'organization_not_found';
  END IF;
  IF lifecycle IN ('suspended', 'cancelled', 'archived') THEN
    RETURN 'customer_closed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.organization_feature_locks
              WHERE organization_id = _org AND feature = 'phone' AND locked) THEN
    RETURN 'phone_locked';
  END IF;
  IF public.outbound_admin_paused(_org) THEN
    RETURN 'admin_paused';
  END IF;
  IF _phone_number_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.phone_numbers
        WHERE id = _phone_number_id AND organization_id = _org
          AND status = 'active' AND outbound_enabled) THEN
    RETURN 'number_not_eligible';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_outbound_eligibility()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  reason text;
BEGIN
  reason := public.outbound_ineligibility(NEW.organization_id, NEW.phone_number_id);
  IF reason IS NULL
     AND public.outbound_destination_suppressed(NEW.organization_id, NEW.destination_number) THEN
    reason := 'opted_out';
  END IF;
  IF reason IS NOT NULL THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_ELIGIBLE: %', reason USING ERRCODE = 'PC002';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_call_logs_outbound_eligibility ON public.call_logs;
CREATE TRIGGER trg_call_logs_outbound_eligibility
  BEFORE INSERT ON public.call_logs
  FOR EACH ROW
  WHEN (NEW.direction = 'outbound' AND NEW.status = 'initiated')
  EXECUTE FUNCTION public.enforce_outbound_eligibility();

-- The last database step before the provider request. Authorizes one call once.
CREATE OR REPLACE FUNCTION public.authorize_outbound_dial(_call_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c record;
  reason text;
BEGIN
  SELECT organization_id, phone_number_id, destination_number, contact_id, campaign_id,
         campaign_contact_id, started_at
    INTO c
    FROM public.call_logs WHERE id = _call_id AND direction = 'outbound';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'refused', 'reason', 'call_not_found');
  END IF;
  -- The customer first (the same lock order as admission), then the call.
  reason := public.outbound_ineligibility(c.organization_id, c.phone_number_id);
  IF reason IS NULL AND EXISTS (
       SELECT 1 FROM public.platform_settings
        WHERE key = 'outbound.calling_paused'
          AND COALESCE((value ->> 'enabled')::boolean, false)) THEN
    reason := 'outbound_paused';
  END IF;
  IF reason IS NULL AND c.destination_number IS NULL THEN
    reason := 'destination_unknown';
  END IF;
  IF reason IS NULL AND (
       public.outbound_destination_suppressed(c.organization_id, c.destination_number)
       OR EXISTS (SELECT 1 FROM public.contacts WHERE id = c.contact_id AND opted_out)) THEN
    reason := 'opted_out';
  END IF;
  IF reason IS NULL
     AND NOT public.within_outbound_calling_hours(public.outbound_admission_now()) THEN
    reason := 'outside_calling_hours';
  END IF;
  -- An authorization belongs to the reservation just made, never to an old one.
  IF reason IS NULL
     AND (c.started_at IS NULL OR c.started_at < now() - interval '5 minutes') THEN
    reason := 'reservation_expired';
  END IF;
  IF reason IS NULL AND (c.campaign_id IS NOT NULL OR c.campaign_contact_id IS NOT NULL) THEN
    -- Locked as admission locks them: a pause or cancel commits first and is seen, or waits.
    PERFORM 1
      FROM public.campaigns g
      JOIN public.campaign_contacts e ON e.campaign_id = g.id
     WHERE g.id = c.campaign_id AND g.organization_id = c.organization_id
       AND g.status = 'running' AND g.dispatch_mode = 'instant_outbound_fallback'
       AND e.id = c.campaign_contact_id AND e.organization_id = c.organization_id
       AND e.status = 'calling' AND e.current_call_id = _call_id
       FOR SHARE OF g, e;
    IF NOT FOUND THEN
      reason := 'campaign_not_active';
    END IF;
  END IF;
  IF reason IS NOT NULL THEN
    RETURN jsonb_build_object('result', 'refused', 'reason', reason);
  END IF;
  UPDATE public.call_logs SET dial_authorized_at = clock_timestamp()
   WHERE id = _call_id AND status = 'initiated' AND dial_authorized_at IS NULL;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'refused', 'reason', 'call_not_open');
  END IF;
  RETURN jsonb_build_object('result', 'authorized');
END;
$$;

-- ============ a new pause or do-not-call entry waits for dials being authorized ============
CREATE OR REPLACE FUNCTION public.serialize_with_outbound_dial()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.organizations WHERE id = NEW.organization_id FOR NO KEY UPDATE;
  RETURN NEW;
END;
$$;

-- Named to run before trg_phone_numbers_closed_customer, so the stronger lock is taken first.
DROP TRIGGER IF EXISTS trg_phone_numbers_admin_pause ON public.phone_numbers;
CREATE TRIGGER trg_phone_numbers_admin_pause
  BEFORE INSERT ON public.phone_numbers
  FOR EACH ROW WHEN (NEW.metadata ? 'admin_hold')
  EXECUTE FUNCTION public.serialize_with_outbound_dial();

DROP TRIGGER IF EXISTS trg_phone_numbers_admin_pause_change ON public.phone_numbers;
CREATE TRIGGER trg_phone_numbers_admin_pause_change
  BEFORE UPDATE ON public.phone_numbers
  FOR EACH ROW WHEN (
    NEW.metadata ? 'admin_hold'
    AND ((NEW.metadata -> 'admin_hold') IS DISTINCT FROM (OLD.metadata -> 'admin_hold')
         OR NEW.status IS DISTINCT FROM OLD.status
         OR NEW.organization_id IS DISTINCT FROM OLD.organization_id))
  EXECUTE FUNCTION public.serialize_with_outbound_dial();

DROP TRIGGER IF EXISTS trg_contacts_outbound_serialize ON public.contacts;
CREATE TRIGGER trg_contacts_outbound_serialize
  BEFORE INSERT OR UPDATE OF opted_out, phone ON public.contacts
  FOR EACH ROW WHEN (NEW.opted_out)
  EXECUTE FUNCTION public.serialize_with_outbound_dial();

DROP TRIGGER IF EXISTS trg_leads_outbound_serialize ON public.leads;
CREATE TRIGGER trg_leads_outbound_serialize
  BEFORE INSERT OR UPDATE OF status, phone ON public.leads
  FOR EACH ROW WHEN (NEW.status = 'do_not_contact')
  EXECUTE FUNCTION public.serialize_with_outbound_dial();

-- ============ do-not-contact leads are permanent until an audited reversal ============
-- The reversal's pass through the guard: a row it writes and removes in its own transaction. No
-- application role can write this table, so nothing else can make one. The server role may read
-- it (every table is readable by it); it never holds a committed row.
CREATE TABLE IF NOT EXISTS public.lead_opt_out_reversal_tickets (
  lead_id uuid PRIMARY KEY,
  transaction_id bigint NOT NULL DEFAULT txid_current()
);
ALTER TABLE public.lead_opt_out_reversal_tickets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lead_opt_out_reversal_tickets FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.lead_opt_out_reversal_tickets TO service_role;

CREATE OR REPLACE FUNCTION public.leads_do_not_contact_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER -- the organizations lookup must not depend on the caller's RLS view
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Allowed only as part of deleting the workspace itself (the organization row is gone).
    IF OLD.status = 'do_not_contact'
       AND EXISTS (SELECT 1 FROM public.organizations WHERE id = OLD.organization_id) THEN
      RAISE EXCEPTION 'lead % is on the do-not-contact list and cannot be deleted', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'do_not_contact' THEN
    IF NEW.status IS DISTINCT FROM 'do_not_contact'
       AND NOT EXISTS (SELECT 1 FROM public.lead_opt_out_reversal_tickets
                        WHERE lead_id = OLD.id AND transaction_id = txid_current()) THEN
      RAISE EXCEPTION 'lead % is on the do-not-contact list; only the audited reversal can clear it', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.phone IS DISTINCT FROM OLD.phone
       OR NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
      RAISE EXCEPTION 'lead % is on the do-not-contact list; its number and workspace cannot change', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leads_do_not_contact_guard ON public.leads;
CREATE TRIGGER trg_leads_do_not_contact_guard
  BEFORE UPDATE OR DELETE ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.leads_do_not_contact_guard();

CREATE OR REPLACE FUNCTION public.leads_do_not_contact_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.leads WHERE status = 'do_not_contact') THEN
    RAISE EXCEPTION 'leads holds do-not-contact entries and cannot be truncated'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_leads_do_not_contact_truncate_guard ON public.leads;
CREATE TRIGGER trg_leads_do_not_contact_truncate_guard
  BEFORE TRUNCATE ON public.leads
  FOR EACH STATEMENT EXECUTE FUNCTION public.leads_do_not_contact_truncate_guard();

-- The only way to clear a do-not-contact lead, as reverse_contact_opt_out is for contacts. The
-- actor is the signed-in user of the request, never a parameter.
CREATE OR REPLACE FUNCTION public.reverse_lead_opt_out(
  p_lead_id uuid,
  p_organization_id uuid,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_role text;
  v_lead public.leads%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR coalesce(auth.role(), '') <> 'authenticated' THEN
    RAISE EXCEPTION 'a signed-in owner or admin is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'check_violation';
  END IF;
  SELECT role::text INTO v_role FROM public.organization_members
    WHERE organization_id = p_organization_id AND user_id = v_actor;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'only an owner or admin can remove a do-not-contact entry'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v_lead FROM public.leads
    WHERE id = p_lead_id AND organization_id = p_organization_id
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_lead.status IS DISTINCT FROM 'do_not_contact' THEN
    RETURN; -- nothing to reverse (e.g. a duplicate request); no second audit row
  END IF;

  INSERT INTO public.lead_opt_out_reversal_tickets (lead_id) VALUES (p_lead_id);
  UPDATE public.leads SET status = 'new' WHERE id = p_lead_id;
  DELETE FROM public.lead_opt_out_reversal_tickets WHERE lead_id = p_lead_id;

  INSERT INTO public.audit_logs
    (admin_user_id, action, entity_type, entity_id, organization_id, old_value, new_value, reason)
  VALUES (
    v_actor,
    'lead.opt_out_reversed',
    'lead',
    p_lead_id::text,
    p_organization_id,
    jsonb_build_object('status', 'do_not_contact', 'phone', v_lead.phone),
    jsonb_build_object('status', 'new', 'actor_role', v_role),
    btrim(p_reason)
  );
END;
$$;

-- ============ an opt-out said on a call reaches the do-not-call list ============
-- What Sarvam's result variables say (flat, or grouped as final / output).
CREATE OR REPLACE FUNCTION public.call_result_says_opt_out(_vars jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM (VALUES (_vars), (_vars -> 'final'), (_vars -> 'output')) AS v(o)
     WHERE lower(o ->> 'opted_out') IN ('true', 'yes')
        OR lower(o ->> 'do_not_call') IN ('true', 'yes')
        OR o ->> 'outbound_result' = 'opted_out')
$$;

-- Applies one interaction's opt-out to the do-not-call list: once per call record, so that a
-- later audited reversal is not undone when the same call is reported again. Reads the number
-- from the call record alone.
CREATE OR REPLACE FUNCTION public.apply_call_opt_out(_org uuid, _interaction text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
  said boolean;
  v_phone text;
  v_contact uuid;
BEGIN
  IF _org IS NULL OR coalesce(_interaction, '') = '' THEN
    RETURN;
  END IF;
  -- The agent's outcome and the call record may be written at the same moment: one at a time per
  -- interaction, so that whichever comes second sees the first.
  PERFORM pg_advisory_xact_lock(hashtextextended('opt_out:' || _org::text || ':' || _interaction, 0));
  said := EXISTS (
    SELECT 1 FROM public.sarvam_agent_events
     WHERE organization_id = _org AND interaction_id = _interaction
       AND kind = 'call_outcome' AND detail ->> 'opted_out' = 'true');
  FOR r IN
    SELECT id, business_id, direction, caller_number, destination_number, final_agent_variables
      FROM public.call_logs
     WHERE organization_id = _org AND provider = 'sarvam'
       AND (provider_call_id = _interaction OR provider_metadata ->> 'interaction_id' = _interaction)
  LOOP
    IF NOT (said OR public.call_result_says_opt_out(r.final_agent_variables)) THEN
      CONTINUE;
    END IF;
    v_phone := CASE r.direction WHEN 'inbound' THEN r.caller_number ELSE r.destination_number END;
    -- Withheld or unreadable: there is no trusted number to list.
    IF v_phone IS NULL OR v_phone !~ '^\+[1-9]\d{6,14}$' THEN
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM public.audit_logs
                WHERE organization_id = _org AND action = 'contact.opt_out_from_call'
                  AND new_value ->> 'call_id' = r.id::text) THEN
      CONTINUE;
    END IF;
    -- The contact row before the customer row, the order an update of the contact takes them
    -- (NO KEY: a reservation that holds the customer row may still reference this contact).
    PERFORM 1 FROM public.contacts
      WHERE organization_id = _org AND phone = v_phone FOR NO KEY UPDATE;
    INSERT INTO public.contacts
      (organization_id, business_id, phone, source, opted_out, opted_out_at, opted_out_reason)
    VALUES (_org, r.business_id, v_phone, r.direction || '_call', true, now(), 'Requested during a call')
    ON CONFLICT (organization_id, phone) DO UPDATE
      SET opted_out = true, opted_out_at = now(), opted_out_reason = 'Requested during a call'
      WHERE NOT public.contacts.opted_out;
    SELECT id INTO v_contact FROM public.contacts WHERE organization_id = _org AND phone = v_phone;
    UPDATE public.campaign_contacts SET status = 'opted_out', next_attempt_at = NULL
     WHERE organization_id = _org AND contact_id = v_contact
       AND status IN ('pending', 'retry_scheduled');
    INSERT INTO public.audit_logs (action, entity_type, entity_id, organization_id, new_value, reason)
    VALUES ('contact.opt_out_from_call', 'contact', v_contact::text, _org,
            jsonb_build_object('call_id', r.id, 'interaction_id', _interaction,
                               'direction', r.direction, 'phone', v_phone),
            'Requested during a call');
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.opt_out_from_agent_outcome()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.apply_call_opt_out(NEW.organization_id, NEW.interaction_id);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.opt_out_from_call_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.apply_call_opt_out(NEW.organization_id, NEW.provider_call_id);
  IF (NEW.provider_metadata ->> 'interaction_id') IS DISTINCT FROM NEW.provider_call_id THEN
    PERFORM public.apply_call_opt_out(NEW.organization_id, NEW.provider_metadata ->> 'interaction_id');
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sarvam_agent_events_opt_out ON public.sarvam_agent_events;
CREATE TRIGGER trg_sarvam_agent_events_opt_out
  AFTER INSERT OR UPDATE OF detail ON public.sarvam_agent_events
  FOR EACH ROW WHEN (NEW.kind = 'call_outcome' AND NEW.detail ->> 'opted_out' = 'true')
  EXECUTE FUNCTION public.opt_out_from_agent_outcome();

DROP TRIGGER IF EXISTS trg_call_logs_opt_out ON public.call_logs;
CREATE TRIGGER trg_call_logs_opt_out
  AFTER INSERT OR UPDATE OF provider_call_id, provider_metadata, caller_number, destination_number,
    final_agent_variables ON public.call_logs
  FOR EACH ROW WHEN (NEW.provider = 'sarvam')
  EXECUTE FUNCTION public.opt_out_from_call_record();

CREATE OR REPLACE FUNCTION public.guard_closed_customer_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  lifecycle text;
BEGIN
  IF NEW.organization_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Only writes that give a customer a number, or bring one into use.
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'released' THEN
      RETURN NEW;
    END IF;
  ELSIF NOT (
       NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR (NEW.status IS DISTINCT FROM OLD.status
        AND NEW.status NOT IN ('suspended', 'released', 'failed'))
    OR (NEW.inbound_enabled AND NOT OLD.inbound_enabled)
    OR (NEW.outbound_enabled AND NOT OLD.outbound_enabled)) THEN
    RETURN NEW;
  END IF;
  SELECT lifecycle_status::text INTO lifecycle
    FROM public.organizations WHERE id = NEW.organization_id FOR SHARE;
  IF lifecycle IN ('suspended', 'cancelled', 'archived') THEN
    RAISE EXCEPTION 'CUSTOMER_CLOSED: a number cannot be assigned to or switched on for a % customer', lifecycle
      USING ERRCODE = 'PC003';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_phone_numbers_closed_customer ON public.phone_numbers;
CREATE TRIGGER trg_phone_numbers_closed_customer
  BEFORE INSERT OR UPDATE ON public.phone_numbers
  FOR EACH ROW EXECUTE FUNCTION public.guard_closed_customer_number();

REVOKE ALL ON FUNCTION public.outbound_admin_paused(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbound_destination_suppressed(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.serialize_with_outbound_dial() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.leads_do_not_contact_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.leads_do_not_contact_truncate_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.reverse_lead_opt_out(uuid, uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.reverse_lead_opt_out(uuid, uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.call_result_says_opt_out(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_call_opt_out(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.opt_out_from_agent_outcome() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.opt_out_from_call_record() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbound_ineligibility(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_outbound_eligibility() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_closed_customer_number() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.authorize_outbound_dial(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_outbound_dial(uuid) TO service_role;
