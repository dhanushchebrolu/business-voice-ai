import { test, describe, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
 * REAL-PostgreSQL rehearsal of the production gates for 20261216090000 (handoff_transfer_destination),
 * built by scripts/build-gate-outbound-package.mjs for this cluster. Regression: the rollback gate refused
 * whenever a lead held 'initiated' or 'not_transferred', because its data check saw the rollback file's own
 * mapping of those outcomes to 'attempted'. The gate now accepts exactly that mapping and still refuses any
 * other change to the data, the schema or the history; every refusal leaves the database untouched.
 */
const migrationsDir = dirname(fileURLToPath(import.meta.url));
const root = join(migrationsDir, "..", "..");
const VERSION = "20261216090000";
const PREVIOUS = "20261215090000";
const EARLIER = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f) && f < `${VERSION}_`)
  .sort();

const STANDIN = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, name text, statements text[]);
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
let gates = "";

const OWNER = randomUUID();
const ORG = randomUUID();
const AGENT = randomUUID();
/** One lead per outcome the rollback must handle; 'connected' is the platform's "transferred". */
const OUTCOMES = ["initiated", "not_transferred", "attempted", "connected", "failed"] as const;
const LEADS = Object.fromEntries(OUTCOMES.map((o) => [o, randomUUID()])) as Record<
  (typeof OUTCOMES)[number],
  string
>;
const PLAIN_LEAD = randomUUID(); // an enquiry with no handoff at all

function ready(t: TestContext): boolean {
  if (setupFailure) assert.fail(setupFailure);
  if (skipReason) {
    t.skip(skipReason);
    return false;
  }
  return true;
}
const exec = (sql: string) => execSql!(sql);
const must = (sql: string) => {
  const r = exec(sql);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const value = (query: string) =>
  must(`\\pset format unaligned\n\\pset tuples_only on\n${query}`)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(Output format|Tuples only)/.test(l))
    .join("\n");
const latest = () => value("SELECT max(version) FROM supabase_migrations.schema_migrations;");

type Kind = "execute" | "rollback" | "verify";
const script = (kind: Kind) =>
  readFileSync(join(gates, `gate-outbound-${kind}-${VERSION}.sql`), "utf8");
const APPROVAL = "SELECT set_config('gate_outbound.operator_approval', '', true);";
const PHRASE = {
  execute: `APPLY ${VERSION} BEFORE THE NEW WORKER SERVES TRAFFIC`,
  rollback: `ROLL BACK ${VERSION}`,
};
const approved = (kind: "execute" | "rollback", text = PHRASE[kind]) => {
  const sql = script(kind);
  assert.equal(sql.split(APPROVAL).length, 2, "one approval line");
  return sql.replace(APPROVAL, APPROVAL.replace("''", `'${text}'`));
};
const HISTORY_DELETE = `DELETE FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}';`;
/** The approved rollback with extra statements just before it removes the history row. */
const tampered = (extra: string) => {
  const sql = approved("rollback");
  assert.equal(sql.split(HISTORY_DELETE).length, 2);
  return sql.replace(HISTORY_DELETE, `${extra}\n${HISTORY_DELETE}`);
};
const asOne = (sql: string) => exec(`BEGIN;\n${sql}\nCOMMIT;`);

/** Everything a refused or failed run must leave exactly as it was: history, schema and every row. */
const state = () =>
  value(`SELECT concat_ws(' | ',
    (SELECT max(version) || '/' || count(*) FROM supabase_migrations.schema_migrations),
    (SELECT string_agg(table_name || '.' || column_name, ',' ORDER BY table_name, column_name) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('leads', 'agent_configs')),
    (SELECT string_agg(conname || pg_get_constraintdef(oid), ',' ORDER BY conname) FROM pg_constraint
      WHERE conrelid IN ('public.leads'::regclass, 'public.agent_configs'::regclass)),
    (SELECT string_agg(indexrelid::regclass::text, ',' ORDER BY indexrelid::regclass::text) FROM pg_index
      WHERE indrelid IN ('public.leads'::regclass, 'public.agent_configs'::regclass)),
    (SELECT md5(string_agg(to_jsonb(l)::text, '|' ORDER BY l.id)) FROM public.leads l),
    (SELECT md5(string_agg(to_jsonb(a)::text, '|' ORDER BY a.id)) FROM public.agent_configs a));`);
