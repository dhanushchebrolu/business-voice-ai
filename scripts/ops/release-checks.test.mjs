// Every way the release preflight audit got a tampered release accepted, and its relatives.
// Each case is refused twice: by the manifest, and (with the manifest rewritten to match the
// tampering) by the check of what the file means. Tampering happens on copies only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codeProblems } from "./release-code.mjs";
import { fallbackSourceProblems } from "./release-fallbacks.mjs";
import { append, release, ROOT, swap } from "./release-fixture.mjs";
import { MANIFEST, manifestProblems } from "./release-manifest.mjs";
import {
  fallbackRunProblems,
  SAFETY_TESTS,
  safetyTestProblems,
  staticProblems,
} from "./release-preflight.mjs";
import { gateProblems, PENDING, SQL_FILES, sqlProblems, sqlStatements } from "./release-sql.mjs";

const text = (problems) => problems.join("\n");
/** Refused without, and with, a manifest rewritten to match. */
function refused(edits, check, why) {
  assert.match(text(manifestProblems(release(edits))), /protected file\(s\)/, "manifest");
  assert.match(text(check(release(edits, { repin: true }))), why);
}

test("the legitimate release passes every check", () => {
  const repo = release();
  assert.deepEqual(staticProblems(repo), []);
  assert.deepEqual(gateProblems(repo), []);
});

describe("the manifest", () => {
  const any = "src/lib/phone-number.ts";
  test("is refused when missing or unreadable", () => {
    for (const edit of [null, "{", "{}"])
      assert.match(text(manifestProblems(release({ [MANIFEST]: edit }))), /no release manifest/);
  });
  test("refuses a changed, added or removed protected file", () => {
    const of = (edits) => text(manifestProblems(release(edits)));
    assert.match(of({ [any]: append("// x") }), /changed since/);
    assert.match(of({ "src/lib/extra.ts": "export {}" }), /added since/);
    assert.match(of({ [any]: null }), /removed since/);
    assert.match(of({ "wrangler.json": append(" ") }), /changed since/);
    assert.match(of({ "fallback/safe-mode/more.mjs": "export {}" }), /added since/);
  });
  test("does not depend on line endings", () => {
    assert.deepEqual(manifestProblems(release({ [any]: (t) => t.replaceAll("\n", "\r\n") })), []);
  });
});

describe("SQL is split into statements as PostgreSQL reads it", () => {
  test("comments disappear, strings and dollar bodies keep their content", () => {
    assert.deepEqual(sqlStatements("a; -- b;\n/* c; /* d */ ; */ e 'f;--g' ; \"h;i\";"), [
      "a",
      "e 'f;--g'",
      '"h;i"',
    ]);
    assert.deepEqual(sqlStatements("DO $x$ BEGIN\n  -- gone\n  y;\nEND $x$; z"), [
      "DO $x$BEGIN y; END$x$",
      "z",
    ]);
    assert.deepEqual(sqlStatements("SELECT E'a\\';b', 'it''s;', $1;"), [
      "SELECT E'a\\';b', 'it''s;', $1",
    ]);
  });
  test("an unfinished quote or comment is an error, not a shorter script", () => {
    for (const sql of ["'a", '"a', "/* a", "$q$ a"])
      assert.throws(() => sqlStatements(sql), /unterminated/);
  });
});

const M = {
  tokens: "supabase/migrations/20261208090000_operator_bridge_token_scope.sql",
  save: "supabase/migrations/20261209090000_business_setup_save.sql",
  closed: "supabase/migrations/20261209100000_closed_customer_outbound_guards.sql",
  guard: "supabase/migrations/20261210090000_business_setup_guard.sql",
};
const gate = (kind, v) => `docs/gate-outbound-${kind}-${v}.sql`;
const EXEC = gate("execute", "20261209100000");
const UNDOCUMENTED = /SQL that is not documented/;
const GONE =
  /documented SQL is missing or changed|SQL that is not documented|repeated or out of order/;

describe("migration gate integrity", () => {
  for (const path of SQL_FILES)
    test(`${path}: missing, replaced or added to is refused`, () => {
      refused({ [path]: null }, sqlProblems, /is missing/);
      refused({ [path]: "SELECT 1;\n" }, sqlProblems, UNDOCUMENTED);
      refused({ [path]: append("DELETE FROM public.organizations;") }, sqlProblems, UNDOCUMENTED);
    });

  test("an unexpected gate, rollback or migration file is refused", () => {
    for (const path of [
      "docs/gate-outbound-execute-20261211090000.sql",
      "docs/gate-outbound-cleanup-20261212090000.sql",
      "docs/production-rollback-20261212090000-second.sql",
    ])
      refused({ [path]: "SELECT 1;" }, sqlProblems, /unexpected release SQL file/);
    refused(
      { "supabase/migrations/20261211090000_more.sql": "SELECT 1;" },
      sqlProblems,
      /pending migrations are/,
    );
    refused(
      { "supabase/migrations/20261208500000_between.sql": "SELECT 1;" },
      sqlProblems,
      /pending migrations are/,
    );
  });

  test("a gate that starts from another point in the history is refused", () => {
    refused(
      {
        [EXEC]: swap(
          "IS DISTINCT FROM '20261209090000' THEN",
          "IS DISTINCT FROM '20261208090000' THEN",
        ),
      },
      sqlProblems,
      /migration history guard is missing or weakened/,
    );
  });

  test("a gate left stale by a changed migration, rollback or generator is refused", () => {
    const stale = (edits) => text(gateProblems(release(edits, { repin: true })));
    assert.match(stale({ [M.closed]: append("-- note") }), /execute-20261209100000.*generator/);
    assert.match(stale({ [gate("verify", PENDING[0])]: append("-- note") }), /generator/);
    assert.match(
      stale({
        "scripts/build-gate-outbound-package.mjs": swap(
          "SET LOCAL lock_timeout = '5s';",
          "SET LOCAL lock_timeout = '50s';",
        ),
      }),
      /is not what the generator writes/,
    );
    assert.match(
      stale({ "scripts/build-gate-outbound-package.mjs": null }),
      /cannot be regenerated/,
    );
    assert.match(
      stale({ "scripts/build-gate-outbound-package.mjs": "process.exit(3)" }),
      /generator fails/,
    );
  });

  test("migrations that must never be reversed keep their rollback protections", () => {
    const undo = "docs/production-rollback-20261209090000-business-setup-save.sql";
    refused(
      { [undo]: swap("RAISE EXCEPTION 'ROLLBACK_REFUSED", "RAISE NOTICE 'ROLLBACK_REFUSED") },
      sqlProblems,
      GONE,
    );
    for (const v of PENDING)
      refused(
        {
          [gate("rollback", v)]: swap(
            `IS DISTINCT FROM 'ROLL BACK ${v}'`,
            `IS DISTINCT FROM 'ROLL BACK ${v}' AND false`,
          ),
        },
        sqlProblems,
        /operator approval guard is missing or weakened/,
      );
  });
});

