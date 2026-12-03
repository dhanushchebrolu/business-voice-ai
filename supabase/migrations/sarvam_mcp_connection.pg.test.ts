import { test, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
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
 * REHEARSAL of release 20261211090000 (Sarvam MCP sign-in store) on a disposable cluster: history
 * up to 20261210090000 as production has it, then the generated gate scripts exactly as the
 * operator runs them: refused without approval, applied, verified, the tables closed to the app's
 * roles, rolled back, applied again. Production is never contacted.
 */

const migrationsDir = dirname(fileURLToPath(import.meta.url));
const root = join(migrationsDir, "..", "..");
const APPLIED = "20261210090000";
const VERSION = "20261211090000";
const FILES = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f))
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
`;

let cluster: Cluster | null = null;
let execSql: ((sql: string) => RunResult) | null = null;
let skipReason: string | null = null;
let setupFailure: string | null = null;
let unregister: (() => void) | null = null;
let gates = "";

function ready(t: TestContext): boolean {
  if (setupFailure) assert.fail(setupFailure);
  if (skipReason) {
    t.skip(skipReason);
    return false;
  }
  return true;
}
const exec = (sql: string) => execSql!(sql);
function value(query: string): string {
  const r = exec(`\\pset format unaligned\n\\pset tuples_only on\n${query}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(Output format|Tuples only)/.test(l))
    .join("\n");
}
const latest = () => value("SELECT max(version) FROM supabase_migrations.schema_migrations;");
const tables = () =>
  value(
    "SELECT count(*) FROM pg_class WHERE relname IN ('sarvam_mcp_connections', 'sarvam_mcp_oauth_states') AND relnamespace = 'public'::regnamespace;",
  );
const script = (kind: "execute" | "rollback" | "verify") =>
  readFileSync(join(gates, `gate-outbound-${kind}-${VERSION}.sql`), "utf8");
const APPROVAL = "SELECT set_config('gate_outbound.operator_approval', '', true);";
const approved = (kind: "execute" | "rollback", phrase: string) =>
  script(kind).replace(APPROVAL, APPROVAL.replace("''", `'${phrase}'`));
const asOne = (sql: string) => exec(`BEGIN;\n${sql}\nCOMMIT;`);

function apply() {
  const r = asOne(approved("execute", `APPLY ${VERSION}`));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"existing_data_unchanged" : true/);
  assert.equal(latest(), VERSION);
  const v = exec(script("verify"));
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /"all_pass" : true/);
}

before(() => {
  const boot = bootstrapCluster();
  if (!boot.ok) {
    skipReason = boot.reason;
    return;
  }
  cluster = boot.cluster;
  execSql = makeExecSql(cluster);
  unregister = registerSignalCleanup(() => cluster);
  let r = execSql(STANDIN);
  for (const file of FILES.filter((f) => f.slice(0, 14) <= APPLIED)) {
    if (r.status !== 0) break;
    r = execSql(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}\n
      INSERT INTO supabase_migrations.schema_migrations (version) VALUES ('${file.slice(0, 14)}');\nCOMMIT;`);
    if (r.status !== 0) r.stderr = `${file}: ${r.stderr}`;
  }
  if (r.status !== 0) {
    setupFailure = r.stderr;
    return;
  }
  gates = mkdtempSync(join(tmpdir(), "release-gates-"));
  const built = spawnSync(
    process.execPath,
    [
      join(root, "scripts", "build-gate-outbound-package.mjs"),
      VERSION,
      "--system-id",
      value("SELECT system_identifier::text FROM pg_control_system();"),
      "--database",
      value("SELECT current_database();"),
      "--out",
      gates,
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0) setupFailure = `gate build: ${built.stderr}`;
});
after(() => {
  unregister?.();
  if (cluster) teardownCluster(cluster);
});

test("without the approval phrase nothing changes", (t) => {
  if (!ready(t)) return;
  const r = asOne(script("execute"));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /NOT_APPROVED/);
  assert.equal(latest(), APPLIED);
  assert.equal(tables(), "0");
});

test("applied and verified; only the service role can use the tables", (t) => {
  if (!ready(t)) return;
  apply();
  for (const role of ["anon", "authenticated"]) {
    const r = exec(`SET ROLE ${role}; SELECT count(*) FROM public.sarvam_mcp_connections;`);
    assert.notEqual(r.status, 0, role);
    assert.match(r.stderr, /permission denied/, role);
  }
  const ok = exec(`SET ROLE service_role;
    INSERT INTO public.sarvam_mcp_connections (client_id, redirect_uri) VALUES ('c', 'https://x/cb');
    INSERT INTO public.sarvam_mcp_oauth_states (state_hash, code_verifier, created_by, expires_at)
      VALUES ('h', 'v', gen_random_uuid(), now() + interval '10 minutes');
    RESET ROLE;`);
  assert.equal(ok.status, 0, ok.stderr);
  const second = exec(
    `INSERT INTO public.sarvam_mcp_connections (id, client_id, redirect_uri) VALUES ('other', 'c', 'u');`,
  );
  assert.notEqual(second.status, 0, "one connection row only");
});

test("rolled back to the previous history, then applied again", (t) => {
  if (!ready(t)) return;
  const r = asOne(approved("rollback", `ROLL BACK ${VERSION}`));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"objects_absent" : true/);
  assert.equal(latest(), APPLIED);
  assert.equal(tables(), "0");
  apply();
});
