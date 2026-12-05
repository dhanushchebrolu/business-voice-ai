import { test, describe, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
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
 * REAL-PostgreSQL coverage for 20261217090000_handoff_transfer_fallback.sql: the notification
 * dedupe key (one per workspace and lead, also between two concurrent sessions, and a rolled-back
 * insert leaves the key free), the 'rejected' outcome, existing rows untouched, a re-run harmless,
 * and the rollback script.
 */
const migrationsDir = dirname(fileURLToPath(import.meta.url));
const MIGRATION = "20261217090000_handoff_transfer_fallback.sql";
const ROLLBACK = join(
  migrationsDir,
  "../../docs/production-rollback-20261217090000-handoff-transfer-fallback.sql",
);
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
const OTHER = randomUUID();
const LEAD = randomUUID();

const run = (sql: string, role = "service_role") =>
  execSql!(`\\pset format unaligned\n\\pset tuples_only on\nSET ROLE ${role};\n${sql}`);
const out = (r: RunResult) =>
  r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) => l && !/^(Output format|Tuples only|SET$|UPDATE \d+|INSERT|BEGIN|COMMIT|ALTER)/.test(l),
    );
const ok = (sql: string, role?: string) => {
  const r = run(sql, role);
  assert.equal(r.status, 0, `${r.stderr}\n${sql}`);
  return out(r);
};
const refused = (sql: string, pattern: RegExp) => {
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
    INSERT INTO public.organizations (id, name, owner_id) VALUES ('${ORG}', 'Tenant', '${OWNER}'), ('${OTHER}', 'Other', '${OWNER}');
    INSERT INTO public.businesses (id, organization_id, name) VALUES ('${ORG}', '${ORG}', 'Tenant');
    INSERT INTO public.leads (id, organization_id, business_id, phone, enquiry_question, handoff_consent, transfer_outcome, handoff_at)
      VALUES ('${LEAD}', '${ORG}', '${ORG}', '+917900690030', 'Home delivery?', 'accepted', 'initiated', now());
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

/** psql in its own session, so two can run at once (as in booking_concurrency.pg.test.ts). */
function execSqlAsync(sql: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const args = [
      "-h",
      cluster!.sockDir,
      "-U",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-q",
      "-X",
      "-f",
      "-",
    ];
    const child = cluster!.useSu
      ? spawn("su", ["postgres", "-c", [`${cluster!.pgBinDir}psql`, ...args].join(" ")])
      : spawn(`${cluster!.pgBinDir}psql`, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
    child.stdin.write(sql);
    child.stdin.end();
  });
}
/** The handoff follow-up's insert, as the service role makes it. */
const notify = (org: string, key: string, then = "") =>
  `SET ROLE service_role;
BEGIN;
INSERT INTO public.notifications (organization_id, kind, title, dedupe_key)
  VALUES ('${org}', 'handoff_enquiry', 'Caller enquiry for your team', '${key}');
${then}
COMMIT;`;
const count = (org: string, key: string) =>
  ok(
    `SELECT count(*) FROM public.notifications WHERE organization_id = '${org}' AND dedupe_key = '${key}';`,
  )[0];