describe("dangerous SQL tampering", () => {
  const cases = [
    ["a DELETE", M.tokens, append("DELETE FROM public.operator_bridge_tokens;")],
    ["a DROP", M.save, append("DROP TABLE public.businesses CASCADE;")],
    ["a privilege granted", M.closed, append("GRANT ALL ON public.call_logs TO anon;")],
    [
      "a privilege no longer revoked",
      M.closed,
      swap(
        "REVOKE ALL ON FUNCTION public.authorize_outbound_dial(uuid) FROM PUBLIC, anon, authenticated;",
        "",
      ),
    ],
    [
      "a disabled trigger",
      M.closed,
      append("ALTER TABLE public.call_logs DISABLE TRIGGER trg_call_logs_outbound_eligibility;"),
    ],
    [
      "a trigger commented out",
      M.closed,
      (t) =>
        swap(
          "CREATE TRIGGER trg_phone_numbers_closed_customer",
          "/* CREATE TRIGGER trg_phone_numbers_closed_customer",
        )(t).replace(
          "guard_closed_customer_number();\n\nREVOKE",
          "guard_closed_customer_number(); */\n\nREVOKE",
        ),
    ],
    [
      "a weakened constraint",
      M.tokens,
      swap("CHECK (agent_role IN ('inbound', 'outbound'))", "CHECK (true)"),
    ],
    [
      "a removed authorization check",
      M.closed,
      swap(
        "IF lifecycle IN ('suspended', 'cancelled', 'archived') THEN\n    RETURN 'customer_closed';",
        "IF false THEN\n    RETURN 'customer_closed';",
      ),
    ],
    [
      "a commented-out check inside a function",
      M.closed,
      swap("    reason := 'outbound_paused';", "    -- reason := 'outbound_paused';\n    NULL;"),
    ],
    [
      "a removed member check",
      M.save,
      swap("IF NOT public.is_org_member(_org) THEN", "IF false THEN"),
    ],
    [
      "an extra statement hidden after a comment mark in a string",
      M.guard,
      append("SELECT '--'; TRUNCATE public.businesses;"),
    ],
    ["statements repeated", M.guard, (t) => `${t}\n${t}`],
  ];
  for (const [what, path, edit] of cases)
    test(`${what} is refused in a migration`, () => refused({ [path]: edit }, sqlProblems, GONE));

  test("the same in the gate that would run it is refused", () => {
    for (const edit of [
      swap("\nDO $check$", "\nDELETE FROM public.organizations;\nDO $check$"),
      swap("\nDO $check$", "\nALTER TABLE public.phone_numbers DISABLE TRIGGER ALL;\nDO $check$"),
      swap(
        "GRANT EXECUTE ON FUNCTION public.authorize_outbound_dial(uuid) TO service_role;",
        "GRANT EXECUTE ON FUNCTION public.authorize_outbound_dial(uuid) TO anon;",
      ),
      swap("RAISE EXCEPTION 'GATE_20261209100000_CHECK: existing", "RAISE NOTICE 'x: existing"),
    ])
      refused({ [EXEC]: edit }, sqlProblems, GONE);
  });

  test("the documented list itself cannot be removed", () => {
    const list = "scripts/ops/release-sql.json";
    for (const edit of [null, "{"]) refused({ [list]: edit }, sqlProblems, /cannot be read/);
    refused({ [list]: "{}" }, sqlProblems, /no documented statements/);
  });
});

