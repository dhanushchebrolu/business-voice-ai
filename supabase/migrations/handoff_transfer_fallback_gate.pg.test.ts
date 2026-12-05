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
 * REAL-PostgreSQL rehearsal of the production gates for 20261217090000 (handoff_transfer_fallback),
 * on top of 20261216090000, as built by scripts/build-gate-outbound-package.mjs for this cluster.
 * The Handoff release rollback sequence: 20261216090000's rollback is refused while 20261217090000
 * is applied (nothing changes); 20261217090000 rolls back first (its 'rejected' leads become
 * 'failed', notifications stay), then 20261216090000 rolls back; then both apply again.
 */
const migrationsDir = dirname(fileURLToPath(import.meta.url));
const root = join(migrationsDir, "..", "..");
const V16 = "20261216090000";
const V17 = "20261217090000";
const PREVIOUS = "20261215090000";
const EARLIER = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f) && f < `${V16}_`)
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
const OTHER = randomUUID();
const LEAD = { rejected: randomUUID(), initiated: randomUUID(), failed: randomUUID() };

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
const asOne = (sql: string) => exec(`BEGIN;\n${sql}\nCOMMIT;`);

type Kind = "execute" | "rollback" | "verify";
const script = (kind: Kind, v: string) =>
  readFileSync(join(gates, `gate-outbound-${kind}-${v}.sql`), "utf8");
const APPROVAL = "SELECT set_config('gate_outbound.operator_approval', '', true);";
const approved = (kind: "execute" | "rollback", v: string) => {
  const phrase =
    kind === "execute" ? `APPLY ${v} BEFORE THE NEW WORKER SERVES TRAFFIC` : `ROLL BACK ${v}`;
  const sql = script(kind, v);
  assert.equal(sql.split(APPROVAL).length, 2, "one approval line");
  return sql.replace(APPROVAL, APPROVAL.replace("''", `'${phrase}'`));
};
function apply(v: string) {
  const r = asOne(approved("execute", v));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`"applied" : "${v}"`));
  assert.match(r.stdout, /"existing_data_unchanged" : true/);
  const verify = exec(script("verify", v));
  assert.equal(verify.status, 0, verify.stderr);
  assert.match(verify.stdout, /"all_pass" : true/);
}

/** History, schema and rows of the two tables: what a refused run must leave exactly as it was. */
const state = () =>
  value(`SELECT concat_ws(' | ',
    (SELECT max(version) || '/' || count(*) FROM supabase_migrations.schema_migrations),
    (SELECT string_agg(table_name || '.' || column_name, ',' ORDER BY table_name, column_name) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('leads', 'notifications')),
    (SELECT string_agg(conname || pg_get_constraintdef(oid), ',' ORDER BY conname) FROM pg_constraint
      WHERE conrelid IN ('public.leads'::regclass, 'public.notifications'::regclass)),
    (SELECT md5(string_agg(to_jsonb(l)::text, '|' ORDER BY l.id)) FROM public.leads l),
    (SELECT md5(string_agg(to_jsonb(n)::text, '|' ORDER BY n.id)) FROM public.notifications n));`);
function refused(sql: string, reason: RegExp) {
  const before = state();
  const r = asOne(sql);
  assert.notEqual(r.status, 0, "expected a refusal");
  assert.match(r.stderr, reason);
  assert.equal(state(), before, "nothing changed");
}
const outcome = (id: string) =>
  value(`SELECT transfer_outcome FROM public.leads WHERE id = '${id}';`);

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
  gates = mkdtempSync(join(tmpdir(), "handoff-fallback-gates-"));
  for (const v of [V16, V17]) {
    const built = spawnSync(
      process.execPath,
      [
        join(root, "scripts", "build-gate-outbound-package.mjs"),
        v,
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
      setupFailure = `gate build ${v}: ${built.stderr}`;
      return;
    }
  }
  const seed = execSql(`
    INSERT INTO auth.users (id) VALUES ('${OWNER}');
    INSERT INTO public.organizations (id, name, owner_id) VALUES ('${ORG}', 'Tenant', '${OWNER}'), ('${OTHER}', 'Other', '${OWNER}');
    INSERT INTO public.businesses (id, organization_id, name) VALUES ('${ORG}', '${ORG}', 'Tenant');
    INSERT INTO public.leads (id, organization_id, business_id, phone, enquiry_question, handoff_consent, transfer_outcome, handoff_at)
    VALUES ${Object.values(LEAD)
      .map(
        (id) =>
          `('${id}', '${ORG}', '${ORG}', '+917900690030', 'Question?', 'accepted', 'attempted', now())`,
      )
      .join(",\n")};
    INSERT INTO public.notifications (organization_id, kind, title) VALUES ('${ORG}', 'voice_agent_live', 'Live');
  `);
  if (seed.status !== 0) setupFailure = `seed failed: ${seed.stderr}`;
});
after(() => {
  unregister?.();
  if (cluster) teardownCluster(cluster);
});