describe("handoff_transfer_fallback", () => {
  test("existing rows are untouched; other notifications keep a null key", (t) => {
    if (!ready(t)) return;
    assert.deepEqual(
      ok(
        `SELECT transfer_outcome || '|' || enquiry_question || '|' || phone FROM public.leads WHERE id = '${LEAD}';`,
      ),
      ["initiated|Home delivery?|+917900690030"],
    );
    // Notifications without a key never conflict (the existing voice-agent-live kind).
    ok(
      `INSERT INTO public.notifications (organization_id, kind, title) VALUES ('${ORG}', 'voice_agent_live', 'a'), ('${ORG}', 'voice_agent_live', 'b');`,
    );
  });

  test("one notification per workspace and lead; the other workspace keeps its own", (t) => {
    if (!ready(t)) return;
    const key = `handoff:${LEAD}`;
    assert.equal(execSql!(notify(ORG, key)).status, 0);
    const again = execSql!(notify(ORG, key));
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /notifications_org_dedupe_key_uidx/);
    assert.equal(execSql!(notify(OTHER, key)).status, 0, "another workspace's key is separate");
    assert.equal(count(ORG, key), "1");
    assert.equal(count(OTHER, key), "1");
    refused(
      `INSERT INTO public.notifications (organization_id, kind, title, dedupe_key) VALUES ('${ORG}', 'k', 't', '');`,
      /notifications_dedupe_key_check/,
    );
  });

  test("two concurrent sessions: exactly one commits, the other is refused only after that commit", async (t) => {
    if (!ready(t)) return;
    const key = `handoff:${randomUUID()}`;
    // A holds its row uncommitted for a moment; B's insert waits on it, then is refused.
    const [a, b] = await Promise.all([
      execSqlAsync(notify(ORG, key, "SELECT pg_sleep(0.5);")),
      new Promise<RunResult & { waitedMs: number }>((r) =>
        setTimeout(() => {
          const started = Date.now();
          void execSqlAsync(notify(ORG, key)).then((x) =>
            r({ ...x, waitedMs: Date.now() - started }),
          );
        }, 100),
      ),
    ]);
    assert.equal(a.status, 0, a.stderr);
    assert.notEqual(b.status, 0);
    assert.match(
      b.stderr,
      /duplicate key value violates unique constraint "notifications_org_dedupe_key_uidx"/,
    );
    assert.ok(b.waitedMs >= 250, `B was answered only after A committed (${b.waitedMs} ms)`);
    assert.equal(count(ORG, key), "1");
  });

  test("a rolled-back insert leaves the key free: the waiting session then commits", async (t) => {
    if (!ready(t)) return;
    const key = `handoff:${randomUUID()}`;
    const failing = notify(ORG, key, "SELECT pg_sleep(0.5);").replace("COMMIT;", "ROLLBACK;");
    const [a, b] = await Promise.all([
      execSqlAsync(failing),
      new Promise<RunResult>((r) => setTimeout(() => execSqlAsync(notify(ORG, key)).then(r), 100)),
    ]);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, `the waiting insert commits once the first is gone: ${b.stderr}`);
    assert.equal(count(ORG, key), "1");
  });

  test("'rejected' is a valid outcome; unknown ones are still refused", (t) => {
    if (!ready(t)) return;
    for (const o of ["rejected", "busy", "unanswered", "failed", "connected", "initiated"])
      ok(`UPDATE public.leads SET transfer_outcome = '${o}' WHERE id = '${LEAD}';`);
    refused(
      `UPDATE public.leads SET transfer_outcome = 'no_answer' WHERE id = '${LEAD}';`,
      /leads_transfer_outcome_check/,
    );
  });

  test("the rollback script maps rejected to failed, drops the key and keeps leads and notifications", (t) => {
    if (!ready(t)) return;
    ok(`UPDATE public.leads SET transfer_outcome = 'rejected' WHERE id = '${LEAD}';`);
    const r = execSql!(readFileSync(ROLLBACK, "utf8"));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      ok(
        `SELECT transfer_outcome || '|' || enquiry_question FROM public.leads WHERE id = '${LEAD}';`,
      ),
      ["failed|Home delivery?"],
    );
    assert.deepEqual(
      ok(
        `SELECT count(*) FROM information_schema.columns WHERE table_name = 'notifications' AND column_name = 'dedupe_key';`,
      ),
      ["0"],
    );
    refused(
      `UPDATE public.leads SET transfer_outcome = 'rejected' WHERE id = '${LEAD}';`,
      /leads_transfer_outcome_check/,
    );
    assert.deepEqual(
      ok(`SELECT count(*) > 0 FROM public.notifications WHERE kind = 'handoff_enquiry';`),
      ["t"],
      "notifications already sent stay",
    );
  });
});