describe("database and approval guards (checked even with the documented list rewritten)", () => {
  const EMPTY = "SELECT set_config('gate_outbound.operator_approval', '', true);";
  for (const kind of ["execute", "rollback"])
    for (const v of PENDING) {
      const path = gate(kind, v);
      test(`${path}: a weakened guard or approval is refused`, () => {
        const refuse = (edit, why) => refused({ [path]: edit }, sqlProblems, why);
        refuse(swap("'7678069749886157684'", "'0'"), /database identity guard/);
        refuse(
          swap("  IF current_database() IS DISTINCT", "  -- IF current_database() IS DISTINCT"),
          GONE,
        );
        refuse(
          swap(EMPTY, `${EMPTY}\nSELECT set_config('gate_outbound.operator_approval', 'x', true);`),
          /only on its empty line|exactly one approval line/,
        );
        refuse(swap(EMPTY, `${EMPTY}\n${EMPTY}`), /exactly one approval line/);
        refuse(
          swap("operator_approval', '', true)", "operator_approval', 'APPLY', true)"),
          /exactly one approval line/,
        );
        refuse(swap(EMPTY, ""), /exactly one approval line/);
        refuse(
          swap(
            "current_setting('gate_outbound.operator_approval', true) IS",
            "coalesce(current_setting('gate_outbound.operator_approval', true), 'x') IS",
          ),
          /operator approval guard/,
        );
        refuse(
          swap(
            EMPTY,
            `${EMPTY}\nSELECT set_config('gate_outbound.' || 'operator_approval', 'x', true);`,
          ),
          /sets a setting other than/,
        );
        refuse(swap("_NOT_APPROVED", "_FINE"), /operator approval guard/);
        refuse(swap(EMPTY, `SET gate_outbound.operator_approval = 'x';\n${EMPTY}`), /approval/);
      });
    }

  test("an approval set by a migration or rollback file is refused", () => {
    refused(
      { [M.tokens]: append("ALTER DATABASE postgres SET gate_outbound.operator_approval = 'x';") },
      sqlProblems,
      /sets or reads a gate approval/,
    );
  });

  test("anything run before the guard is refused", () => {
    refused(
      { [EXEC]: swap("\nDO $guard$", "\nSELECT 1;\nDO $guard$") },
      sqlProblems,
      /must come before anything else/,
    );
  });

  test("a verification script that could write is refused", () => {
    const path = gate("verify", "20261209100000");
    refused(
      { [path]: swap("begin transaction read only;", "begin;") },
      sqlProblems,
      /not a read-only verification/,
    );
    refused({ [path]: swap("rollback;", "commit;") }, sqlProblems, /not a read-only/);
    refused({ [path]: null }, sqlProblems, /is missing/);
  });
});

const L = "src/lib";
const SINGLE = `${L}/sarvam-outbound-call.server.ts`;
const CAMPAIGN = `${L}/campaign-dispatch.server.ts`;
const SESSIONS = `${L}/voice-agent/sessions.server.ts`;
const HANDLERS = `${L}/jobs/handlers.server.ts`;
const CRON = "src/routes/api/public/cron/dispatch-campaigns.ts";
const GUARD = `${L}/sarvam-resume-guard.server.ts`;
const ASSIGN = `${L}/phone-number-assignment.server.ts`;
const MISSING = /missing|appears|not the reviewed|must come from/;
const CHANGED = /the safeguard is missing or changed/;

describe("outbound authorization before every dial", () => {
  const dials = [
    [SINGLE, "!(await authorizeOutboundDial(supabaseAdmin, call.id))"],
    [CAMPAIGN, "!(await authorizeOutboundDial(supabaseAdmin, call.id))"],
    [SESSIONS, "!(await authorizeOutboundDial(deps.db as never, call.id))"],
  ];
  for (const [path, check] of dials)
    describe(path, () => {
      test("commented out, with the old words left behind: refused", () =>
        refused({ [path]: swap(check, `false /* ${check} */`) }, codeProblems, CHANGED));
      test("removed: refused", () =>
        refused({ [path]: swap(check, "false") }, codeProblems, CHANGED));
      test("file missing or replaced by its words in comments: refused", () => {
        refused({ [path]: null }, codeProblems, MISSING);
        refused(
          { [path]: (t) => `/*\n${t.replaceAll("*/", "* /")}\n*/\nexport {};\n` },
          codeProblems,
          MISSING,
        );
      });
      test("replaced by a local stand-in: refused", () =>
        refused(
          { [path]: append("async function authorizeOutboundDial() { return true; }") },
          codeProblems,
          /authorizeOutboundDial must come from/,
        ));
      test("the shared safeguard weakened behind it: refused", () =>
        refused(
          {
            [`${L}/outbound-eligibility.server.ts`]: swap(
              'return !error && (data as { result?: string } | null)?.result === "authorized";',
              "return true;",
            ),
          },
          codeProblems,
          /authorizeOutboundDial is not the reviewed one/,
        ));
    });

  test("kept as dead code, or made conditional: refused", () => {
    const FIRST = "    // The customer's status, read again before dialling";
    const AFTER = "    const callerNumber = admission.caller_number;";
    const around = (open, close) => (t) =>
      swap(AFTER, `${close}\n${AFTER}`)(swap(FIRST, `${open}\n${FIRST}`)(t));
    for (const edit of [
      around("    if (false) {", "    }"),
      around("    async function unused() { for (;;) {", "    } }"),
    ])
      refused(
        { [CAMPAIGN]: edit },
        codeProblems,
        /can be skipped|reached without|missing or changed/,
      );
    // An early way out in front of the checks.
    refused({ [CAMPAIGN]: around("    break;", "") }, codeProblems, /can be skipped/);
    refused(
      {
        [SESSIONS]: swap(
          "  const cutoff = new Date(nowMs - OUTBOUND_CLAIM_TTL_SECONDS",
          "  if (p.jobId) return ok();\n  const cutoff = new Date(nowMs - OUTBOUND_CLAIM_TTL_SECONDS",
        ),
      },
      codeProblems,
      /reached without the safeguard/,
    );
  });

  test("a safeguard put under another condition is refused", () => {
    for (const [from, to] of [
      ["if (params.enabled) {", "if (params.enabled && before.id) {"],
      ["if (before.organization_id) {", "if (before.organization_id === before.id) {"],
    ])
      refused({ [ASSIGN]: swap(from, to) }, codeProblems, /can be skipped/);
  });

  test("another way to report a claim as won is refused", () =>
    refused(
      {
        [SESSIONS]: swap("  // Lost the race", "  if (p.jobId) return ok();\n  // Lost the race"),
      },
      codeProblems,
      /"ok\(\)" occurs 4 times/,
    ));

  test("a second way to dial is refused wherever it is added", () => {
    const dial = "export const go = (a: any) => a.createInstantOutbound({});";
    refused({ [`${L}/dial-again.server.ts`]: dial }, codeProblems, /createInstantOutbound appears/);
    refused(
      {
        [`${L}/dial-by-name.server.ts`]:
          'export const go = (a: any) => a["createInstantOutbound"]({});',
      },
      codeProblems,
      /createInstantOutbound appears/,
    );
    refused(
      {
        [SINGLE]: swap(
          "  const closedNow = await customerClosedForCalls(",
          "  if (params.now) await adapter.createInstantOutbound({} as never);\n  const closedNow = await customerClosedForCalls(",
        ),
      },
      codeProblems,
      /reached without the safeguard/,
    );
    refused(
      {
        [`${L}/raw.server.ts`]:
          'import { createInstantOutbound as go } from "./telephony/sarvam-api-client.server.ts";\nexport { go };',
      },
      codeProblems,
      /only through the adapter/,
    );
    refused(
      { [`${L}/uses-helper.server.ts`]: 'import "./provisioning-test-world.test-helper.ts";' },
      codeProblems,
      /production code imports/,
    );
  });

  test("the voice agent dials only what was claimed", () => {
    const call = "services/voice-agent/src/agent/call.ts";
    refused(
      { [call]: swap("return { ok: false, reason, owned: false };", "claimed = {} as never;") },
      codeProblems,
      CHANGED,
    );
    refused(
      {
        "services/voice-agent/src/worker.ts": swap(
          "claim: (q) => claimOutbound(client, q),",
          "claim: async () => ({}) as never,",
        ),
      },
      codeProblems,
      CHANGED,
    );
  });
});

