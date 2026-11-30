import { test, describe, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapCluster,
  makeExecSql,
  teardownCluster,
  registerSignalCleanup,
  type Cluster,
  type RunResult,
} from "./pg-test-cluster.ts";

/**
 * 20261205100000 against a real, disposable PostgreSQL: a closed customer reserves and dials
 * nothing and gets no number, and a closure made at the same moment (a second psql process) is
 * never slipped past. Production is never contacted.
 */

const migrationsDir = dirname(fileURLToPath(import.meta.url));
const MIGRATION = "20261205100000_closed_customer_outbound_guards.sql";
const FILES = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f))
  .sort();
const ROLLBACK = readFileSync(
  join(
    migrationsDir,
    "../../docs/production-rollback-20261205100000-closed-customer-outbound-guards.sql",
  ),
  "utf8",
);

const STANDIN = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);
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

function run(sql: string, role = "service_role"): RunResult {
  return execSql!(`\\pset format unaligned\n\\pset tuples_only on\nSET ROLE ${role};\n${sql}`);
}
function rows(sql: string): string[] {
  const r = run(sql);
  if (r.status !== 0) throw new Error(`SQL failed: ${r.stderr}\n${sql}`);
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) => l && !l.startsWith("Output format") && !l.startsWith("Tuples only") && l !== "SET",
    );
}
const one = (sql: string) => rows(sql)[0] ?? "";
function ready(t: TestContext): boolean {
  if (setupFailure) assert.fail(setupFailure);
  if (skipReason) {
    t.skip(skipReason);
    return false;
  }
  return true;
}
/** A real, independent psql process, so statements genuinely run at the same time. */
function runAsync(sql: string): Promise<RunResult & { ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const args = [
      "-h",
      cluster!.sockDir,
      "-U",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-qAtX",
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
    child.on("close", (code) =>
      resolve({ status: code ?? 1, stdout, stderr, ms: Date.now() - started }),
    );
    child.stdin.write(`SET ROLE service_role;\n${sql}`);
    child.stdin.end();
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Runs `first` holding its transaction open for a while, then `second` against it. */
async function race(first: string, second: string) {
  const a = runAsync(`BEGIN;\n${first}\nSELECT pg_sleep(2);\nCOMMIT;`);
  await sleep(700);
  const b = await runAsync(second);
  return { a: await a, b };
}

interface Org {
  id: string;
  number: string;
}
let seq = 0;
const destination = () => `+9198765${String(++seq).padStart(5, "0")}`;
/** A fresh active customer with one active, outbound-enabled Sarvam number and a wallet. */
function newOrg(): Org {
  const org = { id: randomUUID(), number: randomUUID() };
  const agent = randomUUID();
  rows(`RESET ROLE;
    INSERT INTO public.organizations (id, name, owner_id, lifecycle_status)
      VALUES ('${org.id}', 'Clinic', '${OWNER}', 'active');
    INSERT INTO public.businesses (id, organization_id, name) VALUES ('${org.id}', '${org.id}', 'Clinic');
    INSERT INTO public.agent_configs (id, organization_id, business_id, sarvam_app_id, sarvam_app_version,
        sarvam_outbound_ready_app_id, sarvam_outbound_ready_version, sarvam_outbound_max_call_seconds)
      VALUES ('${agent}', '${org.id}', '${org.id}', 'App-${agent}', 6, 'App-${agent}', 6, 300);
    INSERT INTO public.phone_numbers (id, organization_id, e164, provider, status, outbound_enabled, agent_config_id)
      VALUES ('${org.number}', '${org.id}', '+9179${String(++seq).padStart(8, "0")}', 'sarvam', 'active', true, '${agent}');
    INSERT INTO public.wallet_transactions (organization_id, amount, kind, description)
      VALUES ('${org.id}', 1000000, 'topup', 'seed');`);
  return org;
}
const admitSql = (org: Org) =>
  `SELECT public.admit_single_outbound_call('${org.id}', '${org.number}', '${destination()}', '+917900000001', 'k_${randomUUID().replace(/-/g, "")}', 3, 30, 100, 2);`;
/** Reserves a call through the real admission function (inside calling hours). */
function reserve(org: Org): string {
  const result = JSON.parse(one(admitSql(org))) as { result: string; call_id: string };
  assert.equal(result.result, "admitted", JSON.stringify(result));
  return result.call_id;
}
const authorize = (call: string) =>
  JSON.parse(one(`SELECT public.authorize_outbound_dial('${call}');`)) as {
    result: string;
    reason?: string;
  };
const authorizedAt = (call: string) =>
  one(`SELECT coalesce(dial_authorized_at::text, '') FROM public.call_logs WHERE id = '${call}';`);
const close = (org: Org, status = "suspended") =>
  `UPDATE public.organizations SET lifecycle_status = '${status}' WHERE id = '${org.id}';`;
const calls = (org: Org) =>
  Number(one(`SELECT count(*) FROM public.call_logs WHERE organization_id = '${org.id}';`));
const insertCall = (org: Org, direction: string, status: string) =>
  `INSERT INTO public.call_logs (organization_id, phone_number_id, provider, direction, status, destination_number)
     VALUES ('${org.id}', '${org.number}', 'sarvam', '${direction}', '${status}', '${destination()}');`;

before(() => {
  const boot = bootstrapCluster();
  if (!boot.ok) {
    skipReason = boot.reason;
    return;
  }
  cluster = boot.cluster;
  execSql = makeExecSql(cluster);
  unregister = registerSignalCleanup(() => cluster);
  const standin = execSql(STANDIN);
  if (standin.status !== 0) {
    setupFailure = `Supabase stand-in failed: ${standin.stderr}`;
    return;
  }
  for (const file of FILES.filter((f) => f <= MIGRATION)) {
    const applied = execSql(`BEGIN;\n${readFileSync(join(migrationsDir, file), "utf8")}\nCOMMIT;`);
    if (applied.status !== 0) {
      setupFailure = `${file}: ${applied.stderr}`;
      return;
    }
  }
  // Calling hours are decided by the database clock; fix it to 11:00 India time.
  const clock = execSql(
    `CREATE OR REPLACE FUNCTION public.outbound_admission_now() RETURNS timestamptz
       LANGUAGE sql STABLE AS $$ SELECT '2026-11-19T05:30:00Z'::timestamptz $$;
     INSERT INTO auth.users (id) VALUES ('${OWNER}') ON CONFLICT DO NOTHING;
     -- Many open calls across these tests: the account slot limit is tested elsewhere.
     INSERT INTO public.platform_settings (key, value) VALUES ('outbound.max_concurrent_calls', '{"limit": 50}')
       ON CONFLICT (key) DO UPDATE SET value = excluded.value;`,
  );
  if (clock.status !== 0) setupFailure = clock.stderr;
});
after(() => {
  unregister?.();
  if (cluster) teardownCluster(cluster);
});

describe("outbound admission and dial authorization", () => {
  test("an active customer reserves and is authorized exactly once", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    assert.equal(authorizedAt(call), "");
    assert.deepEqual(authorize(call), { result: "authorized" });
    assert.notEqual(authorizedAt(call), "");
    assert.deepEqual(authorize(call), { result: "refused", reason: "call_not_open" });
    assert.equal(authorize(randomUUID()).reason, "call_not_found");
  });

  for (const status of ["suspended", "cancelled", "archived"])
    test(`${status}: admission reserves nothing`, (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      rows(close(org, status));
      const r = run(admitSql(org));
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /CUSTOMER_NOT_ELIGIBLE: customer_closed/);
      assert.equal(calls(org), 0);
      assert.match(
        run(insertCall(org, "outbound", "initiated")).stderr,
        /CUSTOMER_NOT_ELIGIBLE/,
        "no path reserves a call",
      );
    });

  test("records of calls that happened are still written for a closed customer", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    rows(close(org));
    rows(insertCall(org, "inbound", "initiated"));
    rows(insertCall(org, "outbound", "completed"));
    assert.equal(calls(org), 2);
  });

  const ineligible: [string, (org: Org) => string, string][] = [
    ["closed after the reservation", (o) => close(o), "customer_closed"],
    [
      "phone service locked",
      (o) =>
        `INSERT INTO public.organization_feature_locks (organization_id, feature, locked) VALUES ('${o.id}', 'phone', true);`,
      "phone_locked",
    ],
    [
      "number suspended",
      (o) => `UPDATE public.phone_numbers SET status = 'suspended' WHERE id = '${o.number}';`,
      "number_not_eligible",
    ],
    [
      "outbound switched off",
      (o) => `UPDATE public.phone_numbers SET outbound_enabled = false WHERE id = '${o.number}';`,
      "number_not_eligible",
    ],
    [
      "emergency stop",
      () =>
        `INSERT INTO public.platform_settings (key, value) VALUES ('outbound.calling_paused', '{"enabled": true}')
           ON CONFLICT (key) DO UPDATE SET value = excluded.value;`,
      "outbound_paused",
    ],
  ];
  for (const [name, spoil, reason] of ineligible)
    test(`the dial is refused: ${name}`, (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      const call = reserve(org);
      rows(`RESET ROLE; ${spoil(org)}`);
      try {
        assert.deepEqual(authorize(call), { result: "refused", reason });
        assert.equal(authorizedAt(call), "");
      } finally {
        rows(
          `RESET ROLE; DELETE FROM public.platform_settings WHERE key = 'outbound.calling_paused';`,
        );
      }
    });

  test("a locked phone service or a disabled number reserves nothing either", (t) => {
    if (!ready(t)) return;
    for (const [, spoil] of ineligible.slice(1, 4)) {
      const org = newOrg();
      rows(`RESET ROLE; ${spoil(org)}`);
      assert.notEqual(run(insertCall(org, "outbound", "initiated")).status, 0);
      assert.equal(calls(org), 0);
    }
  });
});

