-- Razorpay merchant integration P0: test/live isolation, API-key connections,
-- standalone payment links, retryable customer-payment webhooks.
--
-- 1. razorpay_connections
--    - mode ('test' | 'live') and auth_type ('oauth' | 'api_key'), both NOT
--      NULL with NO default after backfill: every insert must say which.
--      Existing rows were created by the OAuth flow, which never sent
--      Razorpay a `mode` (Razorpay defaults to live), so they backfill to
--      oauth/live.
--    - one connection per (org, business, provider, MODE): a business may hold
--      one Test and one Live connection at the same time.
--    - mode is immutable once written.
--    - key_id (the merchant's public Razorpay Key ID, not a secret) must carry
--      the prefix of the connection's own mode (rzp_test_ / rzp_live_), so a
--      test key can never be stored as a live connection or vice versa.
--    - encrypted_webhook_secret: API-key merchants configure their own webhook
--      and secret; stored as application-encrypted ciphertext, never granted
--      to customers.
--    - use_for_agents: at most one connection per business is the one AI
--      agents may create links on; its mode is the agents' mode. Default off.
-- 2. payment_requests
--    - mode NOT NULL (backfilled from the connection), tied to the
--      connection's own (id, org, business, mode) by a composite foreign key,
--      so a payment row can never point at a connection of another tenant or
--      another mode.
--    - booking_id nullable, with source ('booking' | 'manual' | 'agent'):
--      a 'booking' row must have a booking, the others must not.
-- 3. payment_webhook_events: claimed_at/attempts and
--    reclaim_payment_webhook_event(), so a delivery whose processing failed
--    (or whose worker died) is processed again on Razorpay's retry instead of
--    being answered "duplicate" forever.
--
-- Additive except: the old (org, business, provider) unique is replaced by
-- (org, business, provider, mode), and payment_requests.booking_id loses NOT
-- NULL. Rollback: docs/rollback-20261207090000-razorpay-mode-isolation.sql

-- ============ 1. razorpay_connections ============
ALTER TABLE public.razorpay_connections
  ADD COLUMN mode TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('test', 'live')),
  ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'oauth' CHECK (auth_type IN ('oauth', 'api_key')),
  ADD COLUMN key_id TEXT,
  ADD COLUMN encrypted_webhook_secret TEXT,
  ADD COLUMN use_for_agents BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.razorpay_connections ALTER COLUMN mode DROP DEFAULT;
ALTER TABLE public.razorpay_connections ALTER COLUMN auth_type DROP DEFAULT;

ALTER TABLE public.razorpay_connections
  ADD CONSTRAINT razorpay_connections_key_matches_mode CHECK (
    CASE auth_type
      WHEN 'api_key' THEN key_id IS NOT NULL AND key_id ~ ('^rzp_' || mode || '_[A-Za-z0-9]+$')
      ELSE key_id IS NULL
    END
  );

-- Replace the per-business unique with a per-business-per-mode unique. Found
-- by its columns rather than by name, and loud if it is not there.
DO $$
DECLARE
  old_name text;
BEGIN
  SELECT c.conname INTO old_name
    FROM pg_constraint c
   WHERE c.conrelid = 'public.razorpay_connections'::regclass
     AND c.contype = 'u'
     AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
            FROM unnest(c.conkey) k JOIN pg_attribute a
              ON a.attrelid = c.conrelid AND a.attnum = k)
         = ARRAY['business_id', 'organization_id', 'provider'];
  IF old_name IS NULL THEN
    RAISE EXCEPTION 'razorpay_connections (organization_id, business_id, provider) unique not found';
  END IF;
  EXECUTE format('ALTER TABLE public.razorpay_connections DROP CONSTRAINT %I', old_name);
END $$;

ALTER TABLE public.razorpay_connections
  ADD CONSTRAINT razorpay_connections_one_per_mode
    UNIQUE (organization_id, business_id, provider, mode),
  ADD CONSTRAINT razorpay_connections_tenant_mode_key
    UNIQUE (id, organization_id, business_id, mode);