describe("closed customers", () => {
  test("cannot dial: the closed check removed from a dial path is refused", () => {
    refused({ [SINGLE]: swap(": closedNow || !(await", ": !(await") }, codeProblems, CHANGED);
    refused(
      {
        [CAMPAIGN]: swap(
          "if (await customerClosedForCalls(supabaseAdmin, campaign.organization_id)) {",
          "if (false) {",
        ),
      },
      codeProblems,
      CHANGED,
    );
    refused(
      {
        [`${L}/outbound-eligibility.server.ts`]: swap(
          "closedCustomerReason(db, organizationId).then(Boolean, () => true)",
          "Promise.resolve(false)",
        ),
      },
      codeProblems,
      /customerClosedForCalls is not the reviewed one/,
    );
  });

  test("stay closed under the billing bypass", () =>
    refused(
      { [`${L}/feature-gate.server.ts`]: swap('.catch(() => "unchecked")', ".catch(() => null)") },
      codeProblems,
      /checkFeatureAccess is not the reviewed one/,
    ));

  test("number ownership is still checked", () => {
    for (const check of [
      "if (await findOtherE164Holder(supabaseAdmin, before.e164, before.id))\n    throw new Error(NUMBER_HELD_MESSAGE);",
      "if (await findOtherE164Holder(supabaseAdmin, number.e164, number.id))",
    ])
      refused(
        {
          [ASSIGN]: swap(
            check,
            check.replace("await findOtherE164Holder", "false && findOtherE164Holder"),
          ),
        },
        codeProblems,
        CHANGED,
      );
    refused(
      { [ASSIGN]: swap("if ((number.organization_id ?? null) !== expectedOrgId)", "if (false)") },
      codeProblems,
      /withOwnedNumber is not the reviewed one/,
    );
  });

  test("get no number: assignment, activation, switches and hold removal", () => {
    for (const message of [
      "if (closed) throw new Error(`The number was not assigned: ${closed}.`);",
      "if (closedNow) throw new Error(`The number was not assigned: ${closedNow}.`);",
      "if (closed) throw new Error(`The number was not activated: ${closed}.`);",
      "if (closed) throw new Error(`Calling was not switched on: ${closed}.`);",
      "if (closed) throw new Error(`The hold was not removed: ${closed}.`);",
    ]) {
      refused({ [ASSIGN]: swap(message, `// ${message}`) }, codeProblems, CHANGED);
    }
    refused(
      { [ASSIGN]: swap('if (before.status === "suspended")', "if (false)") },
      codeProblems,
      CHANGED,
    );
    refused(
      { [ASSIGN]: swap("if (holdOf(before.metadata)) throw", "if (false) throw") },
      codeProblems,
      CHANGED,
    );
  });
});

describe("campaign dispatch cannot pass the gates", () => {
  const body = 'return process.env["CAMPAIGN_DISPATCH_ENABLED"]?.trim().toLowerCase() === "true";';
  test("switched on by default, the old line left in a comment: refused", () =>
    refused(
      { [HANDLERS]: swap(body, `return true; // ${body}`) },
      codeProblems,
      /campaignDispatchEnabled is not the reviewed one/,
    ));
  test("the switch removed or the file missing: refused", () => {
    refused({ [HANDLERS]: swap(body, "return true;") }, codeProblems, /not the reviewed one/);
    refused({ [HANDLERS]: null }, codeProblems, /is missing/);
    refused(
      { [HANDLERS]: swap('if (!campaignDispatchEnabled()) return { skipped: "disabled" };', "") },
      codeProblems,
      CHANGED,
    );
    refused(
      { [CRON]: swap("if (!campaignDispatchEnabled()) {", "if (false) {") },
      codeProblems,
      CHANGED,
    );
    refused(
      { [`${L}/also.server.ts`]: "export const go = (d: any) => d.dispatchDueCampaigns();" },
      codeProblems,
      /dispatchDueCampaigns appears/,
    );
  });
});