describe("races with a closure (two sessions)", () => {
  test("closure first: a concurrent admission waits for it and reserves nothing", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const { a, b } = await race(close(org), admitSql(org));
    assert.equal(a.status, 0, a.stderr);
    assert.match(b.stderr, /CUSTOMER_NOT_ELIGIBLE: customer_closed/);
    assert.ok(b.ms > 800, `it waited for the closure (${b.ms} ms)`);
    assert.equal(calls(org), 0);
  });

  test("closure first: a concurrent dial authorization waits for it and is refused", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    const { a, b } = await race(close(org), `SELECT public.authorize_outbound_dial('${call}');`);
    assert.equal(a.status, 0, a.stderr);
    assert.match(b.stdout, /"reason": "customer_closed"/);
    assert.ok(b.ms > 800, `it waited for the closure (${b.ms} ms)`);
    assert.equal(authorizedAt(call), "");
  });

  test("authorization first: the closure waits, and the call is on record as already authorized", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    const { a, b } = await race(`SELECT public.authorize_outbound_dial('${call}');`, close(org));
    assert.match(a.stdout, /"result": "authorized"/);
    assert.equal(b.status, 0, b.stderr);
    assert.ok(b.ms > 800, `the closure waited (${b.ms} ms)`);
    assert.notEqual(authorizedAt(call), "");
  });

  test("two authorizations of one call at once: exactly one wins", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    const sql = `SELECT public.authorize_outbound_dial('${call}');`;
    const { a, b } = await race(sql, sql);
    const wins = [a.stdout, b.stdout].filter((s) => s.includes('"authorized"')).length;
    assert.equal(wins, 1, a.stdout + b.stdout);
  });

  test("closure first: a concurrent number assignment waits for it and is refused", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const pool = randomUUID();
    rows(`INSERT INTO public.phone_numbers (id, e164, provider, status)
      VALUES ('${pool}', '+9179${String(++seq).padStart(8, "0")}', 'sarvam', 'available');`);
    const { a, b } = await race(
      close(org),
      `UPDATE public.phone_numbers SET organization_id = '${org.id}', status = 'provisioning' WHERE id = '${pool}';`,
    );
    assert.equal(a.status, 0, a.stderr);
    assert.match(b.stderr, /CUSTOMER_CLOSED/);
    assert.ok(b.ms > 800, `it waited for the closure (${b.ms} ms)`);
  });
});