function refused(sql: string, reason: RegExp, oneTransaction = true) {
  const before = state();
  const r = oneTransaction ? asOne(sql) : exec(sql);
  assert.notEqual(r.status, 0, "expected a refusal");
  assert.match(r.stderr, reason);
  assert.equal(state(), before, "nothing changed");
}

/**
 * Leads without the columns the migration adds (what must survive a rollback), outcome by id.
 * updated_at is compared separately: trg_leads_updated stamps the rows the rollback remaps.
 */
const leadsKept = () =>
  value(`SELECT string_agg(id || '=' || coalesce(transfer_outcome, '-') || ':' || md5((to_jsonb(l)
      - 'transfer_outcome' - 'transfer_end_reason' - 'transfer_leg_status' - 'transfer_checked_at' - 'transfer_attempts'
      - 'updated_at')::text),
    ',' ORDER BY id) FROM public.leads l;`);
const updatedAt = () =>
  Object.fromEntries(
    value("SELECT id || '=' || updated_at FROM public.leads ORDER BY id;")
      .split("\n")
      .map((l) => l.split("=")),
  ) as Record<string, string>;
const agentsKept = () =>
  value(`SELECT md5(string_agg((to_jsonb(a) - 'transfer_verified_number' - 'transfer_verified_at'
    - 'transfer_verification_interaction_id')::text, '|' ORDER BY id)) FROM public.agent_configs a;`);