describe("Handoff release rollback sequence with 20261217090000", () => {
  test("20261216090000 then 20261217090000 apply through their gates; both verify", (t) => {
    if (!ready(t)) return;
    assert.equal(latest(), PREVIOUS);
    apply(V16);
    apply(V17);
    assert.equal(latest(), V17);
    must(`
      UPDATE public.leads SET transfer_outcome = 'rejected', transfer_end_reason = 'CALL_TRANSFER', transfer_checked_at = now(), transfer_attempts = 1 WHERE id = '${LEAD.rejected}';
      UPDATE public.leads SET transfer_outcome = 'initiated', transfer_end_reason = 'CALL_TRANSFER', transfer_checked_at = now(), transfer_attempts = 1 WHERE id = '${LEAD.initiated}';
      UPDATE public.leads SET transfer_outcome = 'failed', transfer_attempts = 1 WHERE id = '${LEAD.failed}';
      INSERT INTO public.notifications (organization_id, kind, title, dedupe_key) VALUES
        ('${ORG}', 'handoff_enquiry', 'Caller enquiry for your team', 'handoff:${LEAD.rejected}'),
        ('${OTHER}', 'handoff_enquiry', 'Caller enquiry for your team', 'handoff:${LEAD.rejected}');`);
  });

  test("refused: 20261216090000's rollback while 20261217090000 is applied; nothing changes", (t) => {
    if (!ready(t)) return;
    refused(approved("rollback", V16), /ROLLBACK_UNEXPECTED_HISTORY: latest is 20261217090000/);
  });

  test("refused: 20261217090000's rollback without approval, or with a data change besides its mapping", (t) => {
    if (!ready(t)) return;
    refused(script("rollback", V17), /NOT_APPROVED/);
    const del = `DELETE FROM supabase_migrations.schema_migrations WHERE version = '${V17}';`;
    const sql = approved("rollback", V17);
    assert.equal(sql.split(del).length, 2);
    for (const extra of [
      `DELETE FROM public.notifications WHERE kind = 'voice_agent_live';`,
      `UPDATE public.notifications SET title = 'edited' WHERE kind = 'handoff_enquiry';`,
      `UPDATE public.leads SET transfer_outcome = 'attempted' WHERE id = '${LEAD.failed}';`,
    ])
      refused(sql.replace(del, `${extra}\n${del}`), /ROLLBACK_CHECK: existing data changed/);
  });

  test("20261217090000 rolls back first: rejected becomes failed, notifications stay", (t) => {
    if (!ready(t)) return;
    const r = asOne(approved("rollback", V17));
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /ROLLBACK_DROPS: \{"leads_remapped" : 1, "notifications_with_key" : 2\}/,
    );
    assert.match(r.stdout, /"previous_schema_restored" : true/);
    assert.match(r.stdout, /"existing_data_unchanged" : true/);
    assert.equal(latest(), V16);
    assert.equal(outcome(LEAD.rejected), "failed");
    assert.equal(outcome(LEAD.initiated), "initiated");
    assert.equal(value("SELECT count(*) FROM public.notifications;"), "3");
    assert.equal(
      value(
        `SELECT count(*) FROM information_schema.columns WHERE table_name = 'notifications' AND column_name = 'dedupe_key';`,
      ),
      "0",
    );
  });

  test("then 20261216090000 rolls back as before; leads and notifications kept", (t) => {
    if (!ready(t)) return;
    const r = asOne(approved("rollback", V16));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /"existing_data_unchanged" : true/);
    assert.equal(latest(), PREVIOUS);
    assert.equal(outcome(LEAD.initiated), "attempted");
    assert.equal(outcome(LEAD.rejected), "failed");
    assert.equal(value("SELECT count(*) FROM public.leads;"), "3");
    assert.equal(value("SELECT count(*) FROM public.notifications;"), "3");
  });

  test("both apply again in order", (t) => {
    if (!ready(t)) return;
    apply(V16);
    apply(V17);
    assert.equal(latest(), V17);
  });
});
