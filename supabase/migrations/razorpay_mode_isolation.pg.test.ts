import { test, describe, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapCluster,
  makeExecSql,
  registerSignalCleanup,
  teardownCluster,
  type Cluster,
  type RunResult,
} from "./pg-test-cluster.ts";

/**
 * REAL-PostgreSQL coverage for 20261207090000: an existing OAuth connection
 * and its payment request backfill to oauth/live; a business may hold one
 * test and one live connection; keys must match their connection's mode; a
 * payment request can point only at a connection of its own tenant and mode;
 * mode is immutable; standalone links need no booking; customers never see
 * the webhook secret; a failed webhook delivery can be reclaimed; the
 * rollback restores the old shape.
 */

const migrationsDir = dirname(fileURLToPath(import.meta.url));
const MIGRATION_FILES = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f))
  .sort();
const NEW_MIGRATION = "20261207090000_razorpay_mode_isolation_and_api_keys.sql";
const ROLLBACK = join(
  migrationsDir,
  "..",
  "..",
  "docs",
  "rollback-20261207090000-razorpay-mode-isolation.sql",
);

const SUPABASE_STANDIN = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now()
);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'authenticated' $$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`;

let cluster: Cluster | null = null;
let execSql: ((sql: string) => RunResult) | null = null;
let skipReason: string | null = null;
let setupFailure: string | null = null;
let unregisterSignalCleanup: (() => void) | null = null;

const OWNER = randomUUID();
const ORG = randomUUID();
const BIZ = randomUUID();
const OTHER_ORG = randomUUID();
const OTHER_BIZ = randomUUID();
const OLD_CONN = randomUUID();
const OLD_BOOKING = randomUUID();
const OLD_REQUEST = randomUUID();

function run(sql: string, role = "service_role"): RunResult {
  return execSql!(`\\pset format unaligned\n\\pset tuples_only on\nSET ROLE ${role};\n${sql}`);
}
function rows(sql: string, role?: string): string[] {
  const r = run(sql, role);
  if (r.status !== 0) throw new Error(`SQL failed: ${r.stderr}\n${sql}`);
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) => l && !l.startsWith("Output format") && !l.startsWith("Tuples only") && l !== "SET",
    );
}
const fails = (sql: string, pattern: RegExp, role?: string) => {
  const r = run(sql, role);
  assert.notEqual(r.status, 0, sql);
  assert.match(r.stderr, pattern);
};
function ready(t: TestContext): boolean {
  if (setupFailure) assert.fail(setupFailure);
  if (skipReason) {
    t.skip(skipReason);
    return false;
  }
  return true;
}

before(() => {
  const result = bootstrapCluster();
  if (!result.ok) {
    skipReason = result.reason;
    return;
  }
  cluster = result.cluster;
  execSql = makeExecSql(cluster);
  unregisterSignalCleanup = registerSignalCleanup(() => cluster);
  const standin = execSql(SUPABASE_STANDIN);
  if (standin.status !== 0) {
    setupFailure = `Supabase auth/role stand-in failed: ${standin.stderr}`;
    return;
  }
  const apply = (file: string) => {
    const applied = execSql!(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}\nCOMMIT;`);
    if (applied.status !== 0) setupFailure = `migration ${file} failed to apply: ${applied.stderr}`;
    return applied.status === 0;
  };
  for (const file of MIGRATION_FILES.filter((f) => f < NEW_MIGRATION)) if (!apply(file)) return;
  // Production-shaped rows from before the migration: an OAuth connection with one payment request.
  const seed = execSql(`
    INSERT INTO public.organizations (id, name, owner_id) VALUES
      ('${ORG}', 'Smile Dental', '${OWNER}'), ('${OTHER_ORG}', 'ABC Dental', '${OWNER}');
    INSERT INTO public.businesses (id, organization_id, name) VALUES
      ('${BIZ}', '${ORG}', 'Smile Dental'), ('${OTHER_BIZ}', '${OTHER_ORG}', 'ABC Dental');
    INSERT INTO public.razorpay_connections (id, organization_id, business_id, connection_status, razorpay_account_id)
      VALUES ('${OLD_CONN}', '${ORG}', '${BIZ}', 'CONNECTED', 'acc_old');
    INSERT INTO public.bookings (id, organization_id, business_id, start_at, end_at, timezone, status, idempotency_key)
      VALUES ('${OLD_BOOKING}', '${ORG}', '${BIZ}', '2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z', 'Asia/Kolkata', 'PENDING_PAYMENT', 'b-old');
    INSERT INTO public.payment_requests (id, organization_id, business_id, booking_id, razorpay_connection_id,
      amount_minor_units, status, idempotency_key)
      VALUES ('${OLD_REQUEST}', '${ORG}', '${BIZ}', '${OLD_BOOKING}', '${OLD_CONN}', 50000, 'PENDING', 'pr-old');
  `);
  if (seed.status !== 0) {
    setupFailure = `seed failed: ${seed.stderr}`;
    return;
  }
  for (const file of MIGRATION_FILES.filter((f) => f >= NEW_MIGRATION)) if (!apply(file)) return;
});