describe("holds, resumes and deployment creation", () => {
  test("an ignored hold, an unchecked resume or an unchecked creation is refused", () => {
    refused(
      { [GUARD]: swap("? `${what} is on an admin pause`", "? null") },
      codeProblems,
      /answerBlocker is not the reviewed one/,
    );
    refused(
      { [GUARD]: swap("  await revokeIfNotAllowed(admin, line);\n  lock", "  lock") },
      codeProblems,
      /resumeGuarded is not the reviewed one/,
    );
    refused(
      { [GUARD]: append("resumeGuarded = async () => {};") },
      codeProblems,
      /resumeGuarded must be defined exactly once and never replaced/,
    );
    refused({ [GUARD]: null }, codeProblems, /sarvam-resume-guard.server.ts is missing/);
    refused(
      {
        [`${L}/wake.server.ts`]:
          'export const wake = (a: any) => a.setDeploymentStatus("d", "resume");',
      },
      codeProblems,
      /resumed outside resumeGuarded/,
    );
    refused(
      {
        [`${L}/wake.server.ts`]:
          'export const wake = (a: any, x: any) => a.setDeploymentStatus("d", x);',
      },
      codeProblems,
      /cannot be checked/,
    );
    refused(
      { [`${L}/wake.server.ts`]: "export const wake = (a: any) => a.setDeploymentStatus.bind(a);" },
      codeProblems,
      /passed around/,
    );
    const inbound = `${L}/sarvam-inbound-deployment.server.ts`;
    for (const call of [
      'await recordAndCheck(made(created.deploymentId, "created"));',
      'await recordAndCheck(made(match!.deploymentId, "adopted"));',
      "await stopLostCreation(err);",
    ])
      refused({ [inbound]: swap(call, `// ${call}`) }, codeProblems, CHANGED);
    refused(
      { [inbound]: swap("await resumeGuarded(supabaseAdmin, lock, line, async () => {});", "") },
      codeProblems,
      /recordAndCheck is not the reviewed one/,
    );
    refused(
      { [`${L}/make.server.ts`]: "export const make = (a: any) => a.createInboundDeployment({});" },
      codeProblems,
      /createInboundDeployment appears/,
    );
  });

  test("a resume reached by name is refused", () => {
    refused(
      { [`${L}/wake.server.ts`]: 'export const wake = (a: any) => a["setDeploymentStatus"];' },
      codeProblems,
      /reached by name/,
    );
  });

  test("a resume taken out of resumeGuarded is refused", () => {
    const path = `${L}/provisioning-pipeline.server.ts`;
    refused(
      {
        [path]: append(
          'export const x = (d: any) => resumeGuardedX(d, d, d, () => d.setDeploymentStatus("i", "resume"));',
        ),
      },
      codeProblems,
      /resumed outside resumeGuarded/,
    );
  });
});

const S1 = "fallback/safe-mode";
const POLICY = `${S1}/safe-mode-policy.mjs`;
const ENTRY = `${S1}/safe-mode-entry.mjs`;
const SAFE_GUARD = `${S1}/safe-mode-guard.mjs`;
const STUB = "fallback/stub/worker.mjs";
const NOT_REVIEWED = /not the reviewed fallback code/;

const S1_RUN = [
  [
    "the allowlist widened to every path",
    POLICY,
    swap("if (!APPROVED_PATHS.includes(url.pathname)) return false;", "return true;"),
  ],
  ["the egress guard allowing every host", POLICY, swap("if (!allowed) throw", "if (false) throw")],
  ["cron work", POLICY, swap('console.info("safe_mode:scheduled_skipped");', "app.scheduled();")],
  ["a Durable Object that answers", POLICY, swap("  alarm() {}", '  alarm() { fetch("x://y"); }')],
  [
    "no egress guard installed",
    SAFE_GUARD,
    swap("globalThis.fetch = (input, init)", "const _f = (input, init)"),
  ],
  ["WebSockets allowed", SAFE_GUARD, swap("globalThis.WebSocket = class", "const _W = class")],
  [
    "the application as the Worker",
    ENTRY,
    swap("export default createSafeWorker(app, guard);", "export default app;"),
  ],
  [
    "an extra event handler",
    POLICY,
    swap(
      "    // The cron trigger belongs",
      "    queue() { return app.queue(); },\n    // The cron trigger belongs",
    ),
  ],
];
const S1_SOURCE = [
  ["a re-export of the application", ENTRY, append('export * from "./index.mjs";'), /re-exports/],
  ["a dynamic import", POLICY, append('export const x = () => import("./index.mjs");'), /run time/],
  ["another import", POLICY, (t) => `import a from "./index.mjs";\n${t}`, /must import exactly/],
  [
    "the application used again",
    ENTRY,
    append("globalThis.release = app;"),
    /outside the safe-mode wrapper/,
  ],
  [
    "the guard imported after the application",
    ENTRY,
    (t) =>
      swap(
        'import app from "./index.mjs";',
        "",
      )(t).replace("import { guard }", 'import app from "./index.mjs";\nimport { guard }'),
    /must import exactly/,
  ],
];
const S0_RUN = [
  [
    "a provider request from fetch",
    swap(
      "fetch: refuse,",
      'fetch: async () => { await fetch("https://apps.sarvam.ai"); return refuse(); },',
    ),
  ],
  [
    "a provider request from tail",
    swap(
      "fetch: refuse,",
      'fetch: refuse,\n  async tail() { await fetch("https://apps.sarvam.ai"); },',
    ),
  ],
  [
    "cron work",
    swap("scheduled() {},", 'scheduled() { return fetch("https://apps.sarvam.ai"); },'),
  ],
  ["a request that is answered", swap("status: 503,", "status: 200,")],
  [
    "a Durable Object that answers",
    swap("  alarm() {}", '  alarm() { return fetch("https://x.example"); }'),
  ],
];
const S0_SOURCE = [
  ["a re-export", append('export * from "../../.output/server/index.mjs";'), /re-exports/],
  ["a dynamic import", append('await import("./other.mjs");'), /run time/],
  ["an import", (t) => `import app from "./app.mjs";\n${t}`, /must import exactly/],
  [
    "database access",
    swap("fetch: refuse,", "fetch: (r, env) => env.DB.query(r),"),
    /stub refers to env/,
  ],
  [
    "a provider request",
    swap("scheduled() {},", "scheduled() { fetch('https://x'); },"),
    /refers to fetch/,
  ],
];

