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
 * REAL-PostgreSQL coverage for 20261215090000_sarvam_agent_events_detail_update.sql: service_role
 * may update a call outcome's detail (the lead outbox, completeDueLead) and nothing else on the
 * table; the opt-out trigger on that column still runs; anon and authenticated still have nothing;
 * re-running is harmless; the documented rollback restores production's earlier refusal.
 */
const migrationsDir = dirname(fileURLToPath(import.meta.url));
const MIGRATION = "20261215090000_sarvam_agent_events_detail_update.sql";
const MIGRATION_FILES = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f) && f !== MIGRATION)
  .sort();
const ROLLBACK = join(
  migrationsDir,
  "../../docs/production-rollback-20261215090000-sarvam-agent-events-detail-update.sql",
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
const AGENT = randomUUID();
const INTEGRATION = randomUUID();
const EVENT = randomUUID();
const LEAD = randomUUID();

const run = (sql: string, role = "service_role") =>
  execSql!(`\\pset format unaligned\n\\pset tuples_only on\nSET ROLE ${role};\n${sql}`);
const lines = (r: RunResult) =>
  r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(Output format|Tuples only|SET$|UPDATE \d+)/.test(l));
const ok = (sql: string, role?: string) => {
  const r = run(sql, role);
  assert.equal(r.status, 0, `${r.stderr}\n${sql}`);
  return lines(r);
};
const denied = (sql: string, role?: string) => {
  const r = run(sql, role);
  assert.notEqual(r.status, 0, sql);
  assert.match(r.stderr, /permission denied for table sarvam_agent_events/);
};
// What completeDueLead sends through PostgREST: UPDATE ... SET detail WHERE id.
const markDone = (detail: string) =>
  `UPDATE public.sarvam_agent_events SET detail = '${detail}'::jsonb WHERE id = '${EVENT}';`;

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
  for (const file of MIGRATION_FILES) {
    const applied = execSql(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}\nCOMMIT;`);
    if (applied.status !== 0) {
      setupFailure = `migration ${file} failed to apply: ${applied.stderr}`;
      return;
    }
  }
  // Production's grant before this migration (relacl service_role=ardDxtm): the stand-in's
  // default privileges also gave UPDATE, which production never had.
  const seed = execSql(`
    REVOKE UPDATE ON public.sarvam_agent_events FROM service_role;
    INSERT INTO auth.users (id) VALUES ('${OWNER}');
    INSERT INTO public.organizations (id, name, owner_id) VALUES ('${ORG}', 'Tenant', '${OWNER}');
    INSERT INTO public.businesses (id, organization_id, name) VALUES ('${ORG}', '${ORG}', 'Tenant');
    INSERT INTO public.agent_configs (id, organization_id, business_id) VALUES ('${AGENT}', '${ORG}', '${ORG}');
    INSERT INTO public.sarvam_agent_integrations (id, organization_id, agent_config_id, token_hash, token_prefix)
      VALUES ('${INTEGRATION}', '${ORG}', '${AGENT}', repeat('a', 64), 'cai_test');
    INSERT INTO public.sarvam_agent_events (id, integration_id, organization_id, kind, status, interaction_id, detail)
      VALUES ('${EVENT}', '${INTEGRATION}', '${ORG}', 'call_outcome', 'ok', '20261204/x',
              '{"outcome":"callback_requested","lead":{"phone":"+917900690030"}}');
  `);
  if (seed.status !== 0) setupFailure = `seed failed: ${seed.stderr}`;
});

after(() => {
  unregisterSignalCleanup?.();
  if (cluster) teardownCluster(cluster);
});

describe("sarvam_agent_events_detail_update", () => {
  test("before the migration, marking the outcome done is refused (the production failure)", (t) => {
    if (!ready(t)) return;
    denied(markDone(`{"lead_id":"${LEAD}"}`));
  });

  test("after the migration (applied twice), service_role marks the outcome done", (t) => {
    if (!ready(t)) return;
    const sql = readFileSync(join(migrationsDir, MIGRATION), "utf8");
    for (let i = 0; i < 2; i++) {
      const r = execSql!(`BEGIN;\n${sql}\nCOMMIT;`);
      assert.equal(r.status, 0, r.stderr);
    }
    ok(
      markDone(
        `{"outcome":"callback_requested","lead":{"phone":"+917900690030"},"lead_id":"${LEAD}"}`,
      ),
    );
    assert.deepEqual(
      ok(`SELECT detail->>'lead_id' FROM public.sarvam_agent_events WHERE id = '${EVENT}';`),
      [LEAD],
    );
    ok(markDone(`{"outcome":"callback_requested","lead_skipped":"own_number"}`));
  });

  test("the opt-out trigger on detail still runs for service_role", (t) => {
    if (!ready(t)) return;
    ok(markDone(`{"outcome":"not_interested","opted_out":true}`));
  });

  test("no other column, and no other role, may be updated", (t) => {
    if (!ready(t)) return;
    for (const set of [
      "kind = 'context'",
      "status = 'error'",
      `organization_id = '${ORG}'`,
      "interaction_id = 'y'",
    ])
      denied(`UPDATE public.sarvam_agent_events SET ${set} WHERE id = '${EVENT}';`);
    denied(markDone("{}"), "authenticated");
    denied(markDone("{}"), "anon");
  });

  test("the rollback restores the refusal and keeps every row", (t) => {
    if (!ready(t)) return;
    const before = ok(`SELECT count(*) FROM public.sarvam_agent_events;`);
    const r = execSql!(readFileSync(ROLLBACK, "utf8"));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ok(`SELECT count(*) FROM public.sarvam_agent_events;`), before);
    denied(markDone(`{"lead_id":"${LEAD}"}`));
  });
});