function apply() {
  const r = asOne(approved("execute"));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"applied" : "20261216090000"/);
  assert.match(r.stdout, /"existing_data_unchanged" : true/);
  assert.equal(latest(), VERSION);
  const v = exec(script("verify"));
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /"all_pass" : true/);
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
  const standin = execSql(STANDIN);
  if (standin.status !== 0) {
    setupFailure = `stand-in failed: ${standin.stderr}`;
    return;
  }
  for (const file of EARLIER) {
    const v = file.slice(0, 14);
    const applied = execSql(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}
INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ('${v}', '${file.slice(15, -4)}', ARRAY['-']);
COMMIT;`);
    if (applied.status !== 0) {
      setupFailure = `migration ${file} failed: ${applied.stderr}`;
      return;
    }
  }
  const system = value("SELECT system_identifier::text FROM pg_control_system();");
  gates = mkdtempSync(join(tmpdir(), "handoff-gates-"));
  const built = spawnSync(
    process.execPath,
    [
      join(root, "scripts", "build-gate-outbound-package.mjs"),
      VERSION,
      "--system-id",
      system,
      "--database",
      "postgres",
      "--out",
      gates,
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0) {
    setupFailure = `gate build: ${built.stderr}`;
    return;
  }
  // Before the migration only the old outcomes exist; the new ones are written after it, below.
  const seed = execSql(`
    INSERT INTO auth.users (id) VALUES ('${OWNER}');
    INSERT INTO public.organizations (id, name, owner_id) VALUES ('${ORG}', 'Tenant', '${OWNER}');
    INSERT INTO public.businesses (id, organization_id, name) VALUES ('${ORG}', '${ORG}', 'Tenant');
    INSERT INTO public.agent_configs (id, organization_id, business_id, transfer_number, capabilities)
      VALUES ('${AGENT}', '${ORG}', '${ORG}', '+919811111111', '{"transfer_to_human": true}');
    INSERT INTO public.leads (id, organization_id, business_id, phone, enquiry_question, handoff_consent, transfer_outcome, handoff_at)
    VALUES ${OUTCOMES.map(
      (o) => `('${LEADS[o]}', '${ORG}', '${ORG}', '+917900690030', 'Question for ${o}?', 'accepted',
        '${o === "initiated" || o === "not_transferred" ? "attempted" : o}', now())`,
    ).join(",\n")},
      ('${PLAIN_LEAD}', '${ORG}', '${ORG}', '+917900690031', 'Opening hours?', 'declined', 'not_attempted', now());
  `);
  if (seed.status !== 0) setupFailure = `seed failed: ${seed.stderr}`;
});
after(() => {
  unregister?.();
  if (cluster) teardownCluster(cluster);
});

describe("20261216090000 gates: apply, roll back with every transfer outcome, apply again", () => {
  let keptBefore = "";
  let agentsBefore = "";
  let stampsBefore: Record<string, string> = {};

  test("the execute gate applies and the verify gate passes", (t) => {
    if (!ready(t)) return;
    assert.equal(latest(), PREVIOUS);
    apply();
  });

  test("leads then hold every outcome, transfer results and a verified team number", (t) => {
    if (!ready(t)) return;
    must(`
      UPDATE public.leads SET transfer_outcome = 'initiated', transfer_end_reason = 'CALL_TRANSFER', transfer_checked_at = now(), transfer_attempts = 1 WHERE id = '${LEADS.initiated}';
      UPDATE public.leads SET transfer_outcome = 'not_transferred', transfer_end_reason = 'USER_HANGUP', transfer_checked_at = now(), transfer_attempts = 1 WHERE id = '${LEADS.not_transferred}';
      UPDATE public.leads SET transfer_attempts = 2 WHERE id = '${LEADS.attempted}';
      UPDATE public.leads SET transfer_leg_status = 'answered', transfer_checked_at = now(), transfer_attempts = 1 WHERE id = '${LEADS.connected}';
      UPDATE public.leads SET transfer_checked_at = now(), transfer_attempts = 3 WHERE id = '${LEADS.failed}';
      UPDATE public.agent_configs SET transfer_verified_number = '+919811111111', transfer_verified_at = now(), transfer_verification_interaction_id = 'int-1' WHERE id = '${AGENT}';`);
    // 'transferred' is not an outcome: the platform records a completed transfer as 'connected'.
    const r = exec(
      `UPDATE public.leads SET transfer_outcome = 'transferred' WHERE id = '${LEADS.connected}';`,
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /leads_transfer_outcome_check/);
    keptBefore = leadsKept();
    agentsBefore = agentsKept();
    stampsBefore = updatedAt();
  });

  test("the rollback file's export query returns exactly what the rollback drops", (t) => {
    if (!ready(t)) return;
    const header = readFileSync(
      join(root, "docs/production-rollback-20261216090000-handoff-transfer-destination.sql"),
      "utf8",
    );
    const query = header
      .split("\n")
      .filter((l) => l.startsWith("--  "))
      .map((l) => l.slice(3))
      .join("\n");
    assert.match(query, /^\s*COPY \(SELECT id, organization_id, transfer_outcome/);
    const csv = must(query).trim().split("\n");
    assert.equal(
      csv[0],
      "id,organization_id,transfer_outcome,transfer_end_reason,transfer_leg_status,transfer_checked_at,transfer_attempts",
    );
    assert.equal(csv.length - 1, 5, "every lead with a transfer result or attempt");
  });

  test("refused: no approval, the apply phrase, not one transaction", (t) => {
    if (!ready(t)) return;
    refused(script("rollback"), /NOT_APPROVED/);
    refused(approved("rollback", PHRASE.execute), /NOT_APPROVED/);
    refused(approved("rollback"), /NOT_ONE_TRANSACTION/, false);
  });

  test("refused: incorrect migration history", (t) => {
    if (!ready(t)) return;
    must(
      `INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ('20261217000000', 'later', ARRAY['-']);`,
    );
    refused(approved("rollback"), /ROLLBACK_UNEXPECTED_HISTORY: latest is 20261217000000/);
    must(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261217000000';`);
    must(
      `UPDATE supabase_migrations.schema_migrations SET statements = ARRAY['-- edited'] || statements[2:] WHERE version = '${VERSION}';`,
    );
    refused(approved("rollback"), /ROLLBACK_UNEXPECTED_HISTORY: recorded migration text differs/);
    must(
      `UPDATE supabase_migrations.schema_migrations SET statements = ARRAY[$m$${readFileSync(join(migrationsDir, `${VERSION}_handoff_transfer_destination.sql`), "utf8")}$m$] WHERE version = '${VERSION}';`,
    );
  });

  test("refused: the migration's objects are not as it left them", (t) => {
    if (!ready(t)) return;
    must("DROP INDEX public.idx_leads_transfer_pending;");
    refused(approved("rollback"), /ROLLBACK_UNEXPECTED_SCHEMA/);
    must(
      "CREATE INDEX idx_leads_transfer_pending ON public.leads (handoff_at) WHERE transfer_outcome = 'attempted';",
    );
  });

  test("refused, whole transaction undone: any data change besides the one mapping", (t) => {
    if (!ready(t)) return;
    const changed = /ROLLBACK_CHECK: existing data changed/;
    refused(
      tampered(`UPDATE public.leads SET enquiry_question = 'edited' WHERE id = '${PLAIN_LEAD}';`),
      changed,
    );
    refused(tampered(`DELETE FROM public.leads WHERE id = '${PLAIN_LEAD}';`), changed);
    refused(
      tampered(
        `UPDATE public.leads SET transfer_outcome = 'attempted' WHERE id = '${LEADS.failed}';`,
      ),
      changed,
    );
    refused(
      tampered(
        `UPDATE public.leads SET transfer_outcome = 'not_attempted' WHERE id = '${LEADS.attempted}';`,
      ),
      changed,
    );
    refused(
      tampered(
        `UPDATE public.agent_configs SET transfer_number = '+919822222222' WHERE id = '${AGENT}';`,
      ),
      changed,
    );
    refused(
      tampered(`UPDATE public.agent_configs SET capabilities = '{}' WHERE id = '${AGENT}';`),
      changed,
    );
  });

  test("refused, whole transaction undone: any schema change besides the migration's objects", (t) => {
    if (!ready(t)) return;
    const changed = /ROLLBACK_CHECK: existing data changed/;
    refused(tampered("CREATE INDEX unexpected_leads_idx ON public.leads (created_at);"), changed);
    refused(
      tampered("ALTER TABLE public.leads DROP CONSTRAINT leads_enquiry_lengths_check;"),
      changed,
    );
    refused(tampered("REVOKE UPDATE ON public.leads FROM service_role;"), changed);
    refused(
      tampered(
        "ALTER TABLE public.agent_configs ALTER COLUMN transfer_number SET DEFAULT '+919800000000';",
      ),
      changed,
    );
  });

  test("refused, whole transaction undone: the widened outcome check left in place", (t) => {
    if (!ready(t)) return;
    const sql = approved("rollback");
    const oldList = "('connected', 'unanswered', 'busy', 'failed', 'not_attempted', 'attempted'));";
    assert.equal(sql.split(oldList).length, 2);
    refused(
      sql.replace(
        oldList,
        "('connected', 'unanswered', 'busy', 'failed', 'not_attempted', 'attempted', 'initiated', 'not_transferred'));",
      ),
      /ROLLBACK_CHECK: the previous outcome check is not restored/,
    );
  });

  test("REGRESSION: rolls back with initiated, not_transferred, attempted, connected and failed leads", (t) => {
    if (!ready(t)) return;
    const r = asOne(approved("rollback"));
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /ROLLBACK_DROPS: \{"leads_remapped" : 2, "leads_with_transfer_results" : 5, "verified_numbers" : 1\}/,
    );
    assert.match(r.stdout, /"objects_absent" : true/);
    assert.match(r.stdout, /"previous_schema_restored" : true/);
    assert.match(r.stdout, /"existing_data_unchanged" : true/);
    assert.equal(latest(), PREVIOUS);
    // Every lead and enquiry kept; only the two new outcomes became 'attempted'.
    const expected = keptBefore
      .replace(`${LEADS.initiated}=initiated:`, `${LEADS.initiated}=attempted:`)
      .replace(`${LEADS.not_transferred}=not_transferred:`, `${LEADS.not_transferred}=attempted:`);
    assert.equal(leadsKept(), expected);
    const stamps = updatedAt();
    for (const [id, at] of Object.entries(stampsBefore)) {
      const remapped = id === LEADS.initiated || id === LEADS.not_transferred;
      if (remapped)
        assert.notEqual(stamps[id], at, "the remapped lead is stamped by trg_leads_updated");
      else assert.equal(stamps[id], at, "every other lead keeps its updated_at");
    }
    assert.equal(value("SELECT count(*) FROM public.leads;"), "6");
    assert.equal(
      value(`SELECT transfer_outcome FROM public.leads WHERE id = '${LEADS.connected}';`),
      "connected",
    );
    assert.equal(
      value(`SELECT transfer_outcome FROM public.leads WHERE id = '${LEADS.failed}';`),
      "failed",
    );
    assert.equal(
      agentsKept(),
      agentsBefore,
      "agents unchanged apart from the dropped verification columns",
    );
    assert.equal(
      value(`SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
        AND column_name IN ('transfer_verified_number', 'transfer_attempts', 'transfer_checked_at');`),
      "0",
    );
  });

  test("a second rollback is refused: the history no longer ends at the migration", (t) => {
    if (!ready(t)) return;
    refused(approved("rollback"), /ROLLBACK_UNEXPECTED_HISTORY: latest is 20261215090000/);
  });

  test("the migration applies again after the rollback, leads intact", (t) => {
    if (!ready(t)) return;
    const kept = leadsKept();
    apply();
    assert.equal(leadsKept(), kept);
    assert.equal(
      value(
        "SELECT count(*) FROM public.leads WHERE transfer_attempts <> 0 OR transfer_checked_at IS NOT NULL;",
      ),
      "0",
    );
  });
});