describe("numbers of a closed customer", () => {
  const update = (org: Org, set: string) =>
    run(`UPDATE public.phone_numbers SET ${set} WHERE id = '${org.number}';`);

  test("nothing assigns one, brings one into use or switches calling on", (t) => {
    if (!ready(t)) return;
    const closed = newOrg();
    const other = newOrg();
    rows(
      `UPDATE public.phone_numbers SET status = 'suspended', inbound_enabled = false, outbound_enabled = false WHERE id = '${closed.number}';`,
    );
    rows(close(closed, "archived"));
    for (const set of [
      "status = 'active'",
      "status = 'provisioning'",
      "inbound_enabled = true",
      "outbound_enabled = true",
    ])
      assert.match(update(closed, set).stderr, /CUSTOMER_CLOSED/, set);
    assert.match(update(other, `organization_id = '${closed.id}'`).stderr, /CUSTOMER_CLOSED/);
    for (const status of ["active", "provisioning", "suspended", "available"])
      assert.match(
        run(`INSERT INTO public.phone_numbers (organization_id, e164, provider, status)
          VALUES ('${closed.id}', '+9179${String(++seq).padStart(8, "0")}', 'sarvam', '${status}');`)
          .stderr,
        /CUSTOMER_CLOSED/,
        status,
      );
  });

  test("it can still be stopped, released, annotated and taken away", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    rows(close(org));
    for (const set of [
      "metadata = '{\"admin_hold\": {}}'",
      "inbound_enabled = false",
      "outbound_enabled = false",
      "status = 'suspended'",
      "status = 'released', released_at = now()",
      "organization_id = NULL",
    ])
      assert.equal(update(org, set).status, 0, set);
  });
});

describe("privileges and rollback", () => {
  test("only the server role may authorize a dial; the helpers are not callable", (t) => {
    if (!ready(t)) return;
    for (const role of ["anon", "authenticated"])
      assert.match(
        run(`SELECT public.authorize_outbound_dial('${randomUUID()}');`, role).stderr,
        /permission denied/,
      );
    assert.match(
      run(`SELECT public.outbound_ineligibility('${randomUUID()}', NULL);`, "authenticated").stderr,
      /permission denied/,
    );
  });

  test("the migration re-applies; the rollback removes it all and keeps the call records", (t) => {
    if (!ready(t)) return;
    const sql = readFileSync(join(migrationsDir, MIGRATION), "utf8");
    assert.equal(execSql!(`BEGIN;\n${sql}\nCOMMIT;`).status, 0);
    const org = newOrg();
    reserve(org);
    const undone = execSql!(`BEGIN;\n${ROLLBACK}\nCOMMIT;`);
    assert.equal(undone.status, 0, undone.stderr);
    assert.equal(
      one(`SELECT concat_ws(',', to_regprocedure('public.authorize_outbound_dial(uuid)')::text,
          (SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_call_logs_outbound_eligibility', 'trg_phone_numbers_closed_customer',
             'trg_leads_do_not_contact_guard', 'trg_call_logs_opt_out', 'trg_contacts_outbound_serialize')),
          to_regclass('public.lead_opt_out_reversal_tickets')::text,
          (SELECT count(*) FROM information_schema.columns WHERE table_name = 'call_logs' AND column_name = 'dial_authorized_at'));`),
      "0,0",
    );
    assert.equal(calls(org), 1);
    rows(close(org));
    assert.equal(run(insertCall(org, "outbound", "initiated")).status, 0, "guard removed");
    assert.equal(execSql!(`BEGIN;\n${sql}\nCOMMIT;`).status, 0, "applies again");
  });
});

/* ------------------------------------------------------------------ */
/* Do-not-call, admin pause and the final dial check                   */
/* ------------------------------------------------------------------ */