after(() => {
  unregisterSignalCleanup?.();
  if (cluster) teardownCluster(cluster);
});

const conn = (
  id: string,
  mode: string,
  opts: { org?: string; biz?: string; auth?: string; key?: string | null } = {},
) =>
  `INSERT INTO public.razorpay_connections (id, organization_id, business_id, mode, auth_type, key_id, connection_status)
   VALUES ('${id}', '${opts.org ?? ORG}', '${opts.biz ?? BIZ}', '${mode}', '${opts.auth ?? "api_key"}',
           ${opts.key === null ? "NULL" : `'${opts.key ?? `rzp_${mode}_Abc123`}'`}, 'CONNECTED');`;
const request = (connId: string, mode: string, opts: { org?: string; biz?: string } = {}) =>
  `INSERT INTO public.payment_requests (organization_id, business_id, razorpay_connection_id, mode, source,
     amount_minor_units, status, idempotency_key)
   VALUES ('${opts.org ?? ORG}', '${opts.biz ?? BIZ}', '${connId}', '${mode}', 'manual', 10000, 'PENDING', '${randomUUID()}');`;

describe("existing rows", () => {
  test("an existing OAuth connection and its request backfill to oauth/live", (t) => {
    if (!ready(t)) return;
    assert.deepEqual(
      rows(
        `SELECT mode || ',' || auth_type || ',' || use_for_agents FROM public.razorpay_connections WHERE id = '${OLD_CONN}';`,
      ),
      ["live,oauth,false"],
    );
    assert.deepEqual(
      rows(
        `SELECT mode || ',' || source FROM public.payment_requests WHERE id = '${OLD_REQUEST}';`,
      ),
      ["live,booking"],
    );
  });
});

describe("test and live connections", () => {
  test("a business may hold one test connection beside its live one, but not two of a mode", (t) => {
    if (!ready(t)) return;
    rows(conn(randomUUID(), "test"));
    fails(conn(randomUUID(), "test"), /razorpay_connections_one_per_mode/);
    fails(conn(randomUUID(), "live"), /razorpay_connections_one_per_mode/);
  });

  test("mode and auth type have no default", (t) => {
    if (!ready(t)) return;
    fails(
      `INSERT INTO public.razorpay_connections (organization_id, business_id, auth_type) VALUES ('${OTHER_ORG}', '${OTHER_BIZ}', 'oauth');`,
      /null value in column "mode"/,
    );
    fails(
      `INSERT INTO public.razorpay_connections (organization_id, business_id, mode) VALUES ('${OTHER_ORG}', '${OTHER_BIZ}', 'test');`,
      /null value in column "auth_type"/,
    );
  });

  test("an API key must carry its connection's own mode prefix", (t) => {
    if (!ready(t)) return;
    fails(
      conn(randomUUID(), "live", { org: OTHER_ORG, biz: OTHER_BIZ, key: "rzp_test_Abc123" }),
      /key_matches_mode/,
    );
    fails(
      conn(randomUUID(), "test", { org: OTHER_ORG, biz: OTHER_BIZ, key: "rzp_live_Abc123" }),
      /key_matches_mode/,
    );
    fails(
      conn(randomUUID(), "test", { org: OTHER_ORG, biz: OTHER_BIZ, key: null }),
      /key_matches_mode/,
    );
    fails(
      conn(randomUUID(), "test", { org: OTHER_ORG, biz: OTHER_BIZ, auth: "oauth" }),
      /key_matches_mode/,
    );
  });

  test("mode can never change", (t) => {
    if (!ready(t)) return;
    fails(
      `UPDATE public.razorpay_connections SET mode = 'test' WHERE id = '${OLD_CONN}';`,
      /cannot change/,
    );
  });

  test("only one connection per business is used by agents", (t) => {
    if (!ready(t)) return;
    rows(`UPDATE public.razorpay_connections SET use_for_agents = true WHERE id = '${OLD_CONN}';`);
    fails(
      `UPDATE public.razorpay_connections SET use_for_agents = true WHERE organization_id = '${ORG}' AND mode = 'test';`,
      /idx_razorpay_connections_one_agent_connection/,
    );
    rows(`UPDATE public.razorpay_connections SET use_for_agents = false WHERE id = '${OLD_CONN}';`);
  });
});