CREATE UNIQUE INDEX idx_razorpay_connections_one_agent_connection
  ON public.razorpay_connections (organization_id, business_id)
  WHERE use_for_agents;

CREATE OR REPLACE FUNCTION public.razorpay_connections_mode_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.mode IS DISTINCT FROM OLD.mode THEN
    RAISE EXCEPTION 'razorpay_connections.mode cannot change (connection %)', OLD.id;
  END IF;
  RETURN NEW;
END; $$;

CREATE TRIGGER razorpay_connections_mode_immutable
  BEFORE UPDATE OF mode ON public.razorpay_connections
  FOR EACH ROW EXECUTE FUNCTION public.razorpay_connections_mode_immutable();

-- Customers may read the new non-secret columns; encrypted_webhook_secret
-- stays out of the column grant exactly like encrypted_credentials.
GRANT SELECT (mode, auth_type, key_id, use_for_agents)
  ON public.razorpay_connections TO authenticated;

-- ============ 2. payment_requests ============
ALTER TABLE public.payment_requests ADD COLUMN mode TEXT CHECK (mode IN ('test', 'live'));
UPDATE public.payment_requests p
   SET mode = c.mode
  FROM public.razorpay_connections c
 WHERE c.id = p.razorpay_connection_id;
ALTER TABLE public.payment_requests ALTER COLUMN mode SET NOT NULL;

ALTER TABLE public.payment_requests
  ADD CONSTRAINT payment_requests_connection_tenant_mode_fkey
    FOREIGN KEY (razorpay_connection_id, organization_id, business_id, mode)
    REFERENCES public.razorpay_connections (id, organization_id, business_id, mode);

ALTER TABLE public.payment_requests ALTER COLUMN booking_id DROP NOT NULL;
ALTER TABLE public.payment_requests
  ADD COLUMN source TEXT NOT NULL DEFAULT 'booking' CHECK (source IN ('booking', 'manual', 'agent')),
  ADD COLUMN description TEXT,
  ADD COLUMN customer_name TEXT,
  ADD COLUMN customer_contact TEXT,
  ADD COLUMN created_by UUID,
  ADD CONSTRAINT payment_requests_source_booking CHECK ((source = 'booking') = (booking_id IS NOT NULL));

CREATE INDEX idx_payment_requests_business_mode_created
  ON public.payment_requests (business_id, mode, created_at DESC);

-- ============ 3. payment_webhook_events: retryable claims ============
ALTER TABLE public.payment_webhook_events
  ADD COLUMN claimed_at TIMESTAMPTZ,
  ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.payment_webhook_events ALTER COLUMN claimed_at SET DEFAULT now();

-- Called when inserting a delivery's ledger row hit the (provider, event_id)
-- unique. Takes the event over when its earlier processing recorded an error
-- or its claim is older than the lease; otherwise reports why not.
CREATE OR REPLACE FUNCTION public.reclaim_payment_webhook_event(
  _provider text,
  _event_id text,
  _lease_seconds integer
) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  r record;
BEGIN
  IF _lease_seconds IS NULL OR _lease_seconds < 10 OR _lease_seconds > 900 THEN
    RAISE EXCEPTION 'lease must be between 10 and 900 seconds';
  END IF;

  UPDATE public.payment_webhook_events
     SET claimed_at = clock_timestamp(), attempts = attempts + 1, error = NULL
   WHERE provider = _provider AND event_id = _event_id
     AND processed_at IS NULL
     AND (error IS NOT NULL
          OR COALESCE(claimed_at, created_at) < clock_timestamp() - make_interval(secs => _lease_seconds));
  IF FOUND THEN
    RETURN 'claimed';
  END IF;

  SELECT processed_at INTO r FROM public.payment_webhook_events
   WHERE provider = _provider AND event_id = _event_id;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  IF r.processed_at IS NOT NULL THEN
    RETURN 'processed';
  END IF;
  RETURN 'in_progress';
END; $$;

REVOKE ALL ON FUNCTION public.reclaim_payment_webhook_event(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reclaim_payment_webhook_event(text, text, integer) TO service_role;