const text = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`);
/** Runs as a signed-in member of the workspace (row-level security applies). */
const asMember = (member: string, sql: string) =>
  execSql!(
    `\\pset format unaligned\n\\pset tuples_only on\nSET ROLE authenticated;\nSELECT set_config('request.jwt.claim.sub', '${member}', false);\n${sql}`,
  );
function member(org: Org, role = "staff"): string {
  const id = randomUUID();
  rows(`RESET ROLE; INSERT INTO auth.users (id) VALUES ('${id}');
    INSERT INTO public.organization_members (organization_id, user_id, role)
      VALUES ('${org.id}', '${id}', '${role}');`);
  return id;
}
function integration(org: Org): string {
  const id = randomUUID();
  rows(`INSERT INTO public.sarvam_agent_integrations (id, organization_id, agent_config_id, token_hash, token_prefix)
    SELECT '${id}', '${org.id}', id, md5('${id}') || md5('${id}x'), 'probe'
      FROM public.agent_configs WHERE organization_id = '${org.id}';`);
  return id;
}
const outcomeSql = (org: Org, integrationId: string, interaction: string, detail: object) =>
  `INSERT INTO public.sarvam_agent_events (integration_id, organization_id, kind, interaction_id, status, detail)
     VALUES ('${integrationId}', '${org.id}', 'call_outcome', '${interaction}', 'ok', ${text(JSON.stringify(detail))}::jsonb);`;
const inboundSql = (org: Org, interaction: string, caller: string | null, vars?: object) =>
  `INSERT INTO public.call_logs (organization_id, phone_number_id, provider, direction, status, provider_call_id, caller_number, destination_number, final_agent_variables)
     VALUES ('${org.id}', '${org.number}', 'sarvam', 'inbound', 'completed', '${interaction}', ${text(caller)}, '+917900000001',
             ${vars ? `${text(JSON.stringify(vars))}::jsonb` : "NULL"});`;
const suppressed = (org: Org, phone: string) =>
  one(
    `SELECT coalesce((SELECT opted_out::text FROM public.contacts WHERE organization_id = '${org.id}' AND phone = '${phone}'), 'none');`,
  );
const optOutAudits = (org: Org) =>
  Number(
    one(
      `SELECT count(*) FROM public.audit_logs WHERE organization_id = '${org.id}' AND action = 'contact.opt_out_from_call';`,
    ),
  );
let interactions = 0;
const interaction = () => `int-${++interactions}-${randomUUID()}`;

describe("an opt-out said on a call reaches the do-not-call list (F1)", () => {
  const fresh = () => {
    const org = newOrg();
    return { org, auth: integration(org), call: interaction(), caller: destination() };
  };

  test("inbound, no lead: the call already on record", (t) => {
    if (!ready(t)) return;
    const { org, auth, call, caller } = fresh();
    rows(inboundSql(org, call, caller));
    assert.equal(suppressed(org, caller), "none");
    rows(outcomeSql(org, auth, call, { opted_out: true }));
    assert.equal(suppressed(org, caller), "true");
    assert.equal(optOutAudits(org), 1);
  });

  test("inbound: the outcome arrives first, the call record afterwards", (t) => {
    if (!ready(t)) return;
    const { org, auth, call, caller } = fresh();
    rows(outcomeSql(org, auth, call, { opted_out: true }));
    rows(inboundSql(org, call, caller));
    assert.equal(suppressed(org, caller), "true");
  });

  test("inbound with an existing lead and contact: both stay, the number is suppressed", (t) => {
    if (!ready(t)) return;
    const { org, auth, call, caller } = fresh();
    rows(`INSERT INTO public.contacts (organization_id, phone, name) VALUES ('${org.id}', '${caller}', 'Asha');
      INSERT INTO public.leads (organization_id, business_id, phone, status) VALUES ('${org.id}', '${org.id}', '${caller}', 'contacted');`);
    rows(inboundSql(org, call, caller));
    rows(outcomeSql(org, auth, call, { opted_out: true }));
    assert.equal(suppressed(org, caller), "true");
    assert.equal(
      one(
        `SELECT name FROM public.contacts WHERE organization_id = '${org.id}' AND phone = '${caller}';`,
      ),
      "Asha",
    );
  });

  test("only the provider's record gives the number: nothing the agent sent", (t) => {
    if (!ready(t)) return;
    const { org, auth, call, caller } = fresh();
    const typed = destination();
    rows(inboundSql(org, call, caller));
    rows(outcomeSql(org, auth, call, { opted_out: true, caller_number: typed }));
    assert.deepEqual([suppressed(org, caller), suppressed(org, typed)], ["true", "none"]);
  });

  test("outbound: the number ClickAI dialled", (t) => {
    if (!ready(t)) return;
    const { org, auth, call } = fresh();
    const dialled = destination();
    rows(`INSERT INTO public.call_logs (organization_id, phone_number_id, provider, direction, status, provider_call_id, provider_metadata, caller_number, destination_number)
      VALUES ('${org.id}', '${org.number}', 'sarvam', 'outbound', 'completed', 'att-${call}', jsonb_build_object('interaction_id', '${call}'), '+917900000001', '${dialled}');`);
    rows(outcomeSql(org, auth, call, { opted_out: true }));
    assert.deepEqual(
      [suppressed(org, dialled), suppressed(org, "+917900000001")],
      ["true", "none"],
    );
  });

  for (const vars of [
    { opted_out: "yes" },
    { do_not_call: true },
    { outbound_result: "opted_out" },
    { final: { opted_out: "Yes" } },
    { output: { do_not_call: "true" } },
  ])
    test(`the call result alone says it: ${JSON.stringify(vars)}`, (t) => {
      if (!ready(t)) return;
      const { org, call, caller } = fresh();
      rows(inboundSql(org, call, caller, vars));
      assert.equal(suppressed(org, caller), "true");
    });

  test("a result updated later says it", (t) => {
    if (!ready(t)) return;
    const { org, call, caller } = fresh();
    rows(inboundSql(org, call, caller, { opted_out: "no" }));
    assert.equal(suppressed(org, caller), "none");
    rows(
      `UPDATE public.call_logs SET final_agent_variables = '{"opted_out":"yes"}' WHERE provider_call_id = '${call}';`,
    );
    assert.equal(suppressed(org, caller), "true");
  });

  test("no opt-out, another customer's call, or no usable number: nothing, and no error", (t) => {
    if (!ready(t)) return;
    const { org, auth, call, caller } = fresh();
    const other = fresh();
    rows(inboundSql(org, call, caller));
    rows(outcomeSql(org, auth, call, { opted_out: false }));
    rows(inboundSql(other.org, other.call, caller));
    rows(outcomeSql(org, auth, other.call, { opted_out: true }));
    assert.deepEqual([suppressed(org, caller), suppressed(other.org, caller)], ["none", "none"]);
    for (const bad of [null, "anonymous", "9876543210"]) {
      const id = interaction();
      rows(inboundSql(org, id, bad));
      rows(outcomeSql(org, auth, id, { opted_out: true }));
    }
    assert.equal(optOutAudits(org), 0);
  });

  test("an audited reversal is not undone by the same call arriving again", (t) => {
    if (!ready(t)) return;
    const { org, auth, call, caller } = fresh();
    const owner = member(org, "owner");
    rows(inboundSql(org, call, caller));
    rows(outcomeSql(org, auth, call, { opted_out: true }));
    const contact = one(
      `SELECT id FROM public.contacts WHERE organization_id = '${org.id}' AND phone = '${caller}';`,
    );
    assert.equal(
      asMember(
        owner,
        `SELECT public.reverse_contact_opt_out('${contact}', '${org.id}', 'asked to be called');`,
      ).status,
      0,
    );
    rows(
      `UPDATE public.call_logs SET final_agent_variables = '{"opted_out":"yes"}' WHERE provider_call_id = '${call}';`,
    );
    assert.equal(suppressed(org, caller), "false");
    // A new call on which they opt out again does suppress them.
    const again = interaction();
    rows(inboundSql(org, again, caller, { opted_out: "yes" }));
    assert.equal(suppressed(org, caller), "true");
  });

  for (const first of ["outcome", "call record"] as const)
    test(`written at the same moment, the ${first} first: still suppressed`, async (t) => {
      if (!ready(t)) return;
      const { org, auth, call, caller } = fresh();
      const a = outcomeSql(org, auth, call, { opted_out: true });
      const b = inboundSql(org, call, caller);
      const r = await race(...((first === "outcome" ? [a, b] : [b, a]) as [string, string]));
      assert.deepEqual([r.a.status, r.b.status], [0, 0], `${r.a.stderr}${r.b.stderr}`);
      assert.equal(suppressed(org, caller), "true");
    });
});

describe("do-not-contact leads are protected (F2)", () => {
  function dnc(org: Org, phone = destination()): string {
    const id = randomUUID();
    rows(`INSERT INTO public.leads (id, organization_id, business_id, phone, status)
      VALUES ('${id}', '${org.id}', '${org.id}', '${phone}', 'do_not_contact');`);
    return id;
  }
  const status = (id: string) =>
    one(`SELECT coalesce((SELECT status FROM public.leads WHERE id = '${id}'), 'gone');`);

  for (const role of ["staff", "manager", "admin", "owner"])
    test(`a ${role} cannot clear, move, renumber or delete it directly`, (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      const lead = dnc(org);
      const who = member(org, role);
      const other = newOrg();
      for (const sql of [
        `UPDATE public.leads SET status = 'new' WHERE id = '${lead}';`,
        `UPDATE public.leads SET phone = '+919800000009' WHERE id = '${lead}';`,
        `UPDATE public.leads SET phone = NULL WHERE id = '${lead}';`,
        `UPDATE public.leads SET organization_id = '${other.id}' WHERE id = '${lead}';`,
        `DELETE FROM public.leads WHERE id = '${lead}';`,
        `SELECT set_config('clickai.opt_out_reversal', 'allowed', false); UPDATE public.leads SET status = 'won' WHERE id = '${lead}';`,
      ]) {
        const r = asMember(who, sql);
        assert.notEqual(r.status, 0, sql);
        assert.match(r.stderr, /do-not-contact|row-level security/);
      }
      assert.equal(status(lead), "do_not_contact");
    });

  test("neither can the server role, and the table cannot be truncated", (t) => {
    if (!ready(t)) return;
    const lead = dnc(newOrg());
    assert.notEqual(run(`UPDATE public.leads SET status = 'new' WHERE id = '${lead}';`).status, 0);
    assert.notEqual(run(`DELETE FROM public.leads WHERE id = '${lead}';`).status, 0);
    assert.notEqual(execSql!("TRUNCATE public.leads CASCADE;").status, 0);
    assert.equal(status(lead), "do_not_contact");
  });

  test("no application role can forge the reversal's pass through the guard", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const lead = dnc(org);
    const forge = `INSERT INTO public.lead_opt_out_reversal_tickets (lead_id) VALUES ('${lead}'); UPDATE public.leads SET status = 'new' WHERE id = '${lead}';`;
    for (const r of [
      asMember(member(org, "owner"), forge),
      run(forge),
      run(forge, "anon"),
      run(`UPDATE public.lead_opt_out_reversal_tickets SET lead_id = '${lead}';`),
      run("DELETE FROM public.lead_opt_out_reversal_tickets;"),
      run("SELECT * FROM public.lead_opt_out_reversal_tickets;", "authenticated"),
    ]) {
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /permission denied/);
    }
    assert.equal(status(lead), "do_not_contact");
    // And a reversal leaves no pass behind.
    const done = asMember(
      member(org, "admin"),
      `SELECT public.reverse_lead_opt_out('${lead}', '${org.id}', 'asked to hear from us');`,
    );
    assert.equal(done.status, 0, done.stderr);
    assert.equal(one("SELECT count(*) FROM public.lead_opt_out_reversal_tickets;"), "0");
  });

  test("marking a lead and editing its notes stay possible", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const who = member(org);
    const lead = dnc(org);
    assert.equal(
      asMember(who, `UPDATE public.leads SET notes = 'spoke to them' WHERE id = '${lead}';`).status,
      0,
    );
    const plain = randomUUID();
    rows(
      `INSERT INTO public.leads (id, organization_id, phone) VALUES ('${plain}', '${org.id}', '+919800000010');`,
    );
    assert.equal(
      asMember(who, `UPDATE public.leads SET status = 'do_not_contact' WHERE id = '${plain}';`)
        .status,
      0,
    );
    assert.equal(status(plain), "do_not_contact");
  });

  test("only an owner or admin reverses it, with a reason, and it is audited", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const lead = dnc(org);
    const call = (who: string, orgId = org.id, reason = "asked to hear from us") =>
      asMember(who, `SELECT public.reverse_lead_opt_out('${lead}', '${orgId}', '${reason}');`);
    for (const role of ["staff", "manager"])
      assert.notEqual(call(member(org, role)).status, 0, role);
    const owner = member(org, "owner");
    assert.notEqual(call(owner, org.id, " no ").status, 0, "a reason is required");
    const stranger = member(newOrg(), "owner");
    assert.notEqual(call(stranger).status, 0, "another workspace");
    assert.notEqual(
      run(`SELECT public.reverse_lead_opt_out('${lead}', '${org.id}', 'server says so');`).status,
      0,
    );
    assert.notEqual(
      run(`SELECT public.reverse_lead_opt_out('${lead}', '${org.id}', 'anyone at all');`, "anon")
        .status,
      0,
    );
    assert.equal(status(lead), "do_not_contact");
    const done = call(owner);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(status(lead), "new");
    assert.equal(
      one(
        `SELECT admin_user_id || ' ' || reason FROM public.audit_logs WHERE entity_id = '${lead}' AND action = 'lead.opt_out_reversed';`,
      ),
      `${owner} asked to hear from us`,
    );
    assert.equal(call(owner).status, 0, "a repeat does nothing");
    assert.equal(one(`SELECT count(*) FROM public.audit_logs WHERE entity_id = '${lead}';`), "1");
    // The permission ends with the function: the next edit is protected again.
    rows(`UPDATE public.leads SET status = 'do_not_contact' WHERE id = '${lead}';`);
    assert.notEqual(
      asMember(owner, `UPDATE public.leads SET status = 'new' WHERE id = '${lead}';`).status,
      0,
    );
  });

  test("deleting the whole workspace still works", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const lead = dnc(org);
    const r = execSql!(`DELETE FROM public.organizations WHERE id = '${org.id}';`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(status(lead), "gone");
  });
});

const hold = (org: Org, value: string) =>
  `UPDATE public.phone_numbers SET metadata = jsonb_build_object('admin_hold', ${text(value)}::jsonb) WHERE id = '${org.number}';`;
const PAUSE = '{"source":"pause","at":"2026-11-19T00:00:00Z","rev":"r1"}';
const unhold = (org: Org) =>
  `UPDATE public.phone_numbers SET metadata = '{}' WHERE id = '${org.number}';`;
const secondNumber = (org: Org, status = "active") => {
  const id = randomUUID();
  rows(`INSERT INTO public.phone_numbers (id, organization_id, e164, provider, status, metadata)
    VALUES ('${id}', '${org.id}', '+9178${String(++seq).padStart(8, "0")}', 'sarvam', '${status}', jsonb_build_object('admin_hold', '${PAUSE}'::jsonb));`);
  return id;
};

describe("an admin pause stops outbound calling (F3)", () => {
  test("before reservation: nothing is reserved; after it is lifted, calling works", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    rows(hold(org, PAUSE));
    const r = run(admitSql(org));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /CUSTOMER_NOT_ELIGIBLE: admin_paused/);
    assert.equal(calls(org), 0);
    assert.notEqual(run(insertCall(org, "outbound", "initiated")).status, 0, "any provider's row");
    rows(unhold(org));
    assert.equal(authorize(reserve(org)).result, "authorized");
  });

  test("a pause on any of the customer's numbers stops all of their calls", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    secondNumber(org);
    assert.deepEqual(authorize(call), { result: "refused", reason: "admin_paused" });
    assert.equal(authorizedAt(call), "");
  });

  test("after reservation: the final check refuses", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    rows(hold(org, PAUSE));
    assert.deepEqual(authorize(call), { result: "refused", reason: "admin_paused" });
  });

  for (const value of [
    '{"source":"something_new"}',
    "{}",
    "null",
    '"pause"',
    "[]",
    '{"source":null}',
  ])
    test(`an unreadable hold ${value} counts as a pause`, (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      const call = reserve(org);
      rows(hold(org, value));
      assert.equal(authorize(call).reason, "admin_paused");
    });

  test("inbound switched off, a suspended or a released number's hold do not stop the others", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    secondNumber(org, "suspended");
    secondNumber(org, "released");
    rows(hold(org, '{"source":"inbound_off","at":"x","rev":"r"}'));
    assert.equal(authorize(reserve(org)).result, "authorized");
  });

  test("another customer's pause changes nothing", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    rows(hold(newOrg(), PAUSE));
    assert.equal(authorize(reserve(org)).result, "authorized");
  });

  test("the pause first: a concurrent authorization waits for it and is refused", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    const r = await race(hold(org, PAUSE), `SELECT public.authorize_outbound_dial('${call}');`);
    assert.match(r.b.stdout, /admin_paused/);
    assert.ok(r.b.ms >= 1000, `it waited (${r.b.ms} ms)`);
  });

  test("the pause first: a concurrent reservation waits for it and reserves nothing", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const r = await race(hold(org, PAUSE), admitSql(org));
    assert.match(r.b.stderr, /admin_paused/);
    assert.equal(calls(org), 0);
  });

  test("the authorization first: the pause waits, and the call is on record as authorized", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    const r = await race(`SELECT public.authorize_outbound_dial('${call}');`, hold(org, PAUSE));
    assert.equal(r.b.status, 0, r.b.stderr);
    assert.ok(r.b.ms >= 1000, `the pause waited (${r.b.ms} ms)`);
    assert.notEqual(authorizedAt(call), "");
    assert.equal(authorize(call).reason, "admin_paused");
  });
});

/** A running ClickAI campaign with one contact claimed for `call`, written as admission leaves it. */
function campaignCall(org: Org) {
  const campaign = randomUUID();
  const contact = randomUUID();
  const enrolment = randomUUID();
  const call = randomUUID();
  const to = destination();
  rows(`INSERT INTO public.campaigns (id, organization_id, name, status) VALUES ('${campaign}', '${org.id}', 'Recall', 'running');
    INSERT INTO public.contacts (id, organization_id, phone) VALUES ('${contact}', '${org.id}', '${to}');
    INSERT INTO public.campaign_contacts (id, campaign_id, organization_id, contact_id, status, current_call_id)
      VALUES ('${enrolment}', '${campaign}', '${org.id}', '${contact}', 'calling', '${call}');
    INSERT INTO public.call_logs (id, organization_id, phone_number_id, provider, direction, status, destination_number, campaign_id, campaign_contact_id, contact_id)
      VALUES ('${call}', '${org.id}', '${org.number}', 'sarvam', 'outbound', 'initiated', '${to}', '${campaign}', '${enrolment}', '${contact}');`);
  return { campaign, contact, enrolment, call, to };
}

describe("the final check before every dial (F6)", () => {
  const refusedAs = (call: string, reason: string) => {
    assert.deepEqual(authorize(call), { result: "refused", reason });
    assert.equal(authorizedAt(call), "");
  };

  for (const [what, entry] of [
    [
      "an opted-out contact",
      (o: Org, to: string) =>
        `INSERT INTO public.contacts (organization_id, phone, opted_out) VALUES ('${o.id}', '${to}', true);`,
    ],
    [
      "a do-not-contact lead",
      (o: Org, to: string) =>
        `INSERT INTO public.leads (organization_id, phone, status) VALUES ('${o.id}', '${to}', 'do_not_contact');`,
    ],
    [
      "a do-not-contact lead typed locally",
      (o: Org, to: string) =>
        `INSERT INTO public.leads (organization_id, phone, status) VALUES ('${o.id}', '0${to.slice(3, 8)} ${to.slice(8)}', 'do_not_contact');`,
    ],
  ] as const) {
    test(`${what}: nothing is reserved`, (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      const to = destination();
      rows(entry(org, to));
      const r = run(admitSql(org).replace(/'\+9198765\d{5}'/, `'${to}'`));
      assert.match(r.stderr, /CUSTOMER_NOT_ELIGIBLE: opted_out/);
      assert.equal(calls(org), 0);
    });
    test(`${what} recorded after the reservation: the dial is refused`, (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      const call = reserve(org);
      const to = one(`SELECT destination_number FROM public.call_logs WHERE id = '${call}';`);
      rows(entry(org, to));
      refusedAs(call, "opted_out");
    });
  }

  test("another customer's opt-out for the same number changes nothing", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    const to = one(`SELECT destination_number FROM public.call_logs WHERE id = '${call}';`);
    rows(
      `INSERT INTO public.contacts (organization_id, phone, opted_out) VALUES ('${newOrg().id}', '${to}', true);`,
    );
    assert.equal(authorize(call).result, "authorized");
  });

  test("a call with no destination is refused", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    rows(`UPDATE public.call_logs SET destination_number = NULL WHERE id = '${call}';`);
    refusedAs(call, "destination_unknown");
  });

  for (const [at, hour] of [
    ["21:00 India time", "2026-11-19T15:30:00Z"],
    ["08:59 India time", "2026-11-19T03:29:00Z"],
  ] as const)
    test(`${at}: refused although it was reserved in hours`, (t) => {
      if (!ready(t)) return;
      const call = reserve(newOrg());
      const clock = (iso: string) =>
        execSql!(
          `CREATE OR REPLACE FUNCTION public.outbound_admission_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT '${iso}'::timestamptz $$;`,
        );
      clock(hour);
      try {
        refusedAs(call, "outside_calling_hours");
      } finally {
        clock("2026-11-19T05:30:00Z");
      }
    });

  test("an old reservation cannot be authorized", (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const call = reserve(org);
    rows(
      `UPDATE public.call_logs SET started_at = now() - interval '6 minutes' WHERE id = '${call}';`,
    );
    refusedAs(call, "reservation_expired");
    rows(
      `UPDATE public.call_logs SET started_at = now() - interval '4 minutes' WHERE id = '${call}';`,
    );
    assert.equal(authorize(call).result, "authorized");
  });

  test("a running campaign's claimed contact is authorized", (t) => {
    if (!ready(t)) return;
    assert.equal(authorize(campaignCall(newOrg()).call).result, "authorized");
  });

  for (const [what, change] of [
    [
      "paused",
      (c: ReturnType<typeof campaignCall>) =>
        `UPDATE public.campaigns SET status = 'paused' WHERE id = '${c.campaign}';`,
    ],
    [
      "cancelled",
      (c: ReturnType<typeof campaignCall>) =>
        `UPDATE public.campaigns SET status = 'cancelled' WHERE id = '${c.campaign}';`,
    ],
    [
      "Sarvam-paced",
      (c: ReturnType<typeof campaignCall>) =>
        `UPDATE public.campaigns SET dispatch_mode = 'sarvam_campaign' WHERE id = '${c.campaign}';`,
    ],
    [
      "claimed for another call",
      (c: ReturnType<typeof campaignCall>) =>
        `UPDATE public.campaign_contacts SET current_call_id = gen_random_uuid() WHERE id = '${c.enrolment}';`,
    ],
    [
      "given back",
      (c: ReturnType<typeof campaignCall>) =>
        `UPDATE public.campaign_contacts SET status = 'pending', current_call_id = NULL WHERE id = '${c.enrolment}';`,
    ],
  ] as const)
    test(`a campaign call whose campaign or claim is ${what}: refused`, (t) => {
      if (!ready(t)) return;
      const c = campaignCall(newOrg());
      rows(change(c));
      refusedAs(c.call, "campaign_not_active");
    });

  test("a campaign contact opted out under another number is refused", (t) => {
    if (!ready(t)) return;
    const c = campaignCall(newOrg());
    rows(
      `UPDATE public.contacts SET phone = '+919800000077', opted_out = true WHERE id = '${c.contact}';`,
    );
    refusedAs(c.call, "opted_out");
  });

  for (const [what, first] of [
    [
      "an opt-out",
      (o: Org, to: string) =>
        `INSERT INTO public.contacts (organization_id, phone, opted_out) VALUES ('${o.id}', '${to}', true);`,
    ],
    [
      "a do-not-contact lead",
      (o: Org, to: string) =>
        `INSERT INTO public.leads (organization_id, phone, status) VALUES ('${o.id}', '${to}', 'do_not_contact');`,
    ],
  ] as const)
    test(`${what} being saved: a concurrent authorization waits for it and is refused`, async (t) => {
      if (!ready(t)) return;
      const org = newOrg();
      const call = reserve(org);
      const to = one(`SELECT destination_number FROM public.call_logs WHERE id = '${call}';`);
      const r = await race(first(org, to), `SELECT public.authorize_outbound_dial('${call}');`);
      assert.match(r.b.stdout, /opted_out/);
      assert.ok(r.b.ms >= 1000, `it waited (${r.b.ms} ms)`);
    });

  test("the helpers are not callable by members; only the reversal is", (t) => {
    if (!ready(t)) return;
    for (const sig of [
      "outbound_admin_paused(uuid)",
      "outbound_destination_suppressed(uuid, text)",
      "apply_call_opt_out(uuid, text)",
      "call_result_says_opt_out(jsonb)",
    ])
      for (const role of ["anon", "authenticated", "service_role"])
        assert.equal(
          one(`SELECT has_function_privilege('${role}', 'public.${sig}', 'EXECUTE')::text;`),
          "false",
          `${role} ${sig}`,
        );
    const may = (role: string) =>
      one(
        `SELECT has_function_privilege('${role}', 'public.reverse_lead_opt_out(uuid, uuid, text)', 'EXECUTE')::text;`,
      );
    assert.deepEqual(
      [may("anon"), may("service_role"), may("authenticated")],
      ["false", "false", "true"],
    );
  });
});

describe("concurrent writers (F1, F2, F6)", () => {
  const admitTo = (org: Org, to: string) =>
    `SELECT public.admit_single_outbound_call('${org.id}', '${org.number}', '${to}', '+917900000001', 'k_${randomUUID().replace(/-/g, "")}', 3, 30, 100, 2);`;
  /** An inbound call already on record; the returned write is the agent recording the opt-out. */
  function spoken(org: Org, caller: string, auth = integration(org)) {
    const call = interaction();
    rows(inboundSql(org, call, caller));
    return outcomeSql(org, auth, call, { opted_out: true });
  }

  test("two calls from one caller opting out at the same moment: one entry, neither fails", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const caller = destination();
    const auth = integration(org);
    const r = await race(spoken(org, caller, auth), spoken(org, caller, auth));
    assert.deepEqual([r.a.status, r.b.status], [0, 0], `${r.a.stderr}${r.b.stderr}`);
    assert.equal(
      one(
        `SELECT count(*) FROM public.contacts WHERE organization_id = '${org.id}' AND opted_out;`,
      ),
      "1",
    );
    assert.equal(optOutAudits(org), 2);
  });

  test("the opt-out first: a reservation of that number waits and reserves nothing", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const caller = destination();
    const r = await race(spoken(org, caller), admitTo(org, caller));
    assert.equal(r.a.status, 0, r.a.stderr);
    assert.match(r.b.stderr, /opted_out/);
    assert.ok(r.b.ms >= 1000, `it waited (${r.b.ms} ms)`);
  });

  test("the reservation first: the opt-out waits without deadlock, and the dial is refused", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const caller = destination();
    const write = spoken(org, caller);
    const r = await race(admitTo(org, caller), write);
    assert.deepEqual([r.a.status, r.b.status], [0, 0], `${r.a.stderr}${r.b.stderr}`);
    const call = one(
      `SELECT id FROM public.call_logs WHERE organization_id = '${org.id}' AND direction = 'outbound';`,
    );
    assert.equal(authorize(call).reason, "opted_out");
  });

  test("an opt-out on a call and the dial authorization: whichever comes second waits", async (t) => {
    if (!ready(t)) return;
    for (const first of ["opt-out", "authorization"] as const) {
      const org = newOrg();
      const caller = destination();
      const own = spoken(org, caller);
      // Reserved before the opt-out is written.
      const call = (JSON.parse(one(admitTo(org, caller))) as { call_id: string }).call_id;
      const dial = `SELECT public.authorize_outbound_dial('${call}');`;
      const r = await race(
        ...((first === "opt-out" ? [own, dial] : [dial, own]) as [string, string]),
      );
      assert.deepEqual([r.a.status, r.b.status], [0, 0], `${r.a.stderr}${r.b.stderr}`);
      assert.ok(r.b.ms >= 1000, `${first} first: the second waited (${r.b.ms} ms)`);
      if (first === "opt-out") assert.match(r.b.stdout, /opted_out/);
      else assert.notEqual(authorizedAt(call), "");
      assert.equal(suppressed(org, caller), "true");
    }
  });

  test("an opt-out on a call while that contact is being opted out: no deadlock", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const caller = destination();
    rows(`INSERT INTO public.contacts (organization_id, phone) VALUES ('${org.id}', '${caller}');`);
    const mine = `organization_id = '${org.id}' AND phone = '${caller}'`;
    // As the application's update takes them: the contact row, then (by trigger) the customer.
    const r = await race(
      `SELECT 1 FROM public.contacts WHERE ${mine} FOR NO KEY UPDATE;
       SELECT pg_sleep(1.5);
       UPDATE public.contacts SET opted_out = true, opted_out_at = now() WHERE ${mine};`,
      spoken(org, caller),
    );
    assert.deepEqual([r.a.status, r.b.status], [0, 0], `${r.a.stderr}${r.b.stderr}`);
    assert.equal(suppressed(org, caller), "true");
  });

  test("two reversals at the same moment: one change, one audit row", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const lead = randomUUID();
    rows(`INSERT INTO public.leads (id, organization_id, phone, status)
      VALUES ('${lead}', '${org.id}', '${destination()}', 'do_not_contact');`);
    const reverse = (who: string) =>
      `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${who}', false);
       SELECT public.reverse_lead_opt_out('${lead}', '${org.id}', 'asked to hear from us');`;
    const r = await race(reverse(member(org, "owner")), reverse(member(org, "admin")));
    assert.deepEqual([r.a.status, r.b.status], [0, 0], `${r.a.stderr}${r.b.stderr}`);
    assert.equal(one(`SELECT count(*) FROM public.audit_logs WHERE entity_id = '${lead}';`), "1");
  });

  test("a lead being marked do-not-contact: a concurrent delete waits and is refused", async (t) => {
    if (!ready(t)) return;
    const org = newOrg();
    const lead = randomUUID();
    rows(
      `INSERT INTO public.leads (id, organization_id, phone) VALUES ('${lead}', '${org.id}', '${destination()}');`,
    );
    const r = await race(
      `UPDATE public.leads SET status = 'do_not_contact' WHERE id = '${lead}';`,
      `DELETE FROM public.leads WHERE id = '${lead}';`,
    );
    assert.equal(r.a.status, 0, r.a.stderr);
    assert.match(r.b.stderr, /do-not-contact/);
  });
});

describe("a two-contact campaign test through the real admission and final check", () => {
  /** A running, reviewed campaign with two contacts, as the application leaves it. */
  function twoContacts(org: Org) {
    // Earlier tests leave calls open; free the platform's shared call slots.
    rows(`UPDATE public.call_logs SET status = 'completed' WHERE status = 'initiated';`);
    const campaign = randomUUID();
    rows(`INSERT INTO public.campaigns (id, organization_id, name, status, phone_number_id, agent_config_id,
        context, context_version, context_reviewed_at)
      SELECT '${campaign}', '${org.id}', 'Reminder', 'running', '${org.number}', id, '{}'::jsonb, 1, now()
        FROM public.agent_configs WHERE organization_id = '${org.id}';`);
    const people = [destination(), destination()].map((phone) => {
      const contact = randomUUID();
      const enrolment = randomUUID();
      rows(`INSERT INTO public.contacts (id, organization_id, phone) VALUES ('${contact}', '${org.id}', '${phone}');
        INSERT INTO public.campaign_contacts (id, campaign_id, organization_id, contact_id)
          VALUES ('${enrolment}', '${campaign}', '${org.id}', '${contact}');`);
      return { phone, contact, enrolment };
    });
    return { org, campaign, people };
  }
  type Test = ReturnType<typeof twoContacts>;
  /** The dispatcher's two steps before the final check: claim the contact, then admission. */
  function admit(t: Test, i: number) {
    const call = randomUUID();
    const { enrolment, phone } = t.people[i]!;
    rows(`UPDATE public.campaign_contacts SET status = 'calling', attempts = 1, current_call_id = '${call}'
       WHERE id = '${enrolment}';`);
    const r =
      run(`SELECT public.admit_campaign_outbound_call('${t.campaign}', '${enrolment}', '${call}',
      '${phone}', 0, 5,
      (SELECT context_reviewed_at FROM public.campaigns WHERE id = '${t.campaign}'), '', '');`);
    const text = `${r.stdout}\n${r.stderr}`;
    return { call, admitted: /"result": ?"admitted"/.test(text), text };
  }

  test("both contacts are admitted and authorized, once each", (t) => {
    if (!ready(t)) return;
    const test_ = twoContacts(newOrg());
    for (const i of [0, 1]) {
      const a = admit(test_, i);
      assert.ok(a.admitted, a.text);
      assert.equal(authorize(a.call).result, "authorized");
      assert.equal(authorize(a.call).reason, "call_not_open", "never twice");
    }
    assert.equal(calls(test_.org), 2);
  });

  const blockers: [string, (t: Test) => string, RegExp, "both" | "first"][] = [
    ["the customer is on an admin pause", (t) => hold(t.org, PAUSE), /admin_paused/, "both"],
    [
      "one contact has opted out",
      (t) =>
        `UPDATE public.contacts SET opted_out = true, opted_out_at = now() WHERE id = '${t.people[0]!.contact}';`,
      /opted_out/,
      "first",
    ],
    [
      "one number is a do-not-contact lead, typed without +91",
      (t) =>
        `INSERT INTO public.leads (organization_id, phone, status)
           VALUES ('${t.org.id}', '0${t.people[0]!.phone.slice(3)}', 'do_not_contact');`,
      /opted_out/,
      "first",
    ],
  ];
  for (const [what, block, why, who] of blockers) {
    test(`${what}: refused at reservation`, (t) => {
      if (!ready(t)) return;
      const test_ = twoContacts(newOrg());
      rows(block(test_));
      const first = admit(test_, 0);
      assert.equal(first.admitted, false);
      assert.match(first.text, why);
      const second = admit(test_, 1);
      assert.equal(second.admitted, who === "first", second.text);
      if (second.admitted) assert.equal(authorize(second.call).result, "authorized");
    });

    test(`${what} after the reservation: the dial is refused`, (t) => {
      if (!ready(t)) return;
      const test_ = twoContacts(newOrg());
      const a = admit(test_, 0);
      assert.ok(a.admitted, a.text);
      rows(block(test_));
      assert.match(JSON.stringify(authorize(a.call)), why);
      assert.equal(authorizedAt(a.call), "");
    });
  }

  test("the campaign is paused after the reservation: the dial is refused", (t) => {
    if (!ready(t)) return;
    const test_ = twoContacts(newOrg());
    const a = admit(test_, 0);
    assert.ok(a.admitted, a.text);
    rows(`UPDATE public.campaigns SET status = 'paused' WHERE id = '${test_.campaign}';`);
    assert.equal(authorize(a.call).reason, "campaign_not_active");
  });
});
