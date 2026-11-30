import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PROTECTED_CUSTOMERS,
  assertNotProtected,
  isProtectedCustomer,
} from "./protected-customers.ts";
import { runProvisioning } from "./provisioning-runs.server.ts";
import { issueBridgeToken, authenticateBridge } from "./operator-bridge.server.ts";
import {
  applySarvamAgentMapping,
  applySarvamOutboundAgentMapping,
} from "./sarvam-agent-registration.server.ts";
import { setOutboundReady } from "./sarvam-outbound-mode.server.ts";
import { releaseAgentId, confirmOutboundToolCredentials } from "./agent-recovery.server.ts";
import { issueIntegrationCredential } from "./sarvam-integration-credential.server.ts";
import {
  createInboundDeploymentForNumbers,
  setCustomerDeploymentStatus,
  syncAgentDeployments,
} from "./sarvam-inbound-deployment.server.ts";
import { remapLiveAgent } from "./sarvam-live-remap.server.ts";
import {
  rotateDeploymentWebhook,
  resumeAfterFailedRotation,
} from "./sarvam-webhook-rotation.server.ts";
import { placeSarvamCallForOrganization } from "./sarvam-admin-calls.server.ts";
import { launchCampaignFor } from "./campaign-launch.server.ts";
import {
  activateAssignedNumber,
  assignNumberToOrganization,
  releaseAssignedNumber,
  removeAdminHold,
  setAssignedNumberDirection,
  suspendAssignedNumber,
} from "./phone-number-assignment.server.ts";
import { ORG, OTHER, world } from "./provisioning-test-world.test-helper.ts";
import { memorySupabase } from "./payments/memory-supabase.test-helper.ts";
import { registerHooks } from "node:module";
import { startOutboundAgentCall } from "./voice-agent/outbound.server.ts";

// syncPublishedAgentToSarvam imports its database client itself: here it gets an in-memory one.
// Its other "@/lib/…" imports are the real modules.
const FAKE_CLIENT =
  "export const supabaseAdmin = new Proxy({}, { get: (_, p) => globalThis.__protectedTestAdmin[p] });";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@/integrations/supabase/client.server"
      ? { url: `data:text/javascript,${encodeURIComponent(FAKE_CLIENT)}`, shortCircuit: true }
      : specifier.startsWith("@/lib/")
        ? { url: new URL(`./${specifier.slice(6)}.ts`, import.meta.url).href, shortCircuit: true }
        : next(specifier, context),
});
const { syncPublishedAgentToSarvam } = await import("./agent-sarvam-sync.server.ts");

/**
 * A protected live customer (Smile Dental) can be made quieter, never changed: every operation
 * that provisions, re-registers, re-deploys, resumes, moves, re-enables or starts calling is
 * refused before anything is read from or written to the database or sent to Sarvam. Pausing,
 * holding, suspending, switching a direction off and closing are never refused. Another
 * customer is unaffected.
 */

const SMILE = "5669e43f-33ac-445d-8d70-0886c6aa30de";
const REFUSED = /protected live customer/;