describe("S1 safe mode and the S0 stub: source", () => {
  for (const [what, path, edit] of S1_RUN)
    test(`S1 with ${what} is refused`, () =>
      refused({ [path]: edit }, fallbackSourceProblems, NOT_REVIEWED));
  for (const [what, path, edit, why] of S1_SOURCE)
    test(`S1 with ${what} is refused`, () =>
      refused({ [path]: edit }, fallbackSourceProblems, why));
  for (const [what, edit] of S0_RUN)
    test(`S0 with ${what} is refused`, () =>
      refused({ [STUB]: edit }, fallbackSourceProblems, NOT_REVIEWED));
  for (const [what, edit, why] of S0_SOURCE)
    test(`S0 with ${what} is refused`, () =>
      refused({ [STUB]: edit }, fallbackSourceProblems, why));

  test("code built or loaded some other way is refused", () => {
    for (const [path, more, why] of [
      [STUB, 'eval("1");', /uses eval/],
      [POLICY, 'export const x = () => require("./index.mjs");', /uses require/],
      [ENTRY, 'new Function("return 1")();', /uses Function/],
    ])
      refused({ [path]: append(more) }, fallbackSourceProblems, why);
  });

  test("a missing, emptied or extra fallback file is refused", () => {
    for (const path of [POLICY, ENTRY, SAFE_GUARD, STUB]) {
      refused({ [path]: null }, fallbackSourceProblems, /is missing/);
      refused({ [path]: "export default {};" }, fallbackSourceProblems, NOT_REVIEWED);
    }
    for (const path of [`${S1}/extra.mjs`, "fallback/stub/other.mjs"])
      refused({ [path]: "export {}" }, fallbackSourceProblems, /unexpected fallback file/);
  });

  test("the stub's configuration cannot drift from the release's", () => {
    const config = "fallback/stub/wrangler.json";
    const change = (edit) => (t) => {
      const c = JSON.parse(t);
      edit(c);
      return JSON.stringify(c);
    };
    for (const [edit, why] of [
      [(c) => (c.name = "klyro-other"), /name differs/],
      [(c) => c.migrations.pop(), /migrations differs/],
      [(c) => (c.durable_objects.bindings = []), /durable_objects differs/],
      [(c) => (c.vars = { CAMPAIGN_DISPATCH_ENABLED: "true" }), /must hold exactly/],
      [(c) => (c.keep_vars = false), /keep the Worker's variables/],
      [(c) => (c.main = "other.mjs"), /run worker.mjs/],
    ])
      refused({ [config]: change(edit) }, fallbackSourceProblems, why);
    refused({ [config]: null }, fallbackSourceProblems, /cannot be read/);
  });
});

describe("S1 safe mode and the S0 stub: running them, in a temporary copy", () => {
  let dir;
  const files = [POLICY, ENTRY, SAFE_GUARD, STUB];
  const put = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const reset = () => {
    const repo = release();
    for (const path of files) put(path, repo.text(path));
  };
  const run = (path, edit) => {
    reset();
    if (edit === null) unlinkSync(join(dir, path));
    else if (edit) put(path, edit(release().text(path)));
    return text(fallbackRunProblems(dir));
  };
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "release-fallbacks-"));
    cpSync(join(ROOT, "src/routes"), join(dir, "src/routes"), { recursive: true });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("the real ones refuse everything they must", () => assert.equal(run(POLICY), ""));
  for (const [what, path, edit] of S1_RUN)
    test(`S1 with ${what} fails`, () => assert.notEqual(run(path, edit), ""));
  for (const [what, edit] of S0_RUN)
    test(`S0 with ${what} fails`, () => assert.notEqual(run(STUB, edit), ""));
  test("a missing fallback fails", () => {
    for (const path of files) assert.match(run(path, null), /could not be run/);
  });
});

