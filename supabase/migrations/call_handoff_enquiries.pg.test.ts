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
 * REAL-PostgreSQL coverage for 20261214090000_call_handoff_enquiries.sql: the enquiry columns on
 * leads, their checks, re-running the migration, tenant isolation under the existing leads
 * policy, the do-not-contact guard still holding, and the documented rollback.
 */
const migrationsDir = dirname(fileURLToPath(import.meta.url));
const MIGRATION = "20261214090000_call_handoff_enquiries.sql";
const MIGRATION_FILES = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f))
  .sort();
const ROLLBACK = join(
  migrationsDir,
  "../../docs/production-rollback-20261214090000-call-handoff-enquiries.sql",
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

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const AGENT_A = randomUUID();
const LEAD_A = randomUUID();
const LEAD_B = randomUUID();

const run = (sql: string, role = "service_role", user?: string) =>
  execSql!(
    `\\pset format unaligned\n\\pset tuples_only on\nSET ROLE ${role};\n${user ? `SET request.jwt.claim.sub = '${user}';\n` : ""}${sql}`,
  );
const lines = (r: RunResult) =>
  r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(Output format|Tuples only|SET$)/.test(l));
const ok = (sql: string) => {
  const r = run(sql);
  assert.equal(r.status, 0, `${r.stderr}\n${sql}`);
  return lines(r);
};
const fails = (sql: string, pattern: RegExp) => {
  const r = run(sql);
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
  // The new migration is applied twice: it must be re-runnable.
  for (const file of [...MIGRATION_FILES, MIGRATION]) {
    const applied = execSql(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}\nCOMMIT;`);
    if (applied.status !== 0) {
      setupFailure = `migration ${file} failed to apply: ${applied.stderr}`;
      return;
    }
  }
  const seed = execSql(`
    INSERT INTO auth.users (id) VALUES ('${OWNER_A}'), ('${OWNER_B}');
    INSERT INTO public.organizations (id, name, owner_id) VALUES
      ('${ORG_A}', 'Tenant A', '${OWNER_A}'), ('${ORG_B}', 'Tenant B', '${OWNER_B}');
    INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
      ('${ORG_A}', '${OWNER_A}', 'owner'), ('${ORG_B}', '${OWNER_B}', 'owner')
      ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses (id, organization_id, name) VALUES
      ('${ORG_A}', '${ORG_A}', 'Tenant A'), ('${ORG_B}', '${ORG_B}', 'Tenant B');
    INSERT INTO public.agent_configs (id, organization_id, business_id) VALUES
      ('${AGENT_A}', '${ORG_A}', '${ORG_A}');
  `);
  if (seed.status !== 0) setupFailure = `seed failed: ${seed.stderr}`;
});

after(() => {
  unregisterSignalCleanup?.();
  if (cluster) teardownCluster(cluster);
});

const lead = (id: string, org: string, extra = "") =>
  `INSERT INTO public.leads (id, organization_id, business_id, phone, source, enquiry_question,
     unanswered_reason, handoff_consent, transfer_outcome, handoff_at, interaction_id${extra ? ", agent_config_id" : ""})
   VALUES ('${id}', '${org}', '${org}', '+917900690030', 'phone', 'Do you deliver?',
     'not in the business information', 'accepted', 'attempted', now(), '20261204/x'${extra});`;

describe("call_handoff_enquiries", () => {
  test("an enquiry is stored with its consent and transfer outcome", (t) => {
    if (!ready(t)) return;
    ok(lead(LEAD_A, ORG_A, `, '${AGENT_A}'`));
    ok(lead(LEAD_B, ORG_B));
    assert.deepEqual(
      ok(
        `SELECT handoff_consent || ':' || transfer_outcome FROM public.leads WHERE id = '${LEAD_A}';`,
      ),
      ["accepted:attempted"],
    );
    ok(`UPDATE public.leads SET transfer_outcome = 'failed' WHERE id = '${LEAD_A}';`);
  });

  test("only the documented consent and outcome values, and bounded text", (t) => {
    if (!ready(t)) return;
    fails(
      `UPDATE public.leads SET handoff_consent = 'maybe' WHERE id = '${LEAD_A}';`,
      /leads_handoff_consent_check/,
    );
    fails(
      `UPDATE public.leads SET transfer_outcome = 'probably_connected' WHERE id = '${LEAD_A}';`,
      /leads_transfer_outcome_check/,
    );
    fails(
      `UPDATE public.leads SET enquiry_question = repeat('x', 2001) WHERE id = '${LEAD_A}';`,
      /leads_enquiry_lengths_check/,
    );
    // Existing leads without a handoff stay valid.
    ok(
      `INSERT INTO public.leads (organization_id, name, source) VALUES ('${ORG_A}', 'Walk-in', 'phone');`,
    );
  });

  test("each tenant's members see only their own enquiries", (t) => {
    if (!ready(t)) return;
    const seen = lines(
      run(`SELECT id FROM public.leads WHERE handoff_at IS NOT NULL;`, "authenticated", OWNER_A),
    );
    assert.deepEqual(seen, [LEAD_A]);
    const w = run(
      `UPDATE public.leads SET enquiry_question = 'x' WHERE id = '${LEAD_B}' RETURNING id;`,
      "authenticated",
      OWNER_A,
    );
    assert.deepEqual(
      lines(w).filter((l) => /^[0-9a-f-]{36}$/.test(l)),
      [],
    );
  });

  test("the do-not-contact guard still allows recording an enquiry, never un-opting", (t) => {
    if (!ready(t)) return;
    ok(`UPDATE public.leads SET status = 'do_not_contact' WHERE id = '${LEAD_B}';`);
    ok(`UPDATE public.leads SET enquiry_question = 'Second question' WHERE id = '${LEAD_B}';`);
    fails(`UPDATE public.leads SET status = 'new' WHERE id = '${LEAD_B}';`, /do-not-contact/);
  });

  test("the rollback removes exactly the enquiry columns and keeps the leads", (t) => {
    if (!ready(t)) return;
    const before = ok(`SELECT count(*) FROM public.leads;`);
    const r = execSql!(readFileSync(ROLLBACK, "utf8"));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ok(`SELECT count(*) FROM public.leads;`), before);
    assert.deepEqual(
      ok(`SELECT count(*) FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'leads'
             AND column_name IN ('interaction_id','agent_config_id','enquiry_question','unanswered_reason',
                                 'handoff_consent','transfer_outcome','handoff_at');`),
      ["0"],
    );
  });
});
