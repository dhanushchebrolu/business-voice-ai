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
 * REAL-PostgreSQL coverage for 20261216090000_handoff_transfer_destination.sql: the verified team
 * number and the transfer evidence columns, the widened outcome list, the checks, that a tenant
 * user still cannot write agent_configs (so cannot mark a number verified), that existing rows are
 * untouched and that re-running is harmless.
 */
const migrationsDir = dirname(fileURLToPath(import.meta.url));
const MIGRATION = "20261216090000_handoff_transfer_destination.sql";
const EARLIER = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f) && f < MIGRATION)
  .sort();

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
let unregister: (() => void) | null = null;

const OWNER = randomUUID();
const ORG = randomUUID();
const AGENT = randomUUID();
const LEAD = randomUUID();

const run = (sql: string, role = "service_role") =>
  execSql!(`\\pset format unaligned\n\\pset tuples_only on\nSET ROLE ${role};\n${sql}`);
const out = (r: RunResult) =>
  r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(Output format|Tuples only|SET$|UPDATE \d+|INSERT)/.test(l));
const ok = (sql: string, role?: string) => {
  const r = run(sql, role);
  assert.equal(r.status, 0, `${r.stderr}\n${sql}`);
  return out(r);
};
const refused = (sql: string, pattern: RegExp, role?: string) => {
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
  unregister = registerSignalCleanup(() => cluster);
  const standin = execSql(SUPABASE_STANDIN);
  if (standin.status !== 0) {
    setupFailure = `stand-in failed: ${standin.stderr}`;
    return;
  }
  for (const file of EARLIER) {
    const applied = execSql(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}\nCOMMIT;`);
    if (applied.status !== 0) {
      setupFailure = `migration ${file} failed: ${applied.stderr}`;
      return;
    }
  }
  const seed = execSql(`
    INSERT INTO auth.users (id) VALUES ('${OWNER}');
    INSERT INTO public.organizations (id, name, owner_id) VALUES ('${ORG}', 'Tenant', '${OWNER}');
    INSERT INTO public.businesses (id, organization_id, name) VALUES ('${ORG}', '${ORG}', 'Tenant');
    INSERT INTO public.agent_configs (id, organization_id, business_id, transfer_number)
      VALUES ('${AGENT}', '${ORG}', '${ORG}', '+919811111111');
    INSERT INTO public.leads (id, organization_id, business_id, phone, enquiry_question, handoff_consent, transfer_outcome, handoff_at)
      VALUES ('${LEAD}', '${ORG}', '${ORG}', '+917900690030', 'Home delivery?', 'accepted', 'attempted', now());
  `);
  if (seed.status !== 0) {
    setupFailure = `seed failed: ${seed.stderr}`;
    return;
  }
  const sql = readFileSync(join(migrationsDir, MIGRATION), "utf8");
  for (let i = 0; i < 2; i++) {
    const applied = execSql(`BEGIN;\n${sql}\nCOMMIT;`);
    if (applied.status !== 0) {
      setupFailure = `${MIGRATION} (run ${i + 1}) failed: ${applied.stderr}`;
      return;
    }
  }
});

after(() => {
  unregister?.();
  if (cluster) teardownCluster(cluster);
});

describe("handoff_transfer_destination", () => {
  test("existing rows are untouched; the new columns start empty", (t) => {
    if (!ready(t)) return;
    assert.deepEqual(
      ok(
        `SELECT transfer_number || '|' || coalesce(transfer_verified_number, '-') FROM public.agent_configs WHERE id = '${AGENT}';`,
      ),
      ["+919811111111|-"],
    );
    assert.deepEqual(
      ok(
        `SELECT transfer_outcome || '|' || enquiry_question || '|' || coalesce(transfer_end_reason, '-') || '|' || transfer_attempts FROM public.leads WHERE id = '${LEAD}';`,
      ),
      ["attempted|Home delivery?|-|0"],
      "an existing lead counts no transfer attempts",
    );
  });

  test("the server records a verification and the sweep records Sarvam's result", (t) => {
    if (!ready(t)) return;
    ok(
      `UPDATE public.agent_configs SET transfer_verified_number = '+919811111111', transfer_verified_at = now(), transfer_verification_interaction_id = '20261205/t-1' WHERE id = '${AGENT}';`,
    );
    for (const outcome of [
      "initiated",
      "not_transferred",
      "connected",
      "busy",
      "unanswered",
      "failed",
    ])
      ok(
        `UPDATE public.leads SET transfer_outcome = '${outcome}', transfer_end_reason = 'CALL_TRANSFER', transfer_leg_status = 'transfer_status=x', transfer_checked_at = now() WHERE id = '${LEAD}';`,
      );
  });

  test("checks refuse a malformed verified number, unknown outcomes and oversized evidence", (t) => {
    if (!ready(t)) return;
    refused(
      `UPDATE public.agent_configs SET transfer_verified_number = '9811111111' WHERE id = '${AGENT}';`,
      /agent_configs_transfer_verified_check/,
    );
    refused(
      `UPDATE public.leads SET transfer_outcome = 'transferred_ok' WHERE id = '${LEAD}';`,
      /leads_transfer_outcome_check/,
    );
    refused(
      `UPDATE public.leads SET transfer_end_reason = repeat('x', 101) WHERE id = '${LEAD}';`,
      /leads_transfer_evidence_check/,
    );
    refused(
      `UPDATE public.leads SET transfer_attempts = -1 WHERE id = '${LEAD}';`,
      /leads_transfer_evidence_check/,
    );
    refused(
      `UPDATE public.leads SET transfer_attempts = NULL WHERE id = '${LEAD}';`,
      /null value in column "transfer_attempts"/,
    );
  });

  test("a retry after a failure moves the same lead on, conditionally, counting each attempt", (t) => {
    if (!ready(t)) return;
    ok(
      `UPDATE public.leads SET transfer_outcome = 'failed', transfer_attempts = 1 WHERE id = '${LEAD}';`,
    );
    // markTransferAttempted's conditional update: only from the state it read.
    const mark = (from: string, attempts: number) =>
      ok(
        `UPDATE public.leads SET transfer_outcome = 'attempted', transfer_attempts = ${attempts + 1} WHERE id = '${LEAD}' AND organization_id = '${ORG}' AND transfer_outcome = '${from}' AND transfer_attempts = ${attempts} RETURNING id;`,
      );
    assert.deepEqual(mark("failed", 1), [LEAD]);
    assert.deepEqual(mark("failed", 1), [], "a second, concurrent retry changes nothing");
    assert.deepEqual(
      ok(
        `SELECT transfer_outcome || '|' || transfer_attempts || '|' || enquiry_question FROM public.leads WHERE id = '${LEAD}';`,
      ),
      ["attempted|2|Home delivery?"],
    );
  });

  test("a tenant user cannot mark a number verified (no UPDATE on agent_configs)", (t) => {
    if (!ready(t)) return;
    refused(
      `UPDATE public.agent_configs SET transfer_verified_number = '+919822222222' WHERE id = '${AGENT}';`,
      /permission denied for table agent_configs/,
      "authenticated",
    );
  });

  test("the sweep's pending index exists", (t) => {
    if (!ready(t)) return;
    assert.deepEqual(
      ok(`SELECT count(*) FROM pg_indexes WHERE indexname = 'idx_leads_transfer_pending';`),
      ["1"],
    );
  });
});