/** A database that records every access and answers nothing. */
function recorder() {
  const calls: string[] = [];
  const builder: unknown = new Proxy(
    {},
    {
      get: (_, prop) =>
        prop === "then"
          ? (resolve: (r: unknown) => void) => resolve({ data: null, error: null })
          : () => builder,
    },
  );
  const admin = {
    from: (table: string) => {
      calls.push(table);
      return builder;
    },
    rpc: (fn: string) => {
      calls.push(`rpc:${fn}`);
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { admin: admin as never, calls };
}

/** The shared provisioning world, with its customer re-tagged as Smile Dental. */
function smileWorld() {
  const db = world({ numberStatus: "active", deploymentId: "dep-smile" });
  for (const rows of Object.values(db.tables))
    for (const row of rows) {
      if (row["organization_id"] === ORG) row["organization_id"] = SMILE;
      if (row["id"] === ORG) row["id"] = SMILE;
    }
  return db;
}

/** Refused as protected, with no database access at all. */
async function refusedFirst(run: (admin: never) => Promise<unknown>) {
  const { admin, calls } = recorder();
  await assert.rejects(run(admin), REFUSED);
  assert.deepEqual(calls, [], "nothing was read or written");
}

/** Not refused as protected (it may still fail later for its own reasons). */
async function notRefused(run: () => Promise<unknown>) {
  await run().then(
    () => undefined,
    (e: unknown) => assert.doesNotMatch(String((e as Error)?.message ?? e), REFUSED),
  );
}

const quiet = async <T>(fn: () => Promise<T>) => {
  const [log, warn, error] = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    [console.log, console.warn, console.error] = [log, warn, error];
  }
};

describe("the protected list", () => {
  test("Smile Dental is protected; other customers and missing ids are not", () => {
    assert.equal(PROTECTED_CUSTOMERS[SMILE], "Smile Dental");
    assert.equal(isProtectedCustomer(SMILE), true);
    for (const id of [OTHER, ORG, "", null, undefined, "5669e43f"])
      assert.equal(isProtectedCustomer(id), false, String(id));
    assert.throws(() => assertNotProtected(SMILE, "anything"), REFUSED);
    assert.doesNotThrow(() => assertNotProtected(OTHER, "anything"));
  });

  test("the list cannot be changed at run time", () => {
    assert.ok(Object.isFrozen(PROTECTED_CUSTOMERS));
    assert.throws(() => {
      (PROTECTED_CUSTOMERS as Record<string, string>)[OTHER] = "x";
    });
    assert.equal(isProtectedCustomer("toString"), false, "no inherited names");
  });
});

describe("refused before any database access or Sarvam request", () => {
  test("provisioning: no job is created, claimed or run", () =>
    refusedFirst((a) => runProvisioning(a, { organizationId: SMILE, trigger: "admin_retry" })));

  test("inbound agent registration (customer given)", () =>
    refusedFirst((a) =>
      applySarvamAgentMapping(a, {
        agentConfigId: "agent_smile",
        organizationId: SMILE,
        sarvamAppId: "Other-agent-1",
        sarvamAppVersion: 6,
        masterAgentAppId: null,
      }),
    ));

  test("outbound agent registration", () =>
    refusedFirst((a) =>
      applySarvamOutboundAgentMapping(a, {
        agentConfigId: "agent_smile",
        organizationId: SMILE,
        sarvamAppId: "Smile-out-1",
        sarvamAppVersion: 1,
        masterAgentAppIds: [],
        registeredBy: null,
        now: new Date(),
      }),
    ));

  test("confirming an outbound version for calling", () =>
    refusedFirst((a) =>
      setOutboundReady(a, { organizationId: SMILE, ready: true, maxCallSeconds: 300 }),
    ));

  test("releasing an agent id, and confirming outbound tool credentials", async () => {
    const actor = { userId: "u1", email: null };
    await refusedFirst((a) =>
      releaseAgentId(a, { organizationId: SMILE, appId: "Wrong-agent-1", actor, reason: "x" }),
    );
    await refusedFirst((a) =>
      confirmOutboundToolCredentials(a, {
        organizationId: SMILE,
        appId: "Smile-out-1",
        version: 1,
        agentRef: "outbound:agent_smile",
        masterAgentAppIds: [],
        actor,
        reason: "x",
        resume: async () => undefined,
      }),
    );
  });

  test("issuing or rotating the agent's integration credential", () =>
    refusedFirst((a) =>
      issueIntegrationCredential(a, {
        organizationId: SMILE,
        agentConfigId: "agent_smile",
        role: "inbound",
        createdBy: null,
      }),
    ));

  test("resuming a deployment", () =>
    refusedFirst((a) =>
      setCustomerDeploymentStatus(a, {
        organizationId: SMILE,
        deploymentId: "Smile-Denta-be071be0-703e",
        action: "resume",
      }),
    ));

  test("moving the live agent to another version", () =>
    refusedFirst((a) =>
      remapLiveAgent(
        a,
        {
          organizationId: SMILE,
          agentConfigId: "agent_smile",
          number: {
            id: "num_smile",
            e164: "+910000000061",
            organizationId: SMILE,
            deploymentId: "dep",
          },
          appId: "Conversatio-9c6a04cd-3334",
          appVersion: 6,
        },
        {} as never,
      ),
    ));

  test("rotating the result webhook, and resuming after a failed rotation", async () => {
    await refusedFirst((a) =>
      rotateDeploymentWebhook(a, { organizationId: SMILE, confirmPause: true }, {} as never),
    );
    await refusedFirst((a) => resumeAfterFailedRotation(a, { organizationId: SMILE }, {} as never));
  });

  test("placing a single outbound call (customer and admin path)", async () => {
    let gateAsked = false;
    await refusedFirst((a) =>
      placeSarvamCallForOrganization(
        a,
        { orgId: SMILE, phoneNumberId: "num_smile", toE164: "+919999999999" },
        {
          checkTelephonyAccess: async () => {
            gateAsked = true;
            return { allowed: true } as never;
          },
        } as never,
      ),
    );
    assert.equal(gateAsked, false, "not even the telephony gate is asked");
  });

  test("launching a campaign", () =>
    refusedFirst((a) => launchCampaignFor({ db: a } as never, SMILE, "u1", "camp_1")));

  test("moving a number to the protected customer", () =>
    refusedFirst((a) =>
      assignNumberToOrganization(a, { numberId: "num_x", toOrgId: SMILE, expectedOrgId: null }),
    ));
});

describe("refused once the customer is known from the database", () => {
  test("inbound agent registration by agent id only (admin mapping)", async () => {
    const db = smileWorld();
    const before = structuredClone(db.tables["agent_configs"]);
    await assert.rejects(
      applySarvamAgentMapping(db.client as never, {
        agentConfigId: "agent_new",
        sarvamAppId: "Other-agent-1",
        sarvamAppVersion: 6,
        masterAgentAppId: null,
      }),
      REFUSED,
    );
    assert.deepEqual(db.tables["agent_configs"], before, "agent unchanged");
  });

  test("an operator bridge token is neither issued nor accepted", async () => {
    const db = smileWorld();
    db.tables["provisioning_runs"] = [
      {
        id: "run_smile",
        organization_id: SMILE,
        status: "waiting",
        current_step: "waiting_for_agent",
        phone_number_id: null,
      },
    ];
    db.tables["operator_bridge_tokens"] = [];
    await assert.rejects(
      issueBridgeToken(db.client as never, { createdBy: "u1", runId: "run_smile" }),
      REFUSED,
    );
    assert.equal(db.tables["operator_bridge_tokens"]!.length, 0, "no token stored");

    // A token issued before the protection: refused and revoked for good.
    const token = `cbr_${"a".repeat(40)}`;
    const hash = [
      ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
    ]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    db.tables["operator_bridge_tokens"] = [
      {
        id: "tok_1",
        token_hash: hash,
        token_prefix: "cbr_aaaa",
        created_by: "u1",
        expires_at: "2999-01-01T00:00:00Z",
        revoked_at: null,
        organization_id: SMILE,
        run_id: "run_smile",
        agent_role: "inbound",
      },
    ];
    db.tables["platform_admins"] = [{ user_id: "u1", role: "super_admin", is_active: true }];
    const auth = await authenticateBridge(db.client as never, `Bearer ${token}`);
    assert.equal(auth.ok, false);
    assert.ok(db.tables["operator_bridge_tokens"]![0]!["revoked_at"], "revoked");
  });

  test("a deployment is neither created nor adopted", async () => {
    const db = smileWorld();
    const num = db.tables["phone_numbers"]!.find((n) => n["id"] === "num_new")!;
    Object.assign(num, {
      status: "provisioning",
      provider_deployment_id: null,
      connection_id: "conn_new",
      agent_config_id: "agent_new",
    });
    await assert.rejects(
      createInboundDeploymentForNumbers(db.client as never, {
        phoneNumberIds: ["num_new"],
        name: "x",
      }),
      REFUSED,
    );
    assert.equal(num["provider_deployment_id"], null);
  });

  test("deployments are not synced to a new version", async () => {
    const db = smileWorld();
    await assert.rejects(syncAgentDeployments(db.client as never, "agent_new"), REFUSED);
  });

  test("its number is not activated, re-enabled, un-held, released or moved away", async () => {
    const db = smileWorld();
    const num = db.tables["phone_numbers"]!.find((n) => n["id"] === "num_new")!;
    // What a refused operation could have changed (the lock itself writes metadata).
    const owned = ["organization_id", "agent_config_id", "connection_id", "provider_deployment_id"];
    const snapshot = () => owned.map((k) => num[k]);
    const p = { numberId: "num_new", expectedOrgId: SMILE };
    const before = snapshot();
    await quiet(async () => {
      num["status"] = "suspended";
      await assert.rejects(activateAssignedNumber(db.client as never, p), REFUSED);
      num["status"] = "active";
      for (const direction of ["inbound", "outbound"] as const)
        await assert.rejects(
          setAssignedNumberDirection(db.client as never, { ...p, direction, enabled: true }),
          REFUSED,
        );
      num["metadata"] = { admin_hold: { source: "pause", at: "2026-11-30T00:00:00Z" } };
      await assert.rejects(removeAdminHold(db.client as never, p), REFUSED);
      delete num["metadata"];
      await assert.rejects(releaseAssignedNumber(db.client as never, p), REFUSED);
      await assert.rejects(
        assignNumberToOrganization(db.client as never, { ...p, toOrgId: OTHER }),
        REFUSED,
      );
    });
    assert.deepEqual(snapshot(), before, "number still Smile Dental's, same agent and deployment");
    assert.equal(num["status"], "active", "not released");
    assert.equal(num["inbound_enabled"], false, "not switched on");
  });
});

describe("containment still works on a protected customer", () => {
  test("pausing a deployment, switching a direction off, suspending: never refused as protected", async () => {
    const db = smileWorld();
    const p = { numberId: "num_new", expectedOrgId: SMILE };
    await quiet(async () => {
      await notRefused(() =>
        setCustomerDeploymentStatus(db.client as never, {
          organizationId: SMILE,
          deploymentId: "dep-smile",
          action: "pause",
        }),
      );
      for (const direction of ["inbound", "outbound"] as const)
        await notRefused(() =>
          setAssignedNumberDirection(db.client as never, { ...p, direction, enabled: false }),
        );
      await notRefused(() =>
        suspendAssignedNumber(db.client as never, { ...p, reason: "containment" }),
      );
    });
  });

  test("withdrawing an outbound confirmation is never refused as protected", async () => {
    const { admin } = recorder();
    await quiet(() =>
      notRefused(() => setOutboundReady(admin, { organizationId: SMILE, ready: false })),
    );
  });
});

describe("another customer is unaffected", () => {
  test("the same operations are not refused as protected", async () => {
    const { admin } = recorder();
    await quiet(async () => {
      await notRefused(() =>
        runProvisioning(admin, { organizationId: OTHER, trigger: "admin_retry" }),
      );
      await notRefused(() =>
        setOutboundReady(admin, { organizationId: OTHER, ready: true, maxCallSeconds: 300 }),
      );
      await notRefused(() =>
        issueIntegrationCredential(admin, {
          organizationId: OTHER,
          agentConfigId: "agent_other",
          role: "inbound",
          createdBy: null,
        }),
      );
      await notRefused(() =>
        setCustomerDeploymentStatus(admin, {
          organizationId: OTHER,
          deploymentId: "dep-other",
          action: "resume",
        }),
      );
      await notRefused(() => launchCampaignFor({ db: admin } as never, OTHER, "u1", "camp_1"));
      await notRefused(() => syncAgentDeployments(world().client as never, "agent_other"));
    });
  });
});

/** Counts every request this process would send to Sarvam or anywhere else while `run` runs. */
async function noRequests<T>(run: () => Promise<T>) {
  const real = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (() => {
    requests++;
    return Promise.reject(new Error("no network in tests"));
  }) as typeof fetch;
  try {
    return { result: await run(), requests };
  } finally {
    globalThis.fetch = real;
  }
}

describe("the agent publish and rollback Sarvam update", () => {
  const live = (org: string) =>
    memorySupabase({
      tables: {
        agent_configs: [{ id: "agent_1", business_id: "biz_1", organization_id: org }],
        phone_numbers: [
          {
            id: "num_1",
            organization_id: org,
            agent_config_id: "agent_1",
            provider: "sarvam",
            status: "active",
            provider_deployment_id: "Smile-Denta-be071be0-703e",
          },
        ],
      },
    });

  test("refused for Smile Dental before any Sarvam request; nothing written", async () => {
    const db = live(SMILE);
    const before = structuredClone(db.tables);
    (globalThis as Record<string, unknown>)["__protectedTestAdmin"] = db.client;
    const { requests } = await noRequests(() =>
      assert.rejects(syncPublishedAgentToSarvam("biz_1", "publish v9"), REFUSED),
    );
    assert.equal(requests, 0, "no request to Sarvam");
    assert.deepEqual(db.tables, before, "nothing written");
  });

  test("another customer is not refused as protected", async () => {
    (globalThis as Record<string, unknown>)["__protectedTestAdmin"] = live(OTHER).client;
    await quiet(() =>
      noRequests(() => notRefused(() => syncPublishedAgentToSarvam("biz_1", "publish v9"))),
    );
  });
});

describe("an AI (LiveKit/Vobiz) outbound call", () => {
  const NUMBER_ID = "11111111-1111-4111-8111-111111111111";
  const KEY = "22222222-2222-4222-8222-222222222222";
  const TO = "+919876543210";
  function setup(org: string, priorCall?: Record<string, unknown>) {
    process.env["SARVAM_OUTBOUND_TEST_ALLOWLIST"] = TO;
    const db = memorySupabase({
      tables: {
        phone_numbers: [
          {
            id: NUMBER_ID,
            organization_id: org,
            provider: "vobiz",
            status: "active",
            e164: "+911234500870",
          },
        ],
        call_logs: priorCall ? [priorCall] : [],
        platform_settings: [],
        contacts: [],
        leads: [],
        bookings: [],
      },
    });
    const effects: string[] = [];
    const deps = {
      session: { db: db.client, now: () => new Date("2026-11-30T06:00:00Z") },
      env: (name: string) =>
        (
          ({
            VOICE_AGENT_OUTBOUND_ENABLED: "true",
            LIVEKIT_URL: "wss://livekit.test",
            LIVEKIT_API_KEY: "k",
            LIVEKIT_API_SECRET: "s",
          }) as Record<string, string>
        )[name],
      memberRole: async () => "owner",
      canAfford: async () => {
        effects.push("canAfford");
        return true;
      },
      rateLimit: async () => {
        effects.push("rateLimit");
        return { allowed: true, retryAfterSeconds: 0 };
      },
      dispatch: async () => {
        effects.push("dispatch");
      },
    };
    return { db, deps, effects };
  }
  const call = (deps: unknown) =>
    startOutboundAgentCall(deps as never, {
      userId: "u1",
      phoneNumberId: NUMBER_ID,
      toE164: TO,
      idempotencyKey: KEY,
    });

  test("refused for Smile Dental: no reservation, rate-limit use, dispatch or request", async () => {
    const { db, deps, effects } = setup(SMILE);
    const before = structuredClone(db.tables);
    const { result, requests } = await noRequests(() => call(deps));
    assert.equal(result.ok, false);
    assert.match((result as { message: string }).message, REFUSED);
    assert.deepEqual(effects, [], "no rate limit, affordability check or dispatch");
    assert.equal(requests, 0);
    assert.deepEqual(db.tables, before, "no call row reserved, nothing written");
  });

  test("a replay of an earlier Smile Dental request is not dispatched again", async () => {
    const { deps, effects } = setup(SMILE);
    const first = await call(deps);
    assert.match((first as { message: string }).message, REFUSED);
    const again = await call(deps);
    assert.match((again as { message: string }).message, REFUSED);
    assert.deepEqual(effects, []);
  });

  test("another customer is not refused as protected", async () => {
    const { deps } = setup(OTHER);
    const { result } = await quiet(() => noRequests(() => call(deps)));
    if (!result.ok) assert.doesNotMatch(result.message, REFUSED);
  });
});

/**
 * Server functions whose effects are made inline: the guard must come before the first
 * database access, write or Sarvam request in the handler.
 */
const HANDLERS: [string, string, RegExp][] = [
  [
    "sarvam-integration.functions.ts",
    "setSarvamTestCallers",
    /customerAgent\(|supabaseAdmin|\.update\(/,
  ],
  [
    "agent.functions.ts",
    "publishAgentVersion",
    /loadSnapshot\(|supabaseAdmin|recordAgentEvent\(|syncPublishedAgentToSarvam\(/,
  ],
  [
    "agent.functions.ts",
    "rollbackAgentVersion",
    /supabaseAdmin|recordAgentEvent\(|syncPublishedAgentToSarvam\(/,
  ],
  ["sarvam-admin.functions.ts", "setSarvamApplicationMapping", /\.update\(/],
  [
    "sarvam-admin.functions.ts",
    "updateSarvamInboundDeployment",
    /setDeploymentAppVersion|\.update\(/,
  ],
  [
    "sarvam-admin.functions.ts",
    "registerTelephonyConnection",
    /\.(insert|update|upsert)\(|register/,
  ],
  ["telephony-admin.functions.ts", "provisionPhoneNumber", /\.(insert|update|upsert)\(|provision/],
  ["provisioning-admin.functions.ts", "confirmSarvamNumber", /\.update\(/],
  ["provisioning-admin.functions.ts", "clearAdmissionBlock", /\.update\(/],
  ["provisioning-admin.functions.ts", "reverifyLiveDeployment", /findLiveNumber\(/],
];

describe("admin actions that write inline check the customer first", () => {
  for (const [file, name, firstEffect] of HANDLERS)
    test(`${name}`, () => {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      const start = src.indexOf(`export const ${name} = createServerFn(`);
      assert.ok(start >= 0, `${name} exists`);
      const next = src.indexOf("\nexport ", start + 1);
      const body = src.slice(src.indexOf(".handler(", start), next < 0 ? undefined : next);
      const guard = body.search(/\bassertNotProtected\(/);
      assert.ok(guard >= 0, `${name} checks the protected list`);
      const effect = body.search(firstEffect);
      assert.ok(effect < 0 || guard < effect, `${name} checks it before its first change`);
    });
});