describe("payment requests", () => {
  test("a request must match its connection's tenant and mode", (t) => {
    if (!ready(t)) return;
    const otherConn = randomUUID();
    rows(conn(otherConn, "test", { org: OTHER_ORG, biz: OTHER_BIZ }));
    rows(request(OLD_CONN, "live"));
    fails(request(OLD_CONN, "test"), /payment_requests_connection_tenant_mode_fkey/);
    fails(request(otherConn, "test"), /payment_requests_connection_tenant_mode_fkey/);
    fails(
      request(OLD_CONN, "live", { org: OTHER_ORG, biz: OTHER_BIZ }),
      /payment_requests_connection_tenant_mode_fkey/,
    );
  });

  test("standalone links have no booking; booking links must have one", (t) => {
    if (!ready(t)) return;
    fails(
      `INSERT INTO public.payment_requests (organization_id, business_id, razorpay_connection_id, mode, amount_minor_units, idempotency_key)
       VALUES ('${ORG}', '${BIZ}', '${OLD_CONN}', 'live', 100, 'x1');`,
      /payment_requests_source_booking/,
    );
    fails(
      `INSERT INTO public.payment_requests (organization_id, business_id, booking_id, razorpay_connection_id, mode, source, amount_minor_units, idempotency_key)
       VALUES ('${ORG}', '${BIZ}', '${OLD_BOOKING}', '${OLD_CONN}', 'live', 'manual', 100, 'x2');`,
      /payment_requests_source_booking/,
    );
  });
});

describe("customer access", () => {
  test("customers can read the new non-secret columns but never the webhook secret", (t) => {
    if (!ready(t)) return;
    rows(
      `SELECT mode, auth_type, key_id, use_for_agents FROM public.razorpay_connections LIMIT 1;`,
      "authenticated",
    );
    fails(
      `SELECT encrypted_webhook_secret FROM public.razorpay_connections;`,
      /permission denied/,
      "authenticated",
    );
    fails(
      `SELECT public.reclaim_payment_webhook_event('p', 'e', 60);`,
      /permission denied/,
      "authenticated",
    );
  });
});

describe("webhook reclaim", () => {
  const insert = (id: string) =>
    `INSERT INTO public.payment_webhook_events (provider, event_id, payload) VALUES ('rzp', '${id}', '{}');`;
  const reclaim = (id: string, lease = 60) =>
    rows(`SELECT public.reclaim_payment_webhook_event('rzp', '${id}', ${lease});`)[0];

  test("an in-flight delivery is not taken over; a failed one is, once", (t) => {
    if (!ready(t)) return;
    rows(insert("evt-1"));
    assert.equal(reclaim("evt-1"), "in_progress");
    rows(`UPDATE public.payment_webhook_events SET error = 'boom' WHERE event_id = 'evt-1';`);
    assert.equal(reclaim("evt-1"), "claimed");
    assert.equal(reclaim("evt-1"), "in_progress");
    assert.deepEqual(
      rows(`SELECT attempts FROM public.payment_webhook_events WHERE event_id = 'evt-1';`),
      ["2"],
    );
  });

  test("a delivery whose claim expired is taken over; a processed one never is", (t) => {
    if (!ready(t)) return;
    rows(insert("evt-2"));
    rows(
      `UPDATE public.payment_webhook_events SET claimed_at = now() - interval '5 minutes' WHERE event_id = 'evt-2';`,
    );
    assert.equal(reclaim("evt-2"), "claimed");
    rows(insert("evt-3"));
    rows(
      `UPDATE public.payment_webhook_events SET processed_at = now(), error = 'no match' WHERE event_id = 'evt-3';`,
    );
    assert.equal(reclaim("evt-3"), "processed");
    assert.equal(reclaim("evt-missing"), "missing");
  });
});

describe("rollback", () => {
  test("refuses while new-only rows exist, then restores the old shape", (t) => {
    if (!ready(t)) return;
    const rollback = readFileSync(ROLLBACK, "utf8");
    const refused = execSql!(rollback);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /rollback refused/);
    rows(`DELETE FROM public.payment_requests WHERE booking_id IS NULL;
          DELETE FROM public.razorpay_connections WHERE auth_type = 'api_key';`);
    // A lone test-mode connection still refuses: the old schema would call it live.
    rows(`INSERT INTO public.razorpay_connections (organization_id, business_id, mode, auth_type)
            VALUES ('${OTHER_ORG}', '${OTHER_BIZ}', 'test', 'oauth')
            ON CONFLICT DO NOTHING;`);
    assert.match(execSql!(rollback).stderr, /rollback refused/);
    rows(`DELETE FROM public.payment_requests WHERE mode = 'test';
          DELETE FROM public.razorpay_connections WHERE mode = 'test';`);
    const applied = execSql!(rollback);
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(
      rows(`SELECT count(*) FROM public.payment_requests WHERE id = '${OLD_REQUEST}';`),
      ["1"],
    );
    fails(
      `INSERT INTO public.razorpay_connections (organization_id, business_id) VALUES ('${ORG}', '${BIZ}');`,
      /razorpay_connections_organization_id_business_id_provider_key/,
    );
  });
});
