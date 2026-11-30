-- Rollback for 20261203090000_razorpay_mode_isolation_and_api_keys.sql.
-- Refuses (and changes nothing) while any data exists that the old schema
-- cannot hold: a business with both a test and a live connection, an
-- api_key connection, or a payment request without a booking.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.razorpay_connections GROUP BY organization_id, business_id, provider HAVING count(*) > 1)
     OR EXISTS (SELECT 1 FROM public.razorpay_connections WHERE auth_type = 'api_key')
     OR EXISTS (SELECT 1 FROM public.payment_requests WHERE booking_id IS NULL) THEN
    RAISE EXCEPTION 'rollback refused: rows exist that only the new schema can hold';
  END IF;
END $$;

DROP FUNCTION public.reclaim_payment_webhook_event(text, text, integer);
ALTER TABLE public.payment_webhook_events DROP COLUMN claimed_at, DROP COLUMN attempts;

DROP INDEX public.idx_payment_requests_business_mode_created;
ALTER TABLE public.payment_requests
  DROP CONSTRAINT payment_requests_source_booking,
  DROP CONSTRAINT payment_requests_connection_tenant_mode_fkey,
  DROP COLUMN source, DROP COLUMN description, DROP COLUMN customer_name,
  DROP COLUMN customer_contact, DROP COLUMN created_by, DROP COLUMN mode;
ALTER TABLE public.payment_requests ALTER COLUMN booking_id SET NOT NULL;

DROP TRIGGER razorpay_connections_mode_immutable ON public.razorpay_connections;
DROP FUNCTION public.razorpay_connections_mode_immutable();
DROP INDEX public.idx_razorpay_connections_one_agent_connection;
ALTER TABLE public.razorpay_connections
  DROP CONSTRAINT razorpay_connections_tenant_mode_key,
  DROP CONSTRAINT razorpay_connections_one_per_mode,
  DROP CONSTRAINT razorpay_connections_key_matches_mode,
  ADD CONSTRAINT razorpay_connections_organization_id_business_id_provider_key
    UNIQUE (organization_id, business_id, provider);
ALTER TABLE public.razorpay_connections
  DROP COLUMN use_for_agents, DROP COLUMN encrypted_webhook_secret,
  DROP COLUMN key_id, DROP COLUMN auth_type, DROP COLUMN mode;

COMMIT;