describe("Sarvam-paced campaigns stay disabled", () => {
  const MODE = `${L}/sarvam-outbound-mode.server.ts`;
  const API = `${L}/telephony/sarvam-api-client.server.ts`;
  const PROVIDER = `${L}/telephony/sarvam-provider.server.ts`;
  const TESTS = `${L}/sarvam-campaign-safety.test.ts`;
  const ADMIN = "return refuse(SARVAM_CAMPAIGN_DISABLED_MESSAGE);";
  const CLIENT =
    "if (input.status !== undefined && !isStoppingCampaignStatus(input.status))\n    throw new TelephonyAdapterError(SARVAM_CAMPAIGN_DISABLED_MESSAGE, 403);";
  const RAW = "  refuseCohortUpload();\n";
  const ADAPTER = "throw new TelephonyAdapterError(SARVAM_CAMPAIGN_DISABLED_MESSAGE, 403);";
  const REFUSAL =
    /missing or changed|can be skipped|not the reviewed|occurs|reached without|must come from/;
  /** The provider's cohort upload only: the client's refusal has the same words. */
  const adapter = (to) => (t) =>
    swap(
      `async uploadCohort(_input: UploadCohortInput): Promise<UploadCohortResult> {\n    ${ADAPTER}`,
      `async uploadCohort(_input: UploadCohortInput): Promise<UploadCohortResult> {\n    ${to}`,
    )(t);
  const ALLOWED = "return { ok: true as const, organizationId, pausedAt: null };";

  /** [guard, file, the ways of taking it out] */
  const GUARDS = [
    [
      "the admin start/resume refusal",
      MODE,
      [
        ["removed", swap(ADMIN, ALLOWED)],
        ["commented out", swap(ADMIN, `// ${ADMIN}\n  ${ALLOWED}`)],
        ["made conditional", swap(ADMIN, `if (Date.now() < 0) ${ADMIN}\n  ${ALLOWED}`)],
        [
          "passed by an earlier ok",
          swap(
            "  if (outboundCallingDisabled()) return refuse(",
            `  if (input.status === "resume") ${ALLOWED}\n  if (outboundCallingDisabled()) return refuse(`,
          ),
        ],
        ["never asked", swap('if (!before.ok) return done("refused", before.reason);', "")],
        ["given a stand-in", append("const isStoppingCampaignStatus = (_: string) => true;")],
      ],
    ],
    [
      "the API client refusal",
      API,
      [
        ["removed", swap(CLIENT, "")],
        ["commented out", swap(CLIENT, `/* ${CLIENT} */`)],
        [
          "switched off",
          swap("if (input.status !== undefined && !isStopping", "if (false && !isStopping"),
        ],
        ["letting resume through", swap('  "stop",\n]);', '  "stop",\n  "resume",\n]);')],
        [
          "answering yes to every status",
          swap("STOPPING_CAMPAIGN_STATUSES.has(status.trim().toLowerCase());", "Boolean(status);"),
        ],
      ],
    ],
    [
      "the raw cohort upload refusal",
      API,
      [
        ["removed", swap(RAW, "")],
        ["commented out", swap(RAW, `  // refuseCohortUpload();\n`)],
        ["made conditional", swap(RAW, "  if (!config.apiKey) refuseCohortUpload();\n")],
        [
          "emptied",
          swap(
            `export function refuseCohortUpload(): void {\n  ${ADAPTER}\n}`,
            "export function refuseCohortUpload(): void {}",
          ),
        ],
      ],
    ],
    [
      "the adapter cohort upload refusal",
      PROVIDER,
      [
        ["removed", adapter("return undefined as never;")],
        ["made conditional", adapter(`if (!_input) ${ADAPTER}\n    return undefined as never;`)],
      ],
    ],
  ];
  for (const [guard, path, ways] of GUARDS)
    describe(guard, () => {
      for (const [way, edit] of ways)
        test(`${way}: refused`, () => refused({ [path]: edit }, codeProblems, REFUSAL));
      test("its file missing: refused", () => refused({ [path]: null }, codeProblems, /missing/));
    });

  test("a new way to upload or to change a campaign is refused", () => {
    for (const [call, why] of [
      ["export const go = (a: any) => a.uploadCohort({});", /uploadCohort appears/],
      ['export const go = (a: any) => a["updateCampaign"]("c", {});', /updateCampaign appears/],
      ["export const go = (a: any) => a.changeSarvamCampaign();", /changeSarvamCampaign appears/],
      [
        'import { uploadCohort as up } from "./telephony/sarvam-api-client.server.ts";\nexport { up };',
        /only through the adapter/,
      ],
      [
        'import * as sarvam from "./telephony/sarvam-api-client.server.ts";\nexport { sarvam };',
        /only through the adapter/,
      ],
    ])
      refused({ [`${L}/campaign-again.server.ts`]: call }, codeProblems, why);
  });

  const WEAKENED = [
    [
      "an assertion softened",
      swap('assert.equal(r.outcome, "refused", `${status}', "assert.ok(r.outcome, `${status}"),
    ],
    [
      "a test skipped",
      swap(
        'test("many attempts at once: none is sent", ',
        'test.skip("many attempts at once: none is sent", ',
      ),
    ],
    [
      "a test removed",
      swap(
        'test("many attempts at once: none is sent"',
        'void ("many attempts at once: none is sent"',
      ),
    ],
    [
      "a state no longer tried",
      swap(
        'for (const status of ["active", "resume"]) await refused',
        "for (const status of []) await refused",
      ),
    ],
    ["the file emptied", () => "export {};"],
  ];
  for (const [what, edit] of WEAKENED)
    test(`${what} in the disable tests: refused`, () =>
      refused({ [TESTS]: edit }, codeProblems, /safety tests are not the reviewed ones/));
  test("the disable tests deleted: refused", () =>
    refused({ [TESTS]: null }, codeProblems, /safety tests .* are missing/));

  describe("the preflight runs those tests, in a temporary copy", () => {
    let dir;
    const entry = SAFETY_TESTS.filter(([, file]) => file === TESTS);
    const run = (path, edit) => {
      const original = release().text(path);
      writeFileSync(join(dir, path), edit(original));
      try {
        return text(safetyTestProblems(dir, entry));
      } finally {
        writeFileSync(join(dir, path), original);
      }
    };
    before(() => {
      dir = mkdtempSync(join(tmpdir(), "release-campaigns-"));
      cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true });
      cpSync(join(ROOT, "package.json"), join(dir, "package.json"));
      symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "junction");
    });
    after(() => {
      // The link first, on its own: removing the folder must never reach what it points at.
      unlinkSync(join(dir, "node_modules"));
      rmSync(dir, { recursive: true, force: true });
    });

    test("the campaign tests are among the release's safety tests, and pass", () => {
      assert.equal(entry.length, 1);
      assert.equal(
        run(TESTS, (t) => t),
        "",
      );
    });
    for (const [guard, path, edit] of [
      ["the admin refusal", MODE, swap(ADMIN, ALLOWED)],
      ["the client refusal", API, swap(CLIENT, "")],
      ["the raw upload refusal", API, swap(RAW, "")],
      [
        "the adapter upload refusal",
        PROVIDER,
        adapter(
          'return { cohortId: "x", totalRecords: 0, validRecords: 0, rejectedRecords: 0, raw: {} };',
        ),
      ],
    ])
      test(`without ${guard} the run fails`, () =>
        assert.match(run(path, edit), /did not pass in full/));
    test("a skipped or removed disable test fails the run", () => {
      for (const [, edit] of WEAKENED.filter(([what]) => /skipped|removed|emptied/.test(what)))
        assert.match(run(TESTS, edit), /did not pass in full/);
    });
  });
});

describe("the safety tests the preflight runs", () => {
  let dir;
  before(() => (dir = mkdtempSync(join(tmpdir(), "release-tests-"))));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (body, least = 2) => {
    writeFileSync(
      join(dir, "x.test.mjs"),
      `import { test } from "node:test";\nimport assert from "node:assert";\n${body}`,
    );
    return text(safetyTestProblems(dir, [[".", "x.test.mjs", least]]));
  };
  const pass = 'test("a", () => {});\n';

  test("pass only in full", () => assert.equal(run(pass + pass), ""));
  for (const [what, body] of [
    ["a failure", `${pass}test("b", () => assert.fail());`],
    ["a skip", `${pass}test("b", { skip: true }, () => {});`],
    ["a to-do", `${pass}test("b", { todo: true }, () => {});`],
    ["tests taken out", pass],
    ["an empty file", ""],
    ["a crash", `${pass}${pass}process.exit(1);`],
  ])
    test(`refuse ${what}`, () => assert.match(run(body), /did not pass in full/));
  test("refuse a missing test file", () =>
    assert.match(text(safetyTestProblems(dir, [[".", "gone.test.mjs", 1]])), /is missing/));
});

describe("the Worker startup check cannot be removed or skipped", () => {
  const PREFLIGHT = "scripts/ops/release-preflight.mjs";
  const SMOKE = "scripts/ops/worker-startup-smoke.mjs";
  const TESTS = "scripts/ops/worker-startup-smoke.test.mjs";
  const CHANGED = /this release check is not the reviewed one|safety tests are not the reviewed/;
  for (const [what, path, edit] of [
    [
      "the release upload no longer starting the Worker",
      PREFLIGHT,
      swap(
        'if (mode === "build") return workerStartupProblems(root, "build", start);',
        'if (mode === "build") return [];',
      ),
    ],
    [
      "the command wired back to the check without it",
      PREFLIGHT,
      swap("build: () => startableBuildProblems(", "build: () => releaseBuildProblems("),
    ],
    [
      "the fallbacks no longer started",
      PREFLIGHT,
      swap('...workerStartupProblems(root, "fallback", start)', ""),
    ],
    [
      "no Worker listed to start",
      PREFLIGHT,
      swap('build: [[".output/server", "wrangler.json", 200]],', "build: [],"),
    ],
    [
      "its tests taken out of the release's safety tests",
      PREFLIGHT,
      swap('  [".", "scripts/ops/worker-startup-smoke.test.mjs", 26],\n', ""),
    ],
    [
      "a check that always passes",
      SMOKE,
      swap("  const what = `startup of", "  return [];\n  const what = `startup of"),
    ],
    [
      "the broken-Worker self-check removed",
      SMOKE,
      swap("if (!refusesBroken(binary, run))", "if (false)"),
    ],
    [
      "a missing runtime let through",
      SMOKE,
      swap(
        "  if (!binary)\n    return refuse(",
        "  if (!binary) return [];\n  if (!binary)\n    return refuse(",
      ),
    ],
    ["a startup test skipped", TESTS, swap("test(what, () =>", "test.skip(what, () =>")],
    ["the startup tests emptied", TESTS, () => "export {};"],
  ])
    test(`${what}: refused`, () => refused({ [path]: edit }, codeProblems, CHANGED));
  for (const path of [SMOKE, TESTS, PREFLIGHT])
    test(`${path} deleted: refused`, () =>
      refused({ [path]: null }, codeProblems, /is missing|are missing/));
  test("a comment alone changes nothing", () =>
    assert.deepEqual(codeProblems(release({ [SMOKE]: append("// note") }, { repin: true })), []));
});
