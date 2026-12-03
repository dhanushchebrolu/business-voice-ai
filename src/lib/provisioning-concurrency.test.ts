import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runProvisioningPipeline, type PipelineDeps } from "./provisioning-pipeline.server.ts";
import * as deployments from "./sarvam-inbound-deployment.server.ts";
import {
  defaultLiveRemapDeps,
  remapLiveAgent,
  type LiveNumber,
} from "./sarvam-live-remap.server.ts";
import {
  rotateDeploymentWebhook,
  resumeAfterFailedRotation,
  recoveryMarkerOf,
  saveRecoveryMarker,
  type WebhookRotationDeps,
} from "./sarvam-webhook-rotation.server.ts";
import { applySarvamAgentMapping } from "./sarvam-agent-registration.server.ts";
import * as assignment from "./phone-number-assignment.server.ts";
import { holdOf, holdRevision, lineAlertOf, customerLineNotice } from "./number-line-state.ts";
import { saveLineState } from "./sarvam-resume-guard.server.ts";
import { loadActivationView } from "./voice-activation.server.ts";
import { acquireDeploymentLock } from "./sarvam-deployment-lock.server.ts";
import { checkInboundAdmission } from "./sarvam-inbound-admission.server.ts";
import { runProvisioning, sweepProvisioningRetries } from "./provisioning-runs.server.ts";
import { startVoiceActivation } from "./voice-activation.server.ts";
import { handleBridgeRpc } from "./operator-bridge-mcp.server.ts";
import {
  authenticateBridge,
  getWorkOrder,
  issueBridgeToken,
  type BridgeAuth,
  type WorkOrderDeps,
} from "./operator-bridge.server.ts";
import { CLICKAI_TOOL_NAMES } from "./sarvam-agent-tools-spec.ts";
import { getTelephonyAdapter, sarvamOutboundWebhookUrl } from "./telephony.server.ts";
import { SarvamTelephonyAdapter } from "./telephony/sarvam-provider.server.ts";
import {
  ORG,
  OTHER,
  snapshot,
  world,
  num,
  confirmToolAuth,
  toolEvidence,
} from "./provisioning-test-world.test-helper.ts";

/**
 * Concurrency, recovery and tenant isolation across EVERY path that changes a Sarvam
 * deployment or a customer's agent mapping. Real server functions and the real Sarvam
 * client against an in-memory database and a fake Sarvam: nothing is sent to a provider.
 */

type World = ReturnType<typeof world>;
const E164 = "+917900000002";
const NOW = new Date("2026-11-28T10:00:00Z");
const ENV = {
  SARVAM_API_KEY: "sk_test_key",
  SARVAM_ORG_ID: "org_1",
  SARVAM_WORKSPACE_ID: "ws_1",
  TELEPHONY_WEBHOOK_BASE_URL: "https://clickai.example",
  SARVAM_WEBHOOK_SECRET: "whsec_test_0123456789abcdef0123456789",
};

interface Dep {
  deployment_id: string;
  app_id: string;
  app_version: number;
  phone_numbers: string[];
  status: string;
  webhook_config?: { url: string } | undefined;
}

let sarvam: {
  all: Dep[];
  /** Every request that changes something: "PUT dep pause", "PATCH dep", "POST". */
  writes: string[];
  /** Edits Sarvam refused because the deployment was not paused. */
  refusedEdits: number;
  before: (request: string) => unknown;
  /** Runs after a lookup is answered but before the answer arrives: a slow reply. */
  slowReply: () => unknown;
};
let saved: Record<string, string | undefined>;
let originalFetch: typeof fetch;

beforeEach(() => {
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  originalFetch = globalThis.fetch;
  sarvam = {
    all: [],
    writes: [],
    refusedEdits: 0,
    before: () => undefined,
    slowReply: () => undefined,
  };
  let created = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, never>) : null;
    // No Sarvam-paced campaigns here (sarvam-campaign-safety.test.ts): closing only lists them.
    if (u.pathname.endsWith("/campaigns")) {
      await sarvam.before("GET campaigns");
      return new Response('{"campaigns":[]}');
    }
    const rest = u.pathname.split("/deployments")[1]!.split("/").filter(Boolean);
    const id = rest[0] ? decodeURIComponent(rest[0]) : null;
    await new Promise((r) => setImmediate(r)); // a real call yields, so racers interleave
    await sarvam.before(`${method} ${rest[1] ?? (id ? "one" : "list")}`);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (method === "GET" && !id) {
      const q = u.searchParams.get("search") ?? "";
      const answer = json({ items: sarvam.all.filter((d) => d.phone_numbers.includes(q)) });
      await sarvam.slowReply();
      return answer;
    }
    if (method === "POST") {
      sarvam.writes.push("POST");
      const b = body as unknown as {
        app_id: string;
        app_version: number;
        connection_configs: { phone_numbers: string[] }[];
        webhook_config: { url: string };
      };
      const d: Dep = {
        deployment_id: `dep-${++created}`,
        app_id: b.app_id,
        app_version: b.app_version,
        phone_numbers: b.connection_configs[0]!.phone_numbers,
        status: "active",
        webhook_config: b.webhook_config,
      };
      sarvam.all.push(d);
      return json(d);
    }
    const d = sarvam.all.find((x) => x.deployment_id === id);
    if (!d) return json({}, 404);
    if (method === "PUT") {
      const { action } = body as unknown as { action: "pause" | "resume" };
      sarvam.writes.push(`PUT ${id} ${action}`);
      d.status = action === "pause" ? "paused" : "active";
      return json(d);
    }
    if (method === "PATCH") {
      sarvam.writes.push(`PATCH ${id}`);
      if (d.status !== "paused") {
        sarvam.refusedEdits++;
        return json({ detail: "Only paused deployments can be edited" }, 422);
      }
      const b = body as unknown as { app_version?: number; webhook_config?: { url: string } };
      if (b.app_version) d.app_version = b.app_version;
      if (b.webhook_config) d.webhook_config = b.webhook_config;
      return json(d);
    }
    return json(d);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

const adapter = () => getTelephonyAdapter("sarvam") as SarvamTelephonyAdapter;
const number = (db: World) => num(db, "num_new");
const agent = (db: World) => db.tables["agent_configs"]![0]!;
const hosted = (id = "dep-live") => sarvam.all.find((d) => d.deployment_id === id)!;
const goodWebhook = () => {
  const w = sarvamOutboundWebhookUrl();
  assert.ok(w.ok);
  return { url: w.url };
};

/** A customer whose number has a deployment recorded and hosted at Sarvam. */
function customer(
  state: "live" | "inbound_off" | "suspended" | "not_live",
  hostedOver: Partial<Dep> = {},
) {
  const db = world({ outbound: false });
  Object.assign(number(db), {
    status: state === "not_live" ? "provisioning" : state === "suspended" ? "suspended" : "active",
    inbound_enabled: state === "live",
    connection_id: "conn_new",
    agent_config_id: "agent_new",
    provider_deployment_id: "dep-live",
    verified_deployment_id: state === "not_live" ? null : "dep-live",
    verified_sarvam_app_id: state === "not_live" ? null : "Customer-app-1",
    verified_sarvam_app_version: state === "not_live" ? null : 1,
  });
  sarvam.all.push({
    deployment_id: "dep-live",
    app_id: "Customer-app-1",
    app_version: 1,
    phone_numbers: [E164],
    status: "active",
    webhook_config: goodWebhook(),
    ...hostedOver,
  });
  return db;
}
const mapVersion = (db: World, version: number) => {
  agent(db)["sarvam_app_version"] = version;
  db.tables["agent_voice_language_settings"]![0]!["applied_sarvam_app_version"] = version;
};
const pipeline = (db: World, organizationId = ORG) => {
  const d: PipelineDeps = {
    loadSnapshot: async () => snapshot(),
    createDeployment: deployments.createInboundDeploymentForNumbers,
    getDeployment: async (id) => adapter().getDeployment(id),
    setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
    syncDeployments: deployments.syncAgentDeployments,
    masterAgentAppId: "Master-agent",
    now: () => NOW,
  };
  return runProvisioningPipeline(db.client, organizationId, d);
};
/** What the admin "Pause" button does (the shared function once there is one). */
async function operatorPause(db: World) {
  const shared = (
    deployments as unknown as {
      setCustomerDeploymentStatus?: (
        a: unknown,
        p: { organizationId: string; deploymentId: string; action: "pause" },
      ) => Promise<unknown>;
    }
  ).setCustomerDeploymentStatus;
  const act = shared
    ? () => shared(db.client, { organizationId: ORG, deploymentId: "dep-live", action: "pause" })
    : () => adapter().setDeploymentStatus("dep-live", "pause");
  return act().then(
    () => "paused" as const,
    (e: Error) => e.message,
  );
}
/** Runs the operator's pause while `request` is in flight; a pause that "worked" must stick. */
async function pauseDuring(db: World, request: string, work: () => Promise<unknown>) {
  let outcome: string | null = null;
  sarvam.before = async (r) => {
    if (r !== request || outcome !== null) return;
    outcome = "starting";
    outcome = await operatorPause(db);
  };
  await work().catch(() => undefined);
  assert.ok(outcome, "the operator acted while the work was in flight");
  if (outcome === "paused") assert.equal(hosted().status, "paused", "the pause was undone");
  else assert.match(outcome, /another change/i);
}
const rotationDeps = (): WebhookRotationDeps => ({
  getDeployment: async (id) => adapter().getDeployment(id),
  setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
  updateWebhook: async (id, webhook) =>
    adapter().updateInboundDeployment(id, { webhookConfig: webhook }),
  webhookUrl: () => sarvamOutboundWebhookUrl(),
});

describe("1. conflicting changes to one deployment are serialized", () => {
  test("a pause pressed during a version sync is not undone", async () => {
    const db = customer("not_live");
    mapVersion(db, 2);
    await pauseDuring(db, "PATCH one", () =>
      deployments.syncAgentDeployments(db.client, "agent_new"),
    );
  });

  test("a pause pressed while a number is being activated is not undone", async () => {
    const db = customer("not_live");
    await pauseDuring(db, "PUT status", () => pipeline(db));
  });

  test("a pause pressed during a webhook update is not undone", async () => {
    const db = customer("live", { webhook_config: { url: "https://clickai.example/old" } });
    await pauseDuring(db, "PATCH one", () =>
      rotateDeploymentWebhook(
        db.client,
        { organizationId: ORG, confirmPause: true },
        rotationDeps(),
      ),
    );
  });

  test("two syncs at once never edit an active deployment", async () => {
    const db = customer("not_live");
    mapVersion(db, 2);
    await Promise.allSettled([
      deployments.syncAgentDeployments(db.client, "agent_new"),
      deployments.syncAgentDeployments(db.client, "agent_new"),
    ]);
    assert.equal(sarvam.refusedEdits, 0);
    assert.deepEqual([hosted().app_version, hosted().status], [2, "active"]);
  });
});

describe("2. a live or switched-off number's agent changes only through verification", () => {
  for (const state of ["live", "inbound_off", "suspended"] as const) {
    test(`${state}: a sync never moves the deployment to an unverified version`, async () => {
      const db = customer(state);
      mapVersion(db, 2); // e.g. a template mapping copied the new version onto the agent
      await deployments.syncAgentDeployments(db.client, "agent_new");
      assert.deepEqual(sarvam.writes, []);
      assert.equal(hosted().app_version, 1);
    });

    test(`${state}: the mapping cannot be changed directly`, async () => {
      const db = customer(state);
      await assert.rejects(
        applySarvamAgentMapping(db.client, {
          agentConfigId: "agent_new",
          sarvamAppId: "Customer-app-1",
          sarvamAppVersion: 2,
          masterAgentAppId: "Master-agent",
        }),
        /Re-verify|switch|live/i,
      );
      assert.equal(agent(db)["sarvam_app_version"], 1);
    });
  }

  test("the verify-first move of a live number still works", async () => {
    const db = customer("live");
    const live: LiveNumber = {
      id: "num_new",
      e164: E164,
      organizationId: ORG,
      deploymentId: "dep-live",
    };
    const result = await remapLiveAgent(
      db.client,
      {
        organizationId: ORG,
        agentConfigId: "agent_new",
        number: live,
        appId: "Customer-app-1",
        appVersion: 2,
      },
      {
        getDeployment: async (id) => adapter().getDeployment(id),
        setDeploymentAppVersion: (id, v) => deployments.setDeploymentAppVersion(adapter(), id, v),
        setDeploymentStatus: (id, action) => adapter().setDeploymentStatus(id, action),
        masterAgentAppId: "Master-agent",
        now: () => NOW,
      },
    );
    assert.equal(result.outcome, "verified", result.detail);
    assert.deepEqual([agent(db)["sarvam_app_version"], hosted().app_version], [2, 2]);
    assert.equal((await admission(db)).admitted, true);
  });

  const admission = (db: World) =>
    checkInboundAdmission(db.client, { organizationId: ORG, agentConfigId: "agent_new" });

  test("the operator bridge cannot move a live customer off its verified version", async () => {
    const db = customer("live");
    const ADMIN = "00000000-0000-0000-0000-0000000000bb";
    db.tables["platform_admins"] = [{ user_id: ADMIN, role: "admin", is_active: true }];
    // The credential was replaced, so a person's retry parks the job at the agent step.
    db.tables["sarvam_agent_integrations"]![0]!["status"] = "disabled";
    const retry = () =>
      runProvisioning(
        db.client,
        { organizationId: ORG, trigger: "admin_retry", force: true },
        (_a, o) => pipeline(db, o),
        () => NOW,
      );
    await retry();
    const job = db.tables["provisioning_runs"]![0]!;
    assert.equal(job["current_step"], "waiting_for_integration_credential");
    assert.equal((await admission(db)).admitted, true, "answering before the bridge acts");
    const bridge: WorkOrderDeps = {
      loadSnapshot: async () => snapshot(),
      baseUrl: "https://clickai.example",
      masterAgentAppId: "Master-agent",
      masterAgentVersion: 2,
      resume: retry,
      now: () => NOW,
    };
    const token = await issueBridgeToken(db.client, {
      createdBy: ADMIN,
      runId: String(job["id"]),
      now: NOW,
    });
    const auth = (await authenticateBridge(db.client, `Bearer ${token.token}`, NOW)) as Extract<
      BridgeAuth,
      { ok: true }
    >;
    const call = (name: string, args: Record<string, unknown>) =>
      handleBridgeRpc(db.client, auth, bridge, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
    await call("report_tools_created", {
      workOrderId: job["id"],
      agentId: "Customer-app-1",
      clonedFrom: { agentId: "Master-agent", version: 2 },
      tools: [...CLICKAI_TOOL_NAMES],
    });
    const order = await getWorkOrder(db.client, String(job["id"]), bridge);
    await call("submit_agent_result", {
      workOrderId: job["id"],
      agentId: "Customer-app-1",
      version: 2,
      fingerprint: order.fingerprint,
      toolAuth: toolEvidence(),
    });
    assert.equal(agent(db)["sarvam_app_version"], 1);
    assert.deepEqual(await admission(db).then((a) => a.admitted), true);
  });

  test("a live version move cut off after Sarvam accepted it is completed by running it again", async () => {
    const db = customer("live", { app_version: 2 }); // Sarvam moved; ClickAI never saved it
    const result = await remapLiveAgent(
      db.client,
      {
        organizationId: ORG,
        agentConfigId: "agent_new",
        number: { id: "num_new", e164: E164, organizationId: ORG, deploymentId: "dep-live" },
        appId: "Customer-app-1",
        appVersion: 2,
      },
      {
        getDeployment: async (id) => adapter().getDeployment(id),
        setDeploymentAppVersion: (id, v) => deployments.setDeploymentAppVersion(adapter(), id, v),
        setDeploymentStatus: (id, action) => adapter().setDeploymentStatus(id, action),
        masterAgentAppId: "Master-agent",
        now: () => NOW,
      },
    );
    assert.equal(result.outcome, "verified", result.detail);
    assert.deepEqual(sarvam.writes, [], "nothing left to change at Sarvam");
    assert.equal(number(db)["verified_sarvam_app_version"], 2);
  });
});

describe("2b. a retry never writes verification from before a concurrent version move", () => {
  const move = (db: World) =>
    remapLiveAgent(
      db.client,
      {
        organizationId: ORG,
        agentConfigId: "agent_new",
        number: { id: "num_new", e164: E164, organizationId: ORG, deploymentId: "dep-live" },
        appId: "Customer-app-1",
        appVersion: 2,
      },
      {
        getDeployment: async (id) => adapter().getDeployment(id),
        setDeploymentAppVersion: (id, v) => deployments.setDeploymentAppVersion(adapter(), id, v),
        setDeploymentStatus: (id, action) => adapter().setDeploymentStatus(id, action),
        masterAgentAppId: "Master-agent",
        now: () => NOW,
      },
    );
  /** Both are done: a verified move is still verified, and the line still answers. */
  const consistent = async (db: World) => {
    const mapped = agent(db)["sarvam_app_version"];
    assert.equal(hosted().app_version, mapped);
    assert.equal(number(db)["verified_sarvam_app_version"], mapped);
    const result = await checkInboundAdmission(db.client, {
      organizationId: ORG,
      agentConfigId: "agent_new",
    });
    assert.equal(result.admitted, true, JSON.stringify(result));
  };

  test("the move happens while the retry waits for Sarvam's answer", async () => {
    const db = customer("live");
    let moved: unknown = null;
    // The reply to the retry's read is held back while the version move is attempted.
    let first = true;
    const run = runProvisioningPipeline(db.client, ORG, {
      loadSnapshot: async () => snapshot(),
      createDeployment: deployments.createInboundDeploymentForNumbers,
      getDeployment: async (id) => {
        const answer = await adapter().getDeployment(id);
        if (first) {
          first = false;
          moved = await move(db).then(
            (r) => r.outcome,
            (e: Error) => e.message,
          );
        }
        return answer;
      },
      setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
      syncDeployments: deployments.syncAgentDeployments,
      masterAgentAppId: "Master-agent",
      now: () => NOW,
    });
    await run;
    assert.ok(moved);
    await consistent(db);
  });

  test("the move happens before the retry reaches Sarvam", async () => {
    const db = customer("live");
    await runProvisioningPipeline(db.client, ORG, {
      loadSnapshot: async () => {
        await move(db); // after the retry read the agent, before it reads the deployment
        return snapshot();
      },
      createDeployment: deployments.createInboundDeploymentForNumbers,
      getDeployment: async (id) => adapter().getDeployment(id),
      setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
      syncDeployments: deployments.syncAgentDeployments,
      masterAgentAppId: "Master-agent",
      now: () => NOW,
    });
    await consistent(db);
  });
});

describe("2c. a mapping cannot change underneath an activation", () => {
  test("a version registered while the number is going live never leaves it live and unverified", async () => {
    const db = customer("not_live");
    let registered: string | null = null;
    sarvam.before = async (r) => {
      if (r !== "PUT status" || registered !== null || hosted().status !== "paused") return;
      registered = "starting";
      registered = await applySarvamAgentMapping(db.client, {
        agentConfigId: "agent_new",
        sarvamAppId: "Customer-app-1",
        sarvamAppVersion: 2,
        masterAgentAppId: "Master-agent",
      }).then(
        () => "changed",
        (e: Error) => e.message,
      );
    };
    await pipeline(db);
    assert.ok(registered, "the registration happened while activation was in flight");
    if (number(db)["status"] === "active")
      assert.equal(number(db)["verified_sarvam_app_version"], agent(db)["sarvam_app_version"]);
  });
});

describe("3. resuming after a webhook update respects a switched-off number", () => {
  for (const state of ["inbound_off", "suspended"] as const)
    test(`${state}: the deployment is not resumed`, async () => {
      const db = customer(state, { status: "paused" });
      number(db)["metadata"] = {
        sarvam_webhook_recovery: {
          deploymentId: "dep-live",
          originalStatus: "active",
          appId: "Customer-app-1",
          appVersion: 1,
          state: "recovery_required",
          recordedAt: NOW.toISOString(),
        },
      };
      await resumeAfterFailedRotation(db.client, { organizationId: ORG }, rotationDeps());
      assert.equal(hosted().status, "paused");
      assert.deepEqual(sarvam.writes, []);
    });
});

describe("4. recovery adopts only an unambiguous deployment of this number", () => {
  const ready = () => {
    const db = world({ outbound: false });
    Object.assign(number(db), { connection_id: "conn_new", agent_config_id: "agent_new" });
    return db;
  };
  const found = (id: string, over: Partial<Dep> = {}) =>
    sarvam.all.push({
      deployment_id: id,
      app_id: "Customer-app-1",
      app_version: 1,
      phone_numbers: [E164],
      status: "active",
      ...over,
    });
  const create = (db: World) =>
    deployments.createInboundDeploymentForNumbers(db.client, {
      phoneNumberIds: ["num_new"],
      name: "x",
    });

  test("exactly one deployment of this agent for exactly this number is adopted", async () => {
    const db = ready();
    found("dep-a");
    assert.equal((await create(db)).outcome, "adopted");
    assert.deepEqual(sarvam.writes, []);
  });

  test("two deployments routing the number: neither is picked", async () => {
    const db = ready();
    found("dep-a");
    found("dep-b", { status: "paused" });
    await assert.rejects(create(db), /already routes/);
    assert.equal(number(db)["provider_deployment_id"], null);
    assert.deepEqual(sarvam.writes, []);
  });

  test("a deployment that also routes someone else's number is not adopted", async () => {
    const db = ready();
    found("dep-a", { phone_numbers: [E164, "+917900000001"] });
    await assert.rejects(create(db), /already routes/);
    assert.equal(number(db)["provider_deployment_id"], null);
  });

  for (const [what, over] of [
    ["another agent", { app_id: "Other-app" }],
    ["another number only", { phone_numbers: ["+917900000001"] }],
  ] as const)
    test(`a recorded deployment of ${what} is never paused or resumed`, async () => {
      const db = customer("not_live", over as Partial<Dep>);
      const result = await pipeline(db);
      assert.deepEqual(sarvam.writes, []);
      assert.equal(result.state, "verification_failed", result.note);
      assert.equal(number(db)["status"], "provisioning");
    });
});

describe("5. no other entry point activates a number", () => {
  test("the legacy payment orchestrator does not activate without verification", async () => {
    const legacy = (
      (await import("./provisioning-orchestrator.server.ts")) as unknown as {
        provisionOrganizationAfterPayment?: (a: unknown, o: string) => Promise<unknown>;
      }
    ).provisionOrganizationAfterPayment;
    if (!legacy) return; // removed
    const db = world({ outbound: false, toolAuth: false });
    Object.assign(number(db), { connection_id: "conn_new", agent_config_id: "agent_new" });
    await legacy(db.client, ORG);
    assert.notEqual(number(db)["status"], "active");
  });
});

describe("6. a holder whose lock lapsed cannot act or overwrite", () => {
  const ready = () => {
    const db = world({ outbound: false });
    Object.assign(number(db), { connection_id: "conn_new", agent_config_id: "agent_new" });
    return db;
  };
  const lapse = (db: World) => {
    const meta = number(db)["metadata"] as { deployment_lock: { until: string } };
    meta.deployment_lock.until = new Date(Date.now() - 1000).toISOString();
  };
  const create = (db: World) =>
    deployments.createInboundDeploymentForNumbers(db.client, {
      phoneNumberIds: ["num_new"],
      name: "x",
    });
  /** A second creator takes over while the first is stuck in `request`. */
  async function overtaken(stalledIn: "lookup" | "creation") {
    const db = ready();
    let second: unknown = null;
    const takeOver = async () => {
      if (second) return;
      second = "running";
      lapse(db);
      second = await create(db);
    };
    if (stalledIn === "lookup") sarvam.slowReply = takeOver;
    else
      sarvam.before = async (r) => {
        if (r === "POST list") await takeOver();
      };
    const first = await create(db).then(
      (r) => r,
      (e: Error) => e,
    );
    return { db, first, second: second as { deploymentId: string } };
  }

  test("stalled while looking Sarvam up: it creates nothing afterwards", async () => {
    const { db, second } = await overtaken("lookup");
    assert.equal(sarvam.all.length, 1);
    assert.equal(number(db)["provider_deployment_id"], second.deploymentId);
  });

  test("stalled while creating: it does not overwrite the newer holder's record", async () => {
    const { db, first, second } = await overtaken("creation");
    assert.equal(number(db)["provider_deployment_id"], second.deploymentId);
    assert.ok(first instanceof Error, "the stale holder is told");
  });
});

describe("7. a number moved to another customer takes nothing with it", () => {
  const ORG3 = "org_third";
  async function moved() {
    const db = customer("not_live");
    hosted().status = "paused";
    Object.assign(number(db), {
      sarvam_number_confirmed_at: "2026-11-14T09:00:00Z",
      deployment_verified_at: "2026-11-14T09:00:00Z",
    });
    db.tables["organizations"]!.push({ id: ORG3, lifecycle_status: "setup_paid" });
    db.tables["agent_configs"]!.push({
      id: "agent_third",
      organization_id: ORG3,
      business_id: "biz_third",
      sarvam_app_id: "Third-app",
      sarvam_app_version: 1,
    });
    db.tables["telephony_connections"]!.push({
      id: "conn_third",
      organization_id: ORG3,
      provider: "sarvam",
      provider_connection_id: "conn-shared",
    });
    db.tables["sarvam_agent_integrations"]!.push({
      id: "int_third",
      organization_id: ORG3,
      agent_config_id: "agent_third",
      status: "active",
      role: "inbound",
      expires_at: null,
    });
    db.tables["agent_voice_language_settings"]!.push({
      ...db.tables["agent_voice_language_settings"]![0]!,
      id: "vl_third",
      organization_id: ORG3,
      agent_config_id: "agent_third",
      applied_sarvam_app_id: "Third-app",
    });
    confirmToolAuth(db, "Third-app", 1, ORG3);
    await assignment.assignNumberToOrganization(db.client, {
      numberId: "num_new",
      toOrgId: ORG3,
      expectedOrgId: ORG,
    });
    return db;
  }

  test("the old customer's deployment, verification and confirmation are dropped", async () => {
    const db = await moved();
    for (const field of [
      "provider_deployment_id",
      "verified_deployment_id",
      "verified_sarvam_app_id",
      "verified_sarvam_app_version",
      "deployment_verified_at",
      "sarvam_number_confirmed_at",
    ])
      assert.equal(number(db)[field] ?? null, null, field);
  });

  test("the new customer's provisioning never touches the old customer's deployment", async () => {
    const db = await moved();
    number(db)["sarvam_number_confirmed_at"] = "2026-11-28T09:00:00Z"; // confirmed again
    await pipeline(db, ORG3);
    assert.deepEqual(sarvam.writes, []);
    assert.deepEqual([hosted().status, hosted().app_id], ["paused", "Customer-app-1"]);
    assert.notEqual(number(db)["status"], "active");
  });

  test("one customer's agent cannot be remapped in another's name", async () => {
    const db = customer("not_live");
    await assert.rejects(
      applySarvamAgentMapping(db.client, {
        agentConfigId: "agent_new",
        organizationId: OTHER,
        sarvamAppId: "Customer-app-1",
        sarvamAppVersion: 2,
        masterAgentAppId: "Master-agent",
      }),
      /does not belong/,
    );
    assert.equal(agent(db)["sarvam_app_version"], 1);
  });
});

describe("6. defects reproduced by the final safety audit", () => {
  const marker = (db: World) => recoveryMarkerOf(number(db)["metadata"]);
  const sync = async (db: World) =>
    (await deployments.syncAgentDeployments(db.client, "agent_new")).items[0]!;
  const move = async (db: World, appVersion: number) =>
    remapLiveAgent(
      db.client,
      {
        organizationId: ORG,
        agentConfigId: "agent_new",
        number: { id: "num_new", e164: E164, organizationId: ORG, deploymentId: "dep-live" },
        appId: "Customer-app-1",
        appVersion,
      },
      await defaultLiveRemapDeps(),
    );
  const admitted = async (db: World) =>
    (await checkInboundAdmission(db.client, { organizationId: ORG, agentConfigId: "agent_new" }))
      .admitted;
  const recover = (db: World) =>
    resumeAfterFailedRotation(db.client, { organizationId: ORG }, rotationDeps());
  const byAdmin = (db: World, action: "pause" | "resume") =>
    deployments.setCustomerDeploymentStatus(db.client, {
      organizationId: ORG,
      deploymentId: "dep-live",
      action,
    });
  /** A "PUT status" for a paused deployment is the resume. */
  const isResume = (request: string) => request === "PUT status" && hosted().status === "paused";
  const failResume = (times: number) => {
    let failed = 0;
    sarvam.before = (r) => {
      if (isResume(r) && failed < times) {
        failed++;
        throw new Error("network down");
      }
    };
  };
  const healthy = () => {
    sarvam.before = () => undefined;
  };
  /**
   * What stays on record (ClickAI and Sarvam) if the process dies as it is about to send
   * `at`: the work runs on, then everything is rewound to that moment, five minutes later
   * (the dead holder's lock has lapsed).
   */
  async function crashAt(db: World, at: (r: string) => boolean, work: () => Promise<unknown>) {
    let kept: { tables: World["tables"]; all: Dep[] } | null = null;
    sarvam.before = (r) => {
      if (!kept && at(r))
        kept = { tables: structuredClone(db.tables), all: structuredClone(sarvam.all) };
    };
    await work().catch(() => undefined);
    assert.ok(kept, "the crash point was reached");
    const { tables, all } = kept as { tables: World["tables"]; all: Dep[] };
    for (const [name, rows] of Object.entries(tables))
      db.tables[name]!.splice(0, db.tables[name]!.length, ...rows);
    sarvam.all = all;
    sarvam.writes.length = 0;
    delete (number(db)["metadata"] as Record<string, unknown> | undefined)?.["deployment_lock"];
    healthy();
  }

  describe("C1 a reassignment during creation records nothing for the new customer", () => {
    const create = (db: World) =>
      deployments.createInboundDeploymentForNumbers(db.client, {
        phoneNumberIds: ["num_new"],
        name: "x",
      });
    const fresh = () => {
      const db = customer("not_live");
      sarvam.all = [];
      Object.assign(number(db), { provider_deployment_id: null });
      return db;
    };

    test("while Sarvam is creating the deployment, the reassignment is refused", async () => {
      const db = fresh();
      let attempt = "";
      sarvam.before = async (r) => {
        if (r !== "POST list" || attempt) return;
        attempt = "started";
        attempt = await assignment
          .assignNumberToOrganization(db.client, {
            numberId: "num_new",
            toOrgId: OTHER,
            expectedOrgId: ORG,
          })
          .then(
            () => "moved",
            (e: Error) => e.message,
          );
      };
      await create(db);
      assert.match(attempt, /Another change/);
      assert.deepEqual(
        [number(db)["organization_id"], number(db)["provider_deployment_id"]],
        [ORG, "dep-1"],
      );
    });

    test("an owner changed by another writer during creation gets nothing recorded", async () => {
      const db = fresh();
      sarvam.before = (r) => {
        if (r === "POST list") number(db)["organization_id"] = OTHER;
      };
      await assert.rejects(create(db), /was not recorded/);
      assert.equal(number(db)["provider_deployment_id"] ?? null, null);
      await assert.rejects(
        deployments.setCustomerDeploymentStatus(db.client, {
          organizationId: OTHER,
          deploymentId: "dep-1",
          action: "pause",
        }),
        /does not belong/,
      );
      // A retry for the new owner never takes over the old owner's deployment.
      sarvam.before = () => undefined;
      await create(db).catch(() => undefined);
      assert.notEqual(number(db)["provider_deployment_id"], "dep-1");
    });

    test("while an existing deployment is being adopted", async () => {
      const db = fresh();
      sarvam.all.push({
        deployment_id: "dep-lost",
        app_id: "Customer-app-1",
        app_version: 1,
        phone_numbers: [E164],
        status: "active",
      });
      // The reassignment commits after the last ownership check, just before the write.
      const client = db.client as unknown as { from: (table: string) => unknown };
      const from = client.from.bind(client);
      let moved = false;
      client.from = (table: string) => {
        const query = from(table) as {
          update: (p: Record<string, unknown>) => unknown;
        };
        const update = query.update.bind(query);
        query.update = (payload) => {
          if ("provider_deployment_id" in payload && !moved) {
            moved = true;
            Object.assign(number(db), { organization_id: OTHER });
          }
          return update(payload);
        };
        return query;
      };
      await assert.rejects(create(db), /was not recorded/);
      assert.ok(moved);
      assert.equal(number(db)["provider_deployment_id"] ?? null, null);
    });
  });

  describe("C2 a failed resume during a live version move", () => {
    test("once: the line is put back, answering, with its verification", async () => {
      const db = customer("live");
      failResume(1);
      const result = await move(db, 2);
      assert.equal(result.outcome, "rolled_back", result.detail);
      assert.deepEqual([hosted().status, hosted().app_version], ["active", 1]);
      assert.equal(number(db)["verified_sarvam_app_version"], 1);
      assert.equal(await admitted(db), true);
      assert.equal(marker(db), null);
    });

    test("every time: recovery is on record, verification kept, nothing called verified", async () => {
      const db = customer("live");
      failResume(Infinity);
      const result = await move(db, 2);
      assert.equal(result.outcome, "recovery_required", result.detail);
      assert.deepEqual([hosted().status, hosted().app_version], ["paused", 1]);
      assert.equal(number(db)["verified_sarvam_app_version"], 1);
      assert.equal(agent(db)["sarvam_app_version"], 1);
      assert.equal(marker(db)?.state, "recovery_required");
      // Repeated attempts while Sarvam is still failing change nothing for the worse.
      for (const version of [2, 1, 2]) {
        assert.equal((await move(db, version)).outcome, "recovery_required");
        assert.deepEqual([hosted().status, hosted().app_version], ["paused", 1]);
        assert.equal(number(db)["verified_sarvam_app_version"], 1);
        assert.ok(marker(db));
      }
      healthy();
      const retried = await move(db, 2);
      assert.equal(retried.outcome, "verified", retried.detail);
      assert.deepEqual([hosted().status, hosted().app_version], ["active", 2]);
      assert.equal(marker(db), null);
      assert.equal(await admitted(db), true);
    });

    test("recorded recovery can be run with Resume deployment", async () => {
      const db = customer("live");
      failResume(Infinity);
      await move(db, 2);
      healthy();
      assert.equal((await recover(db)).outcome, "resumed");
      assert.equal(hosted().status, "active");
      assert.equal(marker(db), null);
    });

    const crashPoints = [
      ["after the pause, before the edit", (r: string) => r === "PATCH one"],
      ["after the edit, before the resume", isResume],
    ] as const;
    for (const [point, at] of crashPoints)
      for (const retry of [1, 2])
        test(`crash ${point}: asking for v${retry} again converges`, async () => {
          const db = customer("live");
          await crashAt(db, at, () => move(db, 2));
          assert.equal(hosted().status, "paused");
          const result = await move(db, retry);
          assert.equal(result.outcome, "verified", result.detail);
          assert.deepEqual([hosted().status, hosted().app_version], ["active", retry]);
          assert.equal(number(db)["verified_sarvam_app_version"], retry);
          assert.equal(marker(db), null);
          assert.equal(await admitted(db), true);
        });

    test("crash after the edit, and Sarvam refusing to undo it: blocked, on record, then converges", async () => {
      const db = customer("live");
      await crashAt(db, isResume, () => move(db, 2));
      sarvam.before = (r) => {
        if (r === "PATCH one") throw new Error("network down");
      };
      const result = await move(db, 1);
      assert.equal(result.outcome, "blocked", result.detail);
      assert.deepEqual([hosted().status, hosted().app_version], ["paused", 2]);
      assert.equal(await admitted(db), false, "an unverified version is never served");
      assert.ok(marker(db));
      healthy();
      assert.equal((await move(db, 1)).outcome, "verified");
      assert.deepEqual([hosted().status, hosted().app_version], ["active", 1]);
      assert.equal(await admitted(db), true);
    });

    test("crash after the edit: Resume deployment never resumes the unverified version", async () => {
      const db = customer("live");
      await crashAt(db, isResume, () => move(db, 2));
      const result = await recover(db);
      assert.equal(result.outcome, "refused");
      assert.match(result.detail, /Re-verify/);
      assert.equal(hosted().status, "paused");
      assert.deepEqual(sarvam.writes, []);
    });

    test("a number switched off during the move is not resumed behind the person's back", async () => {
      const db = customer("live");
      let failed = false;
      sarvam.before = (r) => {
        if (!isResume(r) || failed) return;
        failed = true;
        number(db)["inbound_enabled"] = false;
        throw new Error("network down");
      };
      const result = await move(db, 2);
      assert.equal(result.outcome, "recovery_required", result.detail);
      assert.equal(hosted().status, "paused");
    });

    test("a person's pause settles the recovery: a later move does not resume it", async () => {
      const db = customer("live");
      await crashAt(
        db,
        (r) => r === "PATCH one",
        () => move(db, 2),
      );
      await byAdmin(db, "pause");
      sarvam.writes.length = 0;
      assert.equal(marker(db), null);
      const result = await move(db, 2);
      // Moved and verified while paused (the line a person paused stays paused): the one write
      // is the version edit, never a resume.
      assert.equal(result.outcome, "verified", result.detail);
      assert.equal(hosted().status, "paused");
      assert.deepEqual(sarvam.writes, ["PATCH dep-live"]);
      assert.equal(number(db)["verified_sarvam_app_version"], 2);
    });

    test("if the recovery cannot be recorded, nothing is paused", async () => {
      const db = customer("live");
      sarvam.before = (r) => {
        if (r === "GET one") db.failNext("phone_numbers", "update", { message: "db down" });
      };
      const result = await move(db, 2);
      assert.equal(result.outcome, "rolled_back", result.detail);
      assert.deepEqual(sarvam.writes, []);
      assert.equal(number(db)["verified_sarvam_app_version"], 1);
    });
  });

  describe("C3 a failed resume during a sync", () => {
    const drifted = () => customer("live", { webhook_config: undefined });

    test("is on record, and no later sync says in_sync until the line is back", async () => {
      const db = drifted();
      failResume(Infinity);
      const first = await sync(db);
      assert.equal(first.action, "error");
      assert.match(first.detail!, /Resume deployment/);
      assert.equal(marker(db)?.state, "recovery_required");
      healthy();
      sarvam.writes.length = 0;
      for (let i = 0; i < 3; i++) {
        const again = await sync(db);
        assert.equal(again.action, "error");
        assert.match(again.detail!, /Resume deployment/);
      }
      assert.deepEqual(sarvam.writes, [], "a retry changes nothing by itself");
      assert.equal(number(db)["verified_sarvam_app_version"], 1);
      const rotation = await rotateDeploymentWebhook(
        db.client,
        { organizationId: ORG, confirmPause: true },
        rotationDeps(),
      );
      assert.equal(rotation.outcome, "recovery_required");
      assert.equal((await recover(db)).outcome, "resumed");
      assert.equal((await sync(db)).action, "in_sync");
      assert.deepEqual([hosted().status, marker(db)], ["active", null]);
    });

    const crashPoints = [
      ["after the pause", (r: string) => r === "PATCH one"],
      ["before the resume", isResume],
    ] as const;
    for (const [point, at] of crashPoints)
      test(`crash ${point}: not in_sync, and recoverable`, async () => {
        const db = drifted();
        await crashAt(db, at, () => sync(db));
        assert.equal((await sync(db)).action, "error");
        assert.equal(hosted().status, "paused");
        assert.equal((await recover(db)).outcome, "resumed");
        const after = await sync(db);
        assert.notEqual(after.action, "error", after.detail);
        assert.equal(hosted().status, "active");
        assert.equal((await sync(db)).action, "in_sync");
      });

    test("crash after a version correction: recoverable on the verified version", async () => {
      const db = customer("live");
      mapVersion(db, 2);
      number(db)["verified_sarvam_app_version"] = 2;
      await crashAt(db, isResume, () => sync(db));
      assert.equal((await recover(db)).outcome, "resumed");
      assert.deepEqual([hosted().status, hosted().app_version], ["active", 2]);
    });

    for (const [point, at] of crashPoints)
      test(`a sync of a number not yet live that died ${point}: provisioning finishes it`, async () => {
        const db = customer("not_live");
        mapVersion(db, 2);
        confirmToolAuth(db, "Customer-app-1", 2, ORG);
        await crashAt(db, at, () => sync(db));
        assert.ok(marker(db));
        await pipeline(db);
        assert.deepEqual(
          [number(db)["status"], hosted().status, hosted().app_version, marker(db)],
          ["active", "active", 2, null],
        );
      });

    test("someone resumed it in Sarvam: the next sync confirms that and clears the record", async () => {
      const db = drifted();
      failResume(Infinity);
      await sync(db);
      healthy();
      hosted().status = "active";
      assert.notEqual((await sync(db)).action, "error");
      assert.equal(marker(db), null);
    });

    test("a live number paused at Sarvam is never reported in_sync", async () => {
      const db = customer("live", { status: "paused" });
      const item = await sync(db);
      assert.equal(item.action, "error");
      assert.match(item.detail!, /paused/);
      assert.deepEqual(sarvam.writes, []);
    });

    test("a live paused deployment that is edited is not reported as done", async () => {
      const db = customer("live", { status: "paused", webhook_config: undefined });
      const item = await sync(db);
      assert.equal(item.action, "error");
      assert.match(item.detail!, /paused/);
      assert.equal(hosted().status, "paused");
    });

    test("a paused deployment of a number that is not live is still in_sync", async () => {
      const db = customer("not_live", { status: "paused" });
      assert.equal((await sync(db)).action, "in_sync");
    });

    test("an admin's pause settles the record; only their resume brings it back", async () => {
      const db = drifted();
      failResume(Infinity);
      await sync(db);
      healthy();
      await byAdmin(db, "pause");
      assert.equal(marker(db), null);
      assert.equal((await sync(db)).action, "error");
      assert.equal(hosted().status, "paused");
      await byAdmin(db, "resume");
      assert.equal((await sync(db)).action, "in_sync");
    });

    test("an admin's resume clears the record", async () => {
      const db = drifted();
      failResume(Infinity);
      await sync(db);
      healthy();
      await byAdmin(db, "resume");
      assert.equal(marker(db), null);
    });

    test("a failed edit is resumed, reported, and leaves nothing owed", async () => {
      const db = drifted();
      sarvam.before = (r) => {
        if (r === "PATCH one") throw new Error("network down");
      };
      assert.equal((await sync(db)).action, "error");
      assert.deepEqual([hosted().status, marker(db)], ["active", null]);
    });

    for (const [name, lands] of [
      ["did not take effect", false],
      ["took effect", true],
    ] as const)
      test(`a failed pause that ${name}`, async () => {
        const db = drifted();
        sarvam.before = (r) => {
          if (r !== "PUT status" || hosted().status !== "active") return;
          if (lands) hosted().status = "paused";
          throw new Error("network down");
        };
        assert.equal((await sync(db)).action, "error");
        assert.equal(Boolean(marker(db)), lands);
        if (lands) assert.equal((await sync(db)).action, "error");
      });

    test("if the recovery cannot be recorded, nothing is paused", async () => {
      const db = drifted();
      sarvam.before = (r) => {
        if (r === "GET one") db.failNext("phone_numbers", "update", { message: "db down" });
      };
      assert.equal((await sync(db)).action, "error");
      assert.deepEqual(sarvam.writes, []);
    });
  });

  describe("C4 activation and provisioning", () => {
    /** The admin "Activate" button: the shared function, or what the button did before it. */
    const activate = (db: World) => {
      const shared = (
        assignment as unknown as {
          activateAssignedNumber?: (
            a: unknown,
            p: { numberId: string; expectedOrgId: string },
          ) => Promise<unknown>;
        }
      ).activateAssignedNumber;
      const act = shared
        ? () => shared(db.client, { numberId: "num_new", expectedOrgId: ORG })
        : async () => {
            if (number(db)["status"] === "active") throw new Error("This number is already active");
            if (number(db)["status"] === "released") throw new Error("A released number");
            Object.assign(number(db), { status: "active" });
          };
      return act().then(
        () => "activated" as const,
        (e: Error) => e.message,
      );
    };

    test("pressed while the job holds the deployment paused: refused, and the job finishes", async () => {
      const db = customer("not_live");
      let outcome: string | null = null;
      sarvam.before = async (r) => {
        if (r !== "GET one" || hosted().status !== "paused" || outcome !== null) return;
        outcome = "starting";
        outcome = await activate(db);
      };
      await pipeline(db);
      assert.match(String(outcome), /another change/i);
      assert.deepEqual([number(db)["status"], hosted().status], ["active", "active"]);
    });

    test("after a job died holding it paused: refused, not resumed, and a retry finishes it", async () => {
      const db = customer("not_live");
      await crashAt(db, isResume, () => pipeline(db));
      assert.equal(hosted().status, "paused");
      assert.match(await activate(db), /paused/);
      assert.notEqual(number(db)["status"], "active");
      assert.deepEqual(sarvam.writes, [], "the person's click resumes nothing");
      await pipeline(db);
      assert.deepEqual([number(db)["status"], hosted().status], ["active", "active"]);
    });

    test("a deployment a person paused stays paused and the number is not called active", async () => {
      const db = customer("not_live", { status: "paused" });
      assert.match(await activate(db), /paused/);
      assert.equal(number(db)["status"], "provisioning");
      await byAdmin(db, "resume");
      assert.equal(await activate(db), "activated");
    });

    test("refused when Sarvam cannot confirm the deployment", async () => {
      const db = customer("not_live");
      sarvam.before = () => {
        throw new Error("network down");
      };
      assert.notEqual(await activate(db), "activated");
      assert.equal(number(db)["status"], "provisioning");
    });

    test("an active deployment, or none yet, activates as before", async () => {
      const db = customer("suspended");
      assert.equal(await activate(db), "activated");
      assert.equal(number(db)["status"], "active");
      const bare = customer("not_live");
      number(bare)["provider_deployment_id"] = null;
      assert.match(await activate(bare), /not the one on record/);
      sarvam.all = [];
      assert.equal(await activate(bare), "activated");
      assert.deepEqual(sarvam.writes, []);
    });

    test("already active and released numbers are still refused", async () => {
      assert.match(await activate(customer("live")), /already active/);
      const db = customer("not_live");
      number(db)["status"] = "released";
      assert.match(await activate(db), /released/);
    });
  });

  describe("C5 a released number's deployment is never changed", () => {
    function withReleased(db: World) {
      db.tables["phone_numbers"]!.push({
        id: "num_released",
        e164: "+917900000003",
        status: "released",
        provider: "sarvam",
        organization_id: ORG,
        agent_config_id: "agent_new",
        connection_id: "conn_new",
        provider_deployment_id: "dep-old",
        inbound_enabled: false,
      });
      sarvam.all.push({
        deployment_id: "dep-old",
        app_id: "Customer-app-1",
        app_version: 1,
        phone_numbers: ["+917900000003"],
        status: "active",
      });
    }
    const old = () => [hosted("dep-old").status, hosted("dep-old").app_version];
    const touchedOld = () => sarvam.writes.filter((w) => w.includes("dep-old"));

    test("by a provisioning run on the customer's new number", async () => {
      const db = customer("not_live");
      mapVersion(db, 2);
      confirmToolAuth(db, "Customer-app-1", 2, ORG);
      withReleased(db);
      await pipeline(db);
      assert.deepEqual(touchedOld(), []);
      assert.deepEqual(old(), ["active", 1]);
      assert.equal(hosted().app_version, 2, "the new number is still brought up to date");
    });

    test("by an admin sync", async () => {
      const db = customer("not_live");
      number(db)["status"] = "released";
      mapVersion(db, 2);
      assert.deepEqual(await deployments.syncAgentDeployments(db.client, "agent_new"), {
        items: [],
      });
      assert.deepEqual(sarvam.writes, []);
    });

    test("when the number is released while the sync is reading it", async () => {
      const db = customer("not_live");
      mapVersion(db, 2);
      sarvam.before = (r) => {
        if (r === "GET one") number(db)["status"] = "released";
      };
      await deployments.syncAgentDeployments(db.client, "agent_new");
      assert.deepEqual(sarvam.writes, []);
    });
  });
});

describe("8. number handling: reassign, suspend and release (H1-H3)", () => {
  const THIRD = "org_third";
  const move = (db: World, expectedOrgId: string | null = ORG, toOrgId: string = OTHER) =>
    assignment.assignNumberToOrganization(db.client, {
      numberId: "num_new",
      toOrgId,
      expectedOrgId,
    });
  const suspend = (db: World, expectedOrgId: string | null = ORG) =>
    assignment.suspendAssignedNumber(db.client, {
      numberId: "num_new",
      expectedOrgId,
      reason: "test",
    });
  const release = (db: World, expectedOrgId: string | null = ORG) =>
    assignment.releaseAssignedNumber(db.client, { numberId: "num_new", expectedOrgId });
  const outcome = (work: Promise<unknown>) =>
    work.then(
      () => "done",
      (e: Error) => e.message,
    );
  /** Everything about the number except the lock's own bookkeeping. */
  const row = (db: World) => {
    const { metadata: _metadata, updated_at: _updatedAt, ...rest } = number(db);
    return structuredClone(rest);
  };
  const lockHeld = (db: World) =>
    Boolean((number(db)["metadata"] as Record<string, unknown> | undefined)?.["deployment_lock"]);
  /** Not live, inbound off, deployment paused: the only kind of number that may move. */
  function silent() {
    const db = customer("not_live");
    hosted().status = "paused";
    return db;
  }
  /** The refusal leaves ClickAI and Sarvam exactly as they were, and holds no lock. */
  async function refused(db: World, work: () => Promise<unknown>, why: RegExp) {
    const before = row(db);
    const status = sarvam.all.map((d) => d.status);
    assert.match(await outcome(work()), why);
    assert.deepEqual(row(db), before);
    assert.deepEqual(sarvam.writes, []);
    assert.deepEqual(
      sarvam.all.map((d) => d.status),
      status,
    );
    assert.equal(lockHeld(db), false);
  }

  describe("H1 a number that can still take calls is never reassigned", () => {
    test("active, with inbound on or off", async () => {
      for (const state of ["live", "inbound_off"] as const) {
        const db = customer(state);
        hosted().status = "paused";
        await refused(db, () => move(db), /is active/);
      }
    });

    test("not active but inbound still on", async () => {
      const db = silent();
      number(db)["inbound_enabled"] = true;
      await refused(db, () => move(db), /Inbound calling is still on/);
    });

    test("an answering deployment: recorded, only verified, or only listed by Sarvam", async () => {
      for (const fields of [
        {},
        { provider_deployment_id: null },
        { provider_deployment_id: null, verified_deployment_id: null },
      ]) {
        const db = customer("not_live");
        Object.assign(number(db), { verified_deployment_id: "dep-live" }, fields);
        await refused(db, () => move(db), /dep-live can still answer/);
        sarvam.all = [];
      }
    });

    test("a status ClickAI does not know counts as answering", async () => {
      const db = customer("not_live", { status: "stopping" });
      await refused(db, () => move(db), /can still answer/);
    });

    test("Sarvam unreachable or not connected: nothing moves", async () => {
      const db = silent();
      sarvam.before = () => {
        throw new Error("network down");
      };
      await refused(db, () => move(db), /could not confirm/);
      for (const key of Object.keys(ENV).filter((k) => k.startsWith("SARVAM_")))
        delete process.env[key];
      await refused(db, () => move(db), /not connected/);
    });

    test("paused, deleted, or answering only other numbers: it moves, taking nothing", async () => {
      for (const arrange of [
        () => (hosted().status = "paused"),
        () => (sarvam.all = []),
        () => (hosted().phone_numbers = ["+917900000009"]),
      ]) {
        const db = customer("not_live");
        arrange();
        await move(db);
        assert.equal(number(db)["organization_id"], OTHER);
        assert.equal(number(db)["provider_deployment_id"], null);
        assert.equal(lockHeld(db), false);
        assert.deepEqual(sarvam.writes, [], "reassigning pauses nothing");
        sarvam.all = [];
      }
    });

    test("a pool number nobody routes is assigned", async () => {
      const db = silent();
      sarvam.all = [];
      Object.assign(number(db), {
        organization_id: null,
        status: "available",
        provider_deployment_id: null,
        verified_deployment_id: null,
      });
      await move(db, null);
      assert.equal(number(db)["organization_id"], OTHER);
    });
  });

  describe("H2 suspend and release only once Sarvam confirms it no longer answers", () => {
    const actions = [
      ["suspend", suspend, "suspended"],
      ["release", release, "released"],
    ] as const;
    for (const [name, act, status] of actions) {
      describe(name, () => {
        test("an answering deployment is paused and read back first", async () => {
          for (const state of ["live", "suspended", "not_live"] as const) {
            const db = customer(state);
            await act(db);
            assert.deepEqual(sarvam.writes, ["PUT dep-live pause"]);
            assert.equal(hosted().status, "paused");
            assert.equal(number(db)["status"], status);
            assert.equal(lockHeld(db), false);
            sarvam.writes.length = 0;
            sarvam.all = [];
          }
        });

        test("a deployment only Sarvam knows about is paused too, with the recorded one", async () => {
          const db = customer("live");
          sarvam.all.push({ ...hosted(), deployment_id: "dep-extra" });
          await act(db);
          assert.deepEqual(sarvam.writes, ["PUT dep-live pause", "PUT dep-extra pause"]);
          assert.equal(number(db)["status"], status);
        });

        test("already paused: nothing is sent to Sarvam", async () => {
          const db = silent();
          await act(db);
          assert.deepEqual(sarvam.writes, []);
          assert.equal(number(db)["status"], status);
        });

        test("the pause fails: the number is unchanged", async () => {
          const db = customer("live");
          sarvam.before = (r) => {
            if (r === "PUT status") throw new Error("network down");
          };
          const before = row(db);
          assert.match(await outcome(act(db)), /did not confirm/);
          assert.deepEqual(row(db), before);
          assert.equal(lockHeld(db), false);
        });

        test("Sarvam accepts the pause but still answers: the number is unchanged", async () => {
          const db = customer("live");
          let paused = false;
          sarvam.before = (r) => {
            if (r === "PUT status") paused = true;
            else if (paused && r === "GET one") hosted().status = "active";
          };
          const before = row(db);
          assert.match(await outcome(act(db)), /did not confirm .* paused \(active\)/);
          assert.deepEqual(row(db), before);
        });

        test("Sarvam unreachable: the number is unchanged", async () => {
          const db = customer("live");
          sarvam.before = () => {
            throw new Error("network down");
          };
          await refused(db, () => act(db), /could not confirm/);
        });

        test("a deployment that also answers another number is never paused", async () => {
          const db = customer("live", { phone_numbers: [E164, "+917900000009"] });
          await refused(db, () => act(db), /other numbers/);
        });

        test("another number's deployment is left alone", async () => {
          const db = customer("live");
          sarvam.all.push({
            ...hosted(),
            deployment_id: "dep-someone-else",
            phone_numbers: ["+917900000009"],
          });
          await act(db);
          assert.equal(hosted("dep-someone-else").status, "active");
        });

        test("a number with another provider and no deployment needs no Sarvam call", async () => {
          const db = customer("live");
          Object.assign(number(db), {
            provider: "vobiz",
            provider_deployment_id: null,
            verified_deployment_id: null,
          });
          sarvam.before = () => {
            throw new Error("no Sarvam call expected");
          };
          await act(db);
          assert.equal(number(db)["status"], status);
        });

        test("a recovery owed on the deployment can no longer resume it", async () => {
          const db = silent();
          assert.ok(
            await saveRecoveryMarker(db.client, ["num_new"], "dep-live", {
              deploymentId: "dep-live",
              originalStatus: "active",
              appId: "Customer-app-1",
              appVersion: 1,
              state: "recovery_required",
              recordedAt: NOW.toISOString(),
            }),
          );
          await act(db);
          assert.equal(recoveryMarkerOf(number(db)["metadata"]), null);
          await resumeAfterFailedRotation(db.client, { organizationId: ORG }, rotationDeps()).catch(
            () => undefined,
          );
          assert.deepEqual([hosted().status, sarvam.writes], ["paused", []]);
        });

        test("neither a sync nor a provisioning run resumes it afterwards", async () => {
          const db = customer("live");
          await act(db);
          sarvam.writes.length = 0;
          await deployments.syncAgentDeployments(db.client, "agent_new");
          await pipeline(db).catch(() => undefined);
          assert.deepEqual([hosted().status, sarvam.writes], ["paused", []]);
          assert.equal(number(db)["status"], status);
        });
      });
    }

    test("activating a suspended number resumes its line and records it active in one action", async () => {
      const db = customer("live");
      await suspend(db);
      sarvam.writes.length = 0;
      await assignment.activateAssignedNumber(db.client, {
        numberId: "num_new",
        expectedOrgId: ORG,
      });
      assert.equal(number(db)["status"], "active");
      assert.deepEqual([hosted().status, sarvam.writes], ["active", ["PUT dep-live resume"]]);
    });

    test("a released number is neither suspended nor released again", async () => {
      const db = silent();
      await release(db);
      await refused(db, () => suspend(db), /released number cannot be suspended/);
      await refused(db, () => release(db), /already released/);
      await refused(db, () => move(db), /released number cannot be reassigned/);
    });
  });

  describe("H3 ownership and concurrent changes", () => {
    const all = [
      ["reassign", (db: World, owner: string | null) => move(db, owner, THIRD)],
      ["suspend", suspend],
      ["release", release],
    ] as const;
    const withThird = (db: World) => {
      db.tables["organizations"]!.push({ id: THIRD, lifecycle_status: "setup_paid" });
      return db;
    };

    test("a stale owner is refused before anything reaches Sarvam", async () => {
      for (const [name, act] of all) {
        for (const stale of [OTHER, null]) {
          const db = withThird(silent());
          hosted().status = "active";
          await refused(db, () => act(db, stale), /belongs to someone else/);
          assert.ok(name);
          sarvam.all = [];
        }
      }
    });

    test("every action waits its turn: a held lock refuses it", async () => {
      for (const [, act] of all) {
        const db = withThird(silent());
        const held = await acquireDeploymentLock(db.client, ["num_new"]);
        const before = row(db);
        assert.match(await outcome(act(db, ORG)), /Another change/);
        assert.deepEqual(row(db), before);
        await held.release();
        sarvam.all = [];
      }
    });

    test("two reassignments at once: exactly one wins", async () => {
      const db = withThird(silent());
      const results = await Promise.all([
        outcome(move(db, ORG, OTHER)),
        outcome(move(db, ORG, THIRD)),
      ]);
      assert.equal(results.filter((r) => r === "done").length, 1, results.join(" | "));
      assert.equal(number(db)["organization_id"], results[0] === "done" ? OTHER : THIRD);
    });

    test("release against reassignment: one wins and the row is consistent", async () => {
      const db = silent();
      const [released, moved] = await Promise.all([outcome(release(db)), outcome(move(db))]);
      assert.equal([released, moved].filter((r) => r === "done").length, 1, released + moved);
      assert.deepEqual(
        [number(db)["status"], number(db)["organization_id"]],
        released === "done" ? ["released", ORG] : ["provisioning", OTHER],
      );
    });

    test("suspend against release on a live number: one wins, one pause", async () => {
      const db = customer("live");
      const results = await Promise.all([outcome(suspend(db)), outcome(release(db))]);
      assert.equal(results.filter((r) => r === "done").length, 1, results.join(" | "));
      assert.deepEqual(sarvam.writes, ["PUT dep-live pause"]);
    });

    test("an owner changed while Sarvam is being asked is never overwritten", async () => {
      for (const [, act] of all) {
        const db = withThird(silent());
        sarvam.before = (r) => {
          if (r === "GET one") number(db)["organization_id"] = OTHER;
        };
        const status = number(db)["status"];
        assert.match(await outcome(act(db, ORG)), /changed while/);
        assert.deepEqual([number(db)["organization_id"], number(db)["status"]], [OTHER, status]);
        sarvam.before = () => undefined;
        sarvam.all = [];
      }
    });

    test("a status changed while Sarvam is being asked is never overwritten", async () => {
      for (const [, act] of all) {
        const db = withThird(silent());
        sarvam.before = (r) => {
          if (r === "GET one") number(db)["status"] = "pending";
        };
        assert.match(await outcome(act(db, ORG)), /changed while/);
        assert.deepEqual([number(db)["organization_id"], number(db)["status"]], [ORG, "pending"]);
        sarvam.before = () => undefined;
        sarvam.all = [];
      }
    });

    test("a deployment that cannot be read is never taken for gone", async () => {
      for (const [, act] of all) {
        // The lookup by number works; reading the deployment itself fails.
        const db = withThird(silent());
        sarvam.before = (r) => {
          if (r === "GET one") throw new Error("network down");
        };
        await refused(db, () => act(db, ORG), /could not confirm/);
        sarvam.before = () => undefined;
        sarvam.all = [];
      }
    });

    test("a number switched back on while Sarvam is being asked is not reassigned", async () => {
      const db = silent();
      sarvam.before = (r) => {
        if (r === "GET one") number(db)["inbound_enabled"] = true;
      };
      assert.match(await outcome(move(db)), /changed while/);
      assert.equal(number(db)["organization_id"], ORG);
    });

    test("a refusal after the pause says the deployment is now paused", async () => {
      const db = customer("live");
      sarvam.before = (r) => {
        if (r === "PUT status") number(db)["status"] = "suspended";
      };
      assert.match(await outcome(release(db)), /paused and confirmed: dep-live/);
      assert.equal(hosted().status, "paused");
      assert.equal(number(db)["status"], "suspended");
    });

    test("a lock lost during the pause stops the change", async () => {
      const db = customer("live");
      sarvam.before = (r) => {
        if (r === "PUT status")
          (number(db)["metadata"] as Record<string, unknown>)["deployment_lock"] = {
            token: "someone-else",
            until: new Date(Date.now() + 60_000).toISOString(),
          };
      };
      assert.match(await outcome(release(db)), /Another change/);
      assert.equal(number(db)["status"], "active");
    });

    test("release and suspend are refused while the provisioning job holds the number", async () => {
      for (const act of [suspend, release]) {
        const db = customer("not_live");
        let result: string | null = null;
        sarvam.before = async (r) => {
          if (r !== "GET one" || result !== null) return;
          result = "starting";
          result = await outcome(act(db));
        };
        await pipeline(db);
        assert.match(String(result), /Another change/);
        assert.equal(number(db)["status"], "active");
        sarvam.before = () => undefined;
        sarvam.all = [];
      }
    });
  });
});

describe("9. second safety pass: resume, closing a customer, switches, activate, partial pauses", () => {
  const FOREIGN = "+917900000001"; // num_other's, owned by OTHER
  const outcome = (work: Promise<unknown>) =>
    work.then(
      () => "done",
      (e: Error) => e.message,
    );
  const org = (db: World) => db.tables["organizations"]!.find((o) => o["id"] === ORG)!;
  const marker = (db: World) => recoveryMarkerOf(number(db)["metadata"]);
  const lockHeld = (db: World) =>
    db.tables["phone_numbers"]!.some(
      (n) => (n["metadata"] as Record<string, unknown> | undefined)?.["deployment_lock"],
    );
  const owe = async (db: World) =>
    assert.ok(
      await saveRecoveryMarker(db.client, ["num_new"], "dep-live", {
        deploymentId: "dep-live",
        originalStatus: "active",
        appId: "Customer-app-1",
        appVersion: 1,
        state: "recovery_required",
        recordedAt: NOW.toISOString(),
      }),
    );
  const byAdmin = (db: World, action: "pause" | "resume") =>
    deployments.setCustomerDeploymentStatus(db.client, {
      organizationId: ORG,
      deploymentId: "dep-live",
      action,
    });
  const move = (db: World, appVersion: number) =>
    defaultLiveRemapDeps().then((deps) =>
      remapLiveAgent(
        db.client,
        {
          organizationId: ORG,
          agentConfigId: "agent_new",
          number: { id: "num_new", e164: E164, organizationId: ORG, deploymentId: "dep-live" },
          appId: "Customer-app-1",
          appVersion,
        },
        deps,
      ),
    );
  /** Runs `change` just before the first phone_numbers write that `wanted` picks out. */
  function beforeNumberWrite(
    db: World,
    wanted: (patch: Record<string, unknown>) => boolean,
    change: () => void,
  ) {
    const client = db.client as unknown as { from: (table: string) => Record<string, never> };
    const from = client.from.bind(client);
    let done = false;
    client.from = (table: string) => {
      const query = from(table) as unknown as { update: (p: Record<string, unknown>) => unknown };
      if (table === "phone_numbers") {
        const update = query.update.bind(query);
        query.update = (patch) => {
          if (!done && wanted(patch)) {
            done = true;
            change();
          }
          return update(patch);
        };
      }
      return query as unknown as Record<string, never>;
    };
  }
  /** The write that would clear the recovery record fails (a database error), once. */
  const failClearingRecovery = (db: World) =>
    beforeNumberWrite(
      db,
      (p) => Boolean(p["metadata"]) && !recoveryMarkerOf(p["metadata"]) && Boolean(marker(db)),
      () => db.failNext("phone_numbers", "update", { message: "db down" }),
    );
  /** Sarvam does not carry out the pause of this one deployment. */
  function pauseFailsFor(id: string) {
    let last = "";
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      last = String(url);
      if (init?.method === "PUT" && last.includes(`/${id}/`))
        return new Response("{}", { status: 503 });
      return real(url as string, init);
    }) as typeof fetch;
    return () => (globalThis.fetch = real);
  }
  const twoDeployments = () => {
    const db = customer("live");
    sarvam.all.push({ ...hosted(), deployment_id: "dep-extra" });
    return db;
  };
  /** Paused deployment on a number that is otherwise fine: Resume is allowed. */
  const pausedLine = (state: Parameters<typeof customer>[0] = "live") => {
    const db = customer(state);
    org(db)["lifecycle_status"] = "active";
    hosted().status = "paused";
    return db;
  };

  describe("resume is refused for anything that must not answer", () => {
    const cases: [string, (db: World) => void, RegExp][] = [
      ["suspended number", (db) => (number(db)["status"] = "suspended"), /is suspended/],
      ["released number", (db) => (number(db)["status"] = "released"), /released or unknown/],
      [
        "number on record for someone else too",
        (db) =>
          db.tables["phone_numbers"]!.push({
            id: "num_dup",
            e164: E164,
            organization_id: OTHER,
            status: "provisioning",
          }),
        /belongs to someone else/,
      ],
      [
        "deployment also recorded for someone else",
        (db) => Object.assign(num(db, "num_other"), { provider_deployment_id: "dep-live" }),
        /belongs to someone else/,
      ],
      [
        "deployment routing someone else's number",
        () => (hosted().phone_numbers = [E164, FOREIGN]),
        /belongs to someone else/,
      ],
      [
        "deployment routing a number ClickAI does not hold",
        () => (hosted().phone_numbers = [E164, "+917900000077"]),
        /released or unknown/,
      ],
      ["deployment naming no numbers", () => (hosted().phone_numbers = []), /which numbers/],
      ...["suspended", "cancelled", "archived"].map(
        (s) =>
          [`${s} customer`, (db: World) => (org(db)["lifecycle_status"] = s), new RegExp(s)] as [
            string,
            (db: World) => void,
            RegExp,
          ],
      ),
      ["customer that no longer exists", (db) => (db.tables["organizations"] = []), /not found/],
    ];
    for (const [name, spoil, why] of cases)
      test(`admin Resume: ${name}`, async () => {
        const db = pausedLine();
        spoil(db);
        assert.match(await outcome(byAdmin(db, "resume")), why);
        assert.deepEqual([hosted().status, sarvam.writes, lockHeld(db)], ["paused", [], false]);
      });

    test("admin Resume works for a healthy line, and Pause is never refused", async () => {
      const db = pausedLine();
      assert.equal((await byAdmin(db, "resume")).status, "active");
      org(db)["lifecycle_status"] = "suspended";
      number(db)["status"] = "suspended";
      assert.equal((await byAdmin(db, "pause")).status, "paused");
    });

    test("recovery of an interrupted change: closed customer, and a reassigned routed number", async () => {
      for (const spoil of [
        (db: World) => (org(db)["lifecycle_status"] = "archived"),
        () => (hosted().phone_numbers = [E164, FOREIGN]),
      ]) {
        const db = pausedLine();
        await owe(db);
        spoil(db);
        const r = await resumeAfterFailedRotation(
          db.client,
          { organizationId: ORG },
          rotationDeps(),
        );
        assert.equal(r.outcome, "refused", r.detail);
        assert.deepEqual([hosted().status, sarvam.writes], ["paused", []]);
        assert.ok(marker(db), "the record is kept");
        sarvam.all = [];
      }
    });

    test("a webhook update never pauses and resumes a closed customer's deployment", async () => {
      const db = customer("live");
      org(db)["lifecycle_status"] = "suspended";
      hosted().webhook_config = { url: "https://clickai.example/old" };
      const deps: WebhookRotationDeps = {
        ...rotationDeps(),
        getDeployment: async (id) => ({
          ...(await adapter().getDeployment(id)),
          webhookTokenStatus: "previous",
        }),
      };
      const r = await rotateDeploymentWebhook(
        db.client,
        { organizationId: ORG, confirmPause: true },
        deps,
      );
      assert.equal(r.outcome, "refused", r.detail);
      assert.match(r.detail, /suspended/);
      assert.deepEqual([sarvam.writes, marker(db)], [[], null]);
    });

    test("a sync never pauses and resumes a closed customer's deployment", async () => {
      const db = customer("live", { webhook_config: undefined });
      org(db)["lifecycle_status"] = "cancelled";
      const [item] = (await deployments.syncAgentDeployments(db.client, "agent_new")).items;
      assert.equal(item!.action, "error");
      assert.match(item!.detail!, /cancelled/);
      assert.deepEqual([sarvam.writes, marker(db)], [[], null]);
    });

    test("a version move never starts for a closed customer", async () => {
      const db = customer("live");
      org(db)["lifecycle_status"] = "suspended";
      const r = await move(db, 2);
      assert.equal(r.outcome, "rolled_back", r.detail);
      assert.match(r.detail, /Nothing was paused or changed: the customer is suspended/);
      assert.deepEqual([sarvam.writes, marker(db)], [[], null]);
    });

    test("a version move does not resume an interrupted change for a closed customer", async () => {
      const db = customer("live");
      org(db)["lifecycle_status"] = "suspended";
      hosted().status = "paused";
      await owe(db);
      await move(db, 1);
      assert.deepEqual([hosted().status, sarvam.writes], ["paused", []]);
    });

    test("a customer closed while provisioning works is not resumed or activated", async () => {
      const db = customer("not_live");
      sarvam.before = (r) => {
        if (r === "PUT status") org(db)["lifecycle_status"] = "suspended";
      };
      const result = await pipeline(db);
      assert.notEqual(result.state, "active");
      assert.deepEqual([hosted().status, number(db)["status"]], ["paused", "provisioning"]);
      assert.ok(!sarvam.writes.some((w) => w.endsWith("resume")), sarvam.writes.join());
    });

    test("no deployment is created for a closed customer or a number someone else also holds", async () => {
      for (const [spoil, why] of [
        [(db: World) => (org(db)["lifecycle_status"] = "archived"), /archived/],
        [
          (db: World) =>
            db.tables["phone_numbers"]!.push({
              id: "num_dup",
              e164: E164,
              organization_id: OTHER,
              status: "provisioning",
            }),
          /someone else/,
        ],
      ] as const) {
        const db = customer("not_live");
        Object.assign(number(db), { provider_deployment_id: null });
        sarvam.all = [];
        spoil(db);
        assert.match(
          await outcome(
            deployments.createInboundDeploymentForNumbers(db.client, {
              phoneNumberIds: ["num_new"],
              name: "x",
            }),
          ),
          why,
        );
        assert.deepEqual(sarvam.writes, []);
      }
    });
  });

  describe("closing a customer: closed first, then everything is paused", () => {
    const close = (db: World, to = "suspended", from = "setup_paid") =>
      assignment.closeCustomer(db.client, {
        organizationId: ORG,
        from,
        patch: { lifecycle_status: to },
      });
    const warned = (db: World, id = "num_new") => Boolean(lineAlertOf(num(db, id)["metadata"]));
    /** The customer is closed whatever happened, and says what is still not confirmed. */
    const partly = async (db: World, why: RegExp) => {
      const result = await close(db);
      assert.equal(org(db)["lifecycle_status"], "suspended", "closed all the same");
      assert.match(result.incomplete.join(" | "), why);
      assert.equal(lockHeld(db) && !why.test("Another change"), false);
      return result;
    };
    /** The same action again, as the "Pause lines again" button sends it. */
    const retry = (db: World) => close(db, "suspended", "suspended");

    for (const to of ["suspended", "cancelled", "archived"])
      test(`${to}: written first, then paused and confirmed; nothing brings it back`, async () => {
        const db = customer("live");
        let lifecycleAtPause: unknown;
        sarvam.before = (r) => {
          if (r === "PUT status") lifecycleAtPause = org(db)["lifecycle_status"];
        };
        assert.deepEqual(await close(db, to), { paused: ["dep-live"], incomplete: [] });
        assert.deepEqual(
          [
            lifecycleAtPause,
            org(db)["lifecycle_status"],
            hosted().status,
            lockHeld(db),
            warned(db),
          ],
          [to, to, "paused", false, false],
        );
        assert.match(await outcome(byAdmin(db, "resume")), new RegExp(to));
        assert.match(
          await outcome(
            assignment.setAssignedNumberDirection(db.client, {
              numberId: "num_new",
              expectedOrgId: ORG,
              direction: "outbound",
              enabled: true,
            }),
          ),
          new RegExp(to),
        );
        number(db)["status"] = "suspended";
        assert.match(
          await outcome(
            assignment.activateAssignedNumber(db.client, {
              numberId: "num_new",
              expectedOrgId: ORG,
            }),
          ),
          new RegExp(to),
        );
        await deployments.syncAgentDeployments(db.client, "agent_new");
        await pipeline(db).catch(() => undefined);
        assert.equal(hosted().status, "paused", "nothing resumes it");
      });

    test("Sarvam unreachable: closed, warned on the number; the retry finishes and never reopens", async () => {
      const db = customer("live");
      sarvam.before = () => {
        throw new Error("network down");
      };
      await partly(db, /could not confirm/);
      assert.deepEqual([warned(db), hosted().status, sarvam.writes], [true, "active", []]);
      assert.match(await outcome(byAdmin(db, "resume")), /Could not reach Sarvam/);
      const again = (await retry(db)).incomplete;
      assert.equal(again.length, 2, "retried while still unreachable: the campaigns and the line");
      assert.match(again[0]!, /Sarvam campaigns could not be listed/);
      assert.equal(org(db)["lifecycle_status"], "suspended");
      sarvam.before = () => undefined;
      assert.deepEqual(await retry(db), { paused: ["dep-live"], incomplete: [] });
      assert.deepEqual(
        [org(db)["lifecycle_status"], warned(db), hosted().status],
        ["suspended", false, "paused"],
      );
    });

    test("a stale screen cannot move a closed customer, and pauses nothing", async () => {
      const db = customer("live");
      org(db)["lifecycle_status"] = "archived";
      assert.match(await outcome(close(db, "suspended", "setup_paid")), /customer changed/);
      assert.deepEqual([org(db)["lifecycle_status"], sarvam.writes], ["archived", []]);
    });

    test("a failed lifecycle write changes and pauses nothing", async () => {
      const db = customer("live");
      db.failNext("organizations", "update", { message: "db down" });
      assert.match(await outcome(close(db)), /db down/);
      assert.deepEqual([org(db)["lifecycle_status"], sarvam.writes], ["setup_paid", []]);
    });

    test("one pause Sarvam does not carry out: the others are paused; closed and reported", async () => {
      const db = twoDeployments();
      const restore = pauseFailsFor("dep-live");
      const result = await partly(db, /did not confirm that deployment dep-live/);
      restore();
      assert.deepEqual(result.paused, ["dep-extra"]);
      assert.ok(warned(db));
      assert.deepEqual((await retry(db)).incomplete, []);
      assert.equal(warned(db), false);
    });

    test("Sarvam accepts the pause but still answers: reported, not called paused", async () => {
      const db = customer("live");
      let paused = false;
      sarvam.before = (r) => {
        if (r === "PUT status") paused = true;
        else if (paused && r === "GET one") hosted().status = "active";
      };
      assert.deepEqual((await partly(db, /paused \(active\)/)).paused, []);
    });

    test("one bad number never stops the others: duplicate record, shared line, busy lock", async () => {
      const second = (db: World) => {
        db.tables["phone_numbers"]!.push({
          id: "num_second",
          e164: "+917900000003",
          organization_id: ORG,
          status: "active",
          provider: "sarvam",
          provider_deployment_id: "dep-second",
        });
        sarvam.all.push({
          ...hosted(),
          deployment_id: "dep-second",
          status: "active",
          phone_numbers: ["+917900000003"],
        });
      };
      const spoils: [(db: World) => unknown, RegExp][] = [
        [
          (db) =>
            db.tables["phone_numbers"]!.push({
              id: "num_dup",
              e164: E164,
              organization_id: OTHER,
              status: "provisioning",
            }),
          /on record for someone else/,
        ],
        [() => (hosted().phone_numbers = [E164, FOREIGN]), /not this customer's/],
        [() => (hosted().phone_numbers = []), /not this customer's/],
        [(db) => acquireDeploymentLock(db.client, ["num_new"]), /Another change/],
      ];
      for (const [spoil, why] of spoils) {
        const db = customer("live");
        second(db);
        await spoil(db);
        const result = await close(db);
        assert.match(result.incomplete.join(), why);
        assert.deepEqual(result.paused, ["dep-second"]);
        assert.deepEqual(
          [org(db)["lifecycle_status"], hosted().status, hosted("dep-second").status],
          ["suspended", "active", "paused"],
          String(why),
        );
        assert.ok(warned(db));
        sarvam.all = [];
        sarvam.writes.length = 0;
      }
    });

    test("a line shared only between its own numbers is paused", async () => {
      const db = customer("live");
      db.tables["phone_numbers"]!.push({
        id: "num_second",
        e164: "+917900000003",
        organization_id: ORG,
        status: "active",
        provider: "sarvam",
      });
      hosted().phone_numbers = [E164, "+917900000003"];
      assert.deepEqual(await close(db), { paused: ["dep-live"], incomplete: [] });
    });

    test("a released number's line and another customer's line are left alone", async () => {
      const db = customer("live");
      db.tables["phone_numbers"]!.push({
        id: "num_gone",
        e164: "+917900000004",
        organization_id: ORG,
        status: "released",
        provider: "sarvam",
        provider_deployment_id: "dep-gone",
      });
      for (const [id, n] of [
        ["dep-gone", "+917900000004"],
        ["dep-other", FOREIGN],
      ] as const)
        sarvam.all.push({ ...hosted(), deployment_id: id, phone_numbers: [n] });
      await close(db);
      assert.deepEqual(sarvam.writes, ["PUT dep-live pause"]);
    });

    test("a line that also answers a number this customer has released is not paused", async () => {
      const db = customer("live");
      db.tables["phone_numbers"]!.push({
        id: "num_gone",
        e164: "+917900000004",
        organization_id: ORG,
        status: "released",
        provider: "sarvam",
      });
      hosted().phone_numbers = [E164, "+917900000004"];
      await partly(db, /not this customer's/);
      assert.deepEqual(sarvam.writes, []);
    });

    test("no deployment can be created while or after the customer closes", async () => {
      const db = customer("live");
      let result = "";
      sarvam.before = async (r) => {
        if (r !== "PUT status" || result) return;
        result = "started";
        db.tables["phone_numbers"]!.push({
          id: "num_late",
          e164: "+917900000077",
          organization_id: ORG,
          status: "provisioning",
          provider: "sarvam",
          connection_id: "conn_new",
          agent_config_id: "agent_new",
          provider_deployment_id: null,
        });
        result = await outcome(
          deployments.createInboundDeploymentForNumbers(db.client, {
            phoneNumberIds: ["num_late"],
            name: "x",
          }),
        );
      };
      await close(db);
      assert.match(result, /suspended/);
      assert.ok(!sarvam.writes.includes("POST"));
    });

    test("a change holding the number while the customer closes is reported, then retried", async () => {
      const db = customer("live");
      const held = await acquireDeploymentLock(db.client, ["num_new"]);
      await partly(db, /Another change/);
      await held.release();
      assert.deepEqual(await retry(db), { paused: ["dep-live"], incomplete: [] });
    });

    test("the lock lost during the pause is reported", async () => {
      const db = twoDeployments();
      sarvam.before = (r) => {
        if (r === "PUT status")
          (number(db)["metadata"] as Record<string, unknown>)["deployment_lock"] = {
            token: "someone-else",
            until: new Date(Date.now() + 60_000).toISOString(),
          };
      };
      const result = await close(db);
      assert.match(result.incomplete.join(), /Another change/);
      assert.deepEqual([org(db)["lifecycle_status"], result.paused], ["suspended", ["dep-live"]]);
    });

    test("a recovery record that cannot be cleared is reported; the retry clears it", async () => {
      const db = customer("live");
      await owe(db);
      failClearingRecovery(db);
      await partly(db, /recovery record/);
      assert.deepEqual((await retry(db)).incomplete, []);
      assert.equal(marker(db), null);
    });

    test("numbers that cannot be listed: still closed, and said", async () => {
      const db = customer("live");
      db.failNext("phone_numbers", "select", { message: "db down" });
      await partly(db, /could not be listed/);
    });

    test("campaigns are paused, only this customer's and only the dialling ones", async () => {
      const db = customer("live");
      db.tables["campaigns"] = ["running", "scheduled", "queued", "draft", "completed"].map(
        (status) => ({ id: status, organization_id: ORG, status }),
      );
      db.tables["campaigns"].push({ id: "other", organization_id: OTHER, status: "running" });
      await close(db);
      assert.deepEqual(
        db.tables["campaigns"].map((c) => c["status"]),
        ["paused", "paused", "paused", "draft", "completed", "running"],
      );
    });

    test("campaigns that cannot be paused are reported; the customer is closed", async () => {
      const db = customer("live");
      db.failNext("campaigns", "update", { message: "db down" });
      await partly(db, /Campaigns could not be paused/);
      assert.equal(hosted().status, "paused", "the lines are still paused");
    });

    test("a confirmed admin pause settles the number's warning", async () => {
      const db = customer("live");
      const held = await acquireDeploymentLock(db.client, ["num_new"]);
      await close(db);
      await held.release();
      assert.ok(warned(db));
      await byAdmin(db, "pause");
      assert.equal(warned(db), false);
    });

    test("every admin action that closes goes through it; every other status write is conditional", () => {
      const source = readFileSync(
        new URL("./admin-clients.functions.ts", import.meta.url),
        "utf8",
      ).replaceAll("\r\n", "\n");
      const body = (name: string) => {
        const from = source.indexOf(`export const ${name} = `);
        return source.slice(from, source.indexOf("\nexport const ", from + 10));
      };
      assert.match(body("setClientLifecycle"), /CLOSED_LIFECYCLES\.includes\(data\.status\)/);
      for (const name of ["setClientLifecycle", "archiveClient", "lockCustomerAccount"]) {
        assert.match(body(name), /await closeThenPause\(/, name);
        assert.match(body(name), /return \{ ok: true as const, incomplete \}/, name);
      }
      for (const name of ["archiveClient", "lockCustomerAccount"])
        assert.doesNotMatch(body(name), /from\("organizations"\)\s*\.update\(/, name);
      assert.match(source, /CUSTOMER_PAUSE_INCOMPLETE/);
      assert.match(
        body("setClientLifecycle"),
        /\.eq\("lifecycle_status", before\.lifecycle_status\)/,
      );
      assert.match(body("unlockCustomerAccount"), /\.eq\("lifecycle_status", "suspended"\)/);
      assert.match(body("handoverClient"), /\.eq\("lifecycle_status", "ready"\)/);
      assert.match(source, /\.eq\("lifecycle_status", "not_provisioned"\)/);
      assert.equal(source.match(/\.eq\("lifecycle_status", "ready"\)/g)!.length, 2);
    });
  });

  describe("direction switches", () => {
    const set = (
      db: World,
      direction: "inbound" | "outbound",
      enabled: boolean,
      expectedOrgId: string | null = ORG,
    ) =>
      assignment.setAssignedNumberDirection(db.client, {
        numberId: "num_new",
        expectedOrgId,
        direction,
        enabled,
      });
    const flags = (db: World) => [
      number(db)["inbound_enabled"],
      number(db)["outbound_enabled"] ?? false,
    ];
    const open = (state: Parameters<typeof customer>[0] = "inbound_off") => {
      const db = customer(state);
      org(db)["lifecycle_status"] = "active";
      number(db)["outbound_enabled"] = false;
      return db;
    };

    test("a lock lost before the switch is written changes nothing", async () => {
      const db = open("live");
      const client = db.client as unknown as { from: (table: string) => unknown };
      const from = client.from.bind(client);
      client.from = (table) => {
        // The customer is looked up after the lock is taken: someone else takes it then.
        if (table === "organizations")
          (number(db)["metadata"] as Record<string, unknown>)["deployment_lock"] = {
            token: "someone-else",
            until: new Date(Date.now() + 60_000).toISOString(),
          };
        return from(table);
      };
      assert.match(await outcome(set(db, "outbound", true)), /Another change/);
      assert.deepEqual(flags(db), [true, false]);
    });

    test("each switch changes only its own column", async () => {
      const db = open();
      await set(db, "inbound", true);
      assert.deepEqual(flags(db), [true, false]);
      await set(db, "outbound", true);
      await set(db, "inbound", false);
      assert.deepEqual(flags(db), [false, true]);
      assert.equal(lockHeld(db), false);
    });

    test("a stale owner, on or off, changes nothing", async () => {
      for (const stale of [OTHER, null])
        for (const enabled of [true, false]) {
          const db = open("live");
          assert.match(await outcome(set(db, "inbound", enabled, stale)), /someone else/);
          assert.deepEqual(flags(db), [true, false]);
        }
    });

    test("a held lock refuses it", async () => {
      const db = open();
      const held = await acquireDeploymentLock(db.client, ["num_new"]);
      assert.match(await outcome(set(db, "inbound", true)), /Another change/);
      assert.deepEqual(flags(db), [false, false]);
      await held.release();
    });

    test("on needs an active number of an open customer; off is always possible", async () => {
      for (const state of ["suspended", "not_live"] as const) {
        const db = open(state);
        assert.match(await outcome(set(db, "outbound", true)), /Only an active number/);
      }
      for (const s of ["suspended", "cancelled", "archived"]) {
        const db = open("live");
        org(db)["lifecycle_status"] = s;
        assert.match(await outcome(set(db, "outbound", true)), new RegExp(s));
        await set(db, "inbound", false);
        assert.deepEqual(flags(db), [false, false]);
      }
    });

    test("owner or status changed before the write: not overwritten", async () => {
      for (const change of [{ organization_id: OTHER }, { status: "released" }]) {
        const db = open();
        beforeNumberWrite(
          db,
          (p) => "inbound_enabled" in p,
          () => Object.assign(number(db), change),
        );
        assert.match(await outcome(set(db, "inbound", true)), /changed while/);
        assert.deepEqual(flags(db), [false, false]);
      }
    });

    test("the lock lost before the write stops it", async () => {
      const db = open();
      // Taken over while the customer is being read, just before the lock is renewed.
      const client = db.client as unknown as { from: (table: string) => unknown };
      const from = client.from.bind(client);
      client.from = (table) => {
        if (table === "organizations")
          (number(db)["metadata"] as Record<string, unknown>)["deployment_lock"] = {
            token: "someone-else",
            until: new Date(Date.now() + 60_000).toISOString(),
          };
        return from(table);
      };
      assert.match(await outcome(set(db, "inbound", true)), /Another change/);
      assert.deepEqual(flags(db), [false, false]);
    });
  });

  describe("Activate: assigned, unambiguous, and the only way back from a suspension", () => {
    const activate = (db: World, expectedOrgId: string | null = ORG) =>
      assignment.activateAssignedNumber(db.client, { numberId: "num_new", expectedOrgId });
    const open = (state: Parameters<typeof customer>[0] = "not_live") => {
      const db = customer(state);
      org(db)["lifecycle_status"] = "active";
      return db;
    };
    /** Suspended by an admin, as the button does it. */
    async function suspended() {
      const db = open("live");
      await assignment.suspendAssignedNumber(db.client, {
        numberId: "num_new",
        expectedOrgId: ORG,
        reason: "abuse",
      });
      sarvam.writes.length = 0;
      return db;
    }
    const clock = () => NOW;
    const jobDeps = (): PipelineDeps => ({
      loadSnapshot: async () => snapshot(),
      createDeployment: deployments.createInboundDeploymentForNumbers,
      getDeployment: async (id) => adapter().getDeployment(id),
      setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
      syncDeployments: deployments.syncAgentDeployments,
      masterAgentAppId: "Master-agent",
      now: clock,
    });
    const run: typeof runProvisioning = (a, i) =>
      runProvisioning(
        a,
        i,
        (c, o, h) => runProvisioningPipeline(c, o, jobDeps(), h.onStep, h),
        clock,
      );
    /** Everything that could bring a number back without the admin's Activate. */
    async function everyoneElseTries(db: World) {
      await startVoiceActivation(
        db.client,
        { orgId: ORG, userId: "customer" },
        run,
        clock,
        async () => snapshot(),
      );
      await run(db.client, { organizationId: ORG, trigger: "admin_retry", force: true });
      await sweepProvisioningRetries(db.client, { now: NOW, run });
      await pipeline(db);
    }
    const stillSuspended = (db: World) =>
      assert.deepEqual(
        [number(db)["status"], hosted().status, sarvam.writes.filter((w) => w.endsWith("resume"))],
        ["suspended", "paused", []],
      );

    const histories: [string, Record<string, unknown> | null][] = [
      ["no job yet", null],
      ["a successful job", { status: "succeeded" }],
      ["a failed job", { status: "failed", retryable: false }],
      ["a waiting job", { status: "waiting", current_step: "waiting_for_outbound_agent" }],
      ["a due retry", { status: "pending", next_attempt_at: "2026-11-01T00:00:00Z" }],
    ];
    for (const [name, row] of histories)
      test(`suspended with ${name}: customer, admin retry and sweep leave it suspended`, async () => {
        const db = await suspended();
        if (row)
          db.tables["provisioning_runs"] = [
            {
              id: "run_before",
              organization_id: ORG,
              trigger: "customer_activate",
              attempts: 1,
              max_attempts: 5,
              step_states: {},
              diagnostics: { authorized: true, seenChange: "old#" },
              created_at: "2026-11-01T00:00:00Z",
              updated_at: "2026-11-01T00:00:00Z",
              finished_at: "2026-11-01T00:00:00Z",
              ...row,
            },
          ];
        await everyoneElseTries(db);
        stillSuspended(db);
        // Then the admin's one action brings it back; nothing else is needed afterwards.
        await activate(db);
        assert.deepEqual([number(db)["status"], hosted().status], ["active", "active"]);
        sarvam.writes.length = 0;
        await everyoneElseTries(db);
        assert.deepEqual(sarvam.writes, []);
      });

    test("it reads suspended until the line is confirmed active", async () => {
      const db = await suspended();
      const seen: unknown[] = [];
      sarvam.before = () => {
        seen.push(number(db)["status"]);
      };
      await activate(db);
      assert.deepEqual([...new Set(seen)], ["suspended"]);
      assert.equal(number(db)["status"], "active");
    });

    test("the customer and the job acting while the admin's activation is in flight change nothing", async () => {
      const db = await suspended();
      let tried = false;
      sarvam.before = async (r) => {
        if (r !== "PUT status" || tried) return;
        tried = true;
        await everyoneElseTries(db);
        assert.equal(number(db)["status"], "suspended");
      };
      await activate(db);
      assert.ok(tried);
      assert.deepEqual(sarvam.writes, ["PUT dep-live resume"]);
    });

    const failures: [string, (db: World) => void, RegExp][] = [
      [
        "the resume request fails",
        () => {
          let failed = false;
          sarvam.before = (r) => {
            if (r !== "PUT status" || failed) return;
            failed = true;
            throw new Error("network down");
          };
        },
        /paused again and the number stays suspended/,
      ],
      [
        "Sarvam still says paused",
        () => {
          let resumed = false;
          sarvam.before = (r) => {
            if (r === "PUT status") resumed = true;
            else if (resumed && r === "GET one") hosted().status = "paused";
          };
        },
        /did not confirm .* is active/,
      ],
      [
        "the database write fails",
        (db) => {
          sarvam.before = (r) => {
            if (r === "PUT status")
              beforeNumberWrite(
                db,
                (p) => p["status"] === "active",
                () => db.failNext("phone_numbers", "update", { message: "db down" }),
              );
          };
        },
        /db down/,
      ],
      [
        "the customer is closed meanwhile",
        (db) => {
          sarvam.before = (r) => {
            if (r === "PUT status") org(db)["lifecycle_status"] = "suspended";
          };
        },
        /customer is suspended/,
      ],
      [
        "the number is changed meanwhile",
        (db) => {
          sarvam.before = (r) => {
            if (r === "PUT status")
              beforeNumberWrite(
                db,
                (p) => p["status"] === "active",
                () => (number(db)["organization_id"] = OTHER),
              );
          };
        },
        /changed while it was being activated/,
      ],
    ];
    for (const [name, arrange, why] of failures)
      test(`reactivation fails safely when ${name}`, async () => {
        const db = await suspended();
        arrange(db);
        assert.match(await outcome(activate(db)), why);
        assert.deepEqual(
          [number(db)["status"], hosted().status, lockHeld(db)],
          ["suspended", "paused", false],
        );
      });

    test("a pause after a failed reactivation that Sarvam refuses is reported, not hidden", async () => {
      const db = await suspended();
      let puts = 0;
      sarvam.before = (r) => {
        if (r === "PUT status" && ++puts === 2) throw new Error("network down");
        if (r === "PUT status") org(db)["lifecycle_status"] = "suspended";
      };
      const err = await activate(db).catch((e: Error) => e);
      assert.deepEqual(assignment.pauseReportOf(err)?.unconfirmed, ["dep-live"]);
      assert.equal(number(db)["status"], "suspended");
    });

    test("a lock lost before the resume: nothing is resumed", async () => {
      const db = await suspended();
      sarvam.before = (r) => {
        if (r === "GET list")
          (number(db)["metadata"] as Record<string, unknown>)["deployment_lock"] = {
            token: "someone-else",
            until: new Date(Date.now() + 60_000).toISOString(),
          };
      };
      assert.match(await outcome(activate(db)), /Another change/);
      stillSuspended(db);
    });

    test("a stale owner is refused before Sarvam is asked", async () => {
      for (const stale of [OTHER, null]) {
        const db = open();
        sarvam.before = () => {
          throw new Error("no Sarvam call expected");
        };
        assert.match(await outcome(activate(db, stale)), /someone else/);
        assert.equal(number(db)["status"], "provisioning");
      }
    });

    test("an unassigned number is never activated or switched, on or off", async () => {
      for (const status of ["available", "provisioning", "suspended", "active"]) {
        const db = open("live");
        Object.assign(number(db), { organization_id: null, status, outbound_enabled: true });
        if (status !== "active")
          assert.match(await outcome(activate(db, null)), /not assigned to a customer/);
        for (const direction of ["inbound", "outbound"] as const)
          for (const enabled of [true, false])
            assert.match(
              await outcome(
                assignment.setAssignedNumberDirection(db.client, {
                  numberId: "num_new",
                  expectedOrgId: null,
                  direction,
                  enabled,
                }),
              ),
              /not assigned to a customer/,
            );
        assert.deepEqual(
          [number(db)["status"], number(db)["inbound_enabled"], number(db)["outbound_enabled"]],
          [status, true, true],
        );
        assert.deepEqual(sarvam.writes, []);
        sarvam.all = [];
      }
    });

    test("a closed customer's number is never activated", async () => {
      for (const s of ["suspended", "cancelled", "archived"]) {
        const db = open();
        org(db)["lifecycle_status"] = s;
        assert.match(await outcome(activate(db)), new RegExp(s));
        assert.equal(number(db)["status"], "provisioning");
        sarvam.all = [];
      }
    });

    test("a closed customer's number with no deployment to ask about is still refused", async () => {
      for (const provider of ["sarvam", "vobiz"]) {
        const db = open();
        Object.assign(number(db), { provider, provider_deployment_id: null });
        sarvam.all = [];
        org(db)["lifecycle_status"] = "suspended";
        assert.match(await outcome(activate(db)), /customer is suspended/);
        assert.equal(number(db)["status"], "provisioning");
      }
    });

    const ambiguous: [string, (db: World) => void, RegExp][] = [
      ...[OTHER, null].map(
        (owner) =>
          [
            `a second record held by ${owner ?? "the pool"}`,
            (db: World) =>
              db.tables["phone_numbers"]!.push({
                id: "num_dup",
                e164: E164,
                organization_id: owner,
                status: "provisioning",
              }),
            /on record more than once/,
          ] as [string, (db: World) => void, RegExp],
      ),
      [
        "a line that also answers someone else",
        () => (hosted().phone_numbers = [E164, FOREIGN]),
        /someone else/,
      ],
      [
        "a line that also answers an unknown number",
        () => (hosted().phone_numbers = [E164, "+917900000077"]),
        /released or unknown/,
      ],
      [
        "a line that does not answer this number",
        () => (hosted().phone_numbers = ["+917900000077"]),
        /does not answer/,
      ],
      ["a line naming no numbers", () => (hosted().phone_numbers = []), /does not answer/],
      [
        "a line also recorded for someone else",
        (db) => Object.assign(num(db, "num_other"), { provider_deployment_id: "dep-live" }),
        /someone else/,
      ],
      [
        "a second line Sarvam routes to the number",
        () => sarvam.all.push({ ...hosted(), deployment_id: "dep-extra", status: "active" }),
        /dep-extra, which is not the one on record/,
      ],
      [
        "Sarvam unreachable",
        () =>
          (sarvam.before = () => {
            throw new Error("network down");
          }),
        /not activated/,
      ],
    ];
    for (const [name, arrange, why] of ambiguous)
      test(`refused, active or suspended, with ${name}`, async () => {
        for (const state of ["not_live", "suspended"] as const) {
          const db = open(state);
          if (state === "suspended") hosted().status = "paused";
          arrange(db);
          const before = number(db)["status"];
          assert.match(await outcome(activate(db)), why);
          assert.deepEqual([number(db)["status"], sarvam.writes], [before, []]);
          sarvam.before = () => undefined;
          sarvam.all = [];
        }
      });

    test("switching on is refused while the number is on record twice", async () => {
      const db = open("live");
      db.tables["phone_numbers"]!.push({
        id: "num_dup",
        e164: E164,
        organization_id: OTHER,
        status: "provisioning",
      });
      assert.match(
        await outcome(
          assignment.setAssignedNumberDirection(db.client, {
            numberId: "num_new",
            expectedOrgId: ORG,
            direction: "outbound",
            enabled: true,
          }),
        ),
        /more than once/,
      );
    });

    test("an owner changed while Sarvam is being asked is never overwritten", async () => {
      const db = open();
      beforeNumberWrite(
        db,
        (p) => p["status"] === "active",
        () => (number(db)["organization_id"] = OTHER),
      );
      assert.match(await outcome(activate(db)), /changed while/);
      assert.equal(number(db)["status"], "provisioning");
    });

    test("a suspended number whose deployment state is unknown stays suspended", async () => {
      const db = open("suspended");
      hosted().status = "errored";
      assert.match(await outcome(activate(db)), /errored/);
      assert.equal(number(db)["status"], "suspended");
    });
  });

  describe("partial failures of suspend, release, pause and recovery", () => {
    const suspend = (db: World) =>
      assignment.suspendAssignedNumber(db.client, {
        numberId: "num_new",
        expectedOrgId: ORG,
        reason: "test",
      });
    const release = (db: World) =>
      assignment.releaseAssignedNumber(db.client, { numberId: "num_new", expectedOrgId: ORG });

    for (const [name, act] of [
      ["suspend", suspend],
      ["release", release],
    ] as const) {
      test(`${name}: one deployment pauses and another fails; both are named; retry finishes`, async () => {
        const db = twoDeployments();
        const restore = pauseFailsFor("dep-extra");
        const err = await act(db).then(
          () => null,
          (e: Error) => e,
        );
        restore();
        assert.deepEqual(assignment.pauseReportOf(err), {
          paused: ["dep-live"],
          unconfirmed: ["dep-extra"],
          notAttempted: [],
        });
        assert.match(err!.message, /did not change the number/);
        assert.equal(number(db)["status"], "active");
        await act(db);
        assert.notEqual(number(db)["status"], "active");
      });

      test(`${name}: the recovery record cannot be cleared; the pause is reported; retry finishes`, async () => {
        const db = customer("live");
        await owe(db);
        failClearingRecovery(db);
        assert.match(await outcome(act(db)), /recovery record.*confirmed: dep-live/);
        assert.equal(number(db)["status"], "active");
        await act(db);
        assert.equal(marker(db), null);
      });

      test(`${name}: the database write failing reports the pause`, async () => {
        const db = customer("live");
        sarvam.before = (r) => {
          if (r === "PUT status")
            beforeNumberWrite(
              db,
              (p) => "status" in p,
              () => db.failNext("phone_numbers", "update", { message: "db down" }),
            );
        };
        assert.match(await outcome(act(db)), /db down.*confirmed: dep-live/);
        assert.equal(number(db)["status"], "active");
      });
    }

    test("a pause request that errors but took effect counts, because Sarvam says paused", async () => {
      const db = customer("live");
      sarvam.before = (r) => {
        if (r !== "PUT status") return;
        hosted().status = "paused";
        throw new Error("timeout");
      };
      await suspend(db);
      assert.equal(number(db)["status"], "suspended");
    });

    for (const action of ["pause", "resume"] as const)
      test(`admin ${action}: a recovery record that cannot be cleared is reported, not hidden`, async () => {
        const db = pausedLine();
        if (action === "pause") hosted().status = "active";
        await owe(db);
        failClearingRecovery(db);
        const result = await byAdmin(db, action);
        assert.match(result.warning!, /could not clear its recovery record/);
        assert.ok(marker(db));
        assert.equal((await byAdmin(db, action)).warning, null);
        assert.equal(marker(db), null);
      });

    test("sync: a recovery record that cannot be cleared is not reported as updated", async () => {
      const db = customer("live", { webhook_config: undefined });
      org(db)["lifecycle_status"] = "active";
      sarvam.before = (r) => {
        if (r === "PATCH one") failClearingRecovery(db);
      };
      const [item] = (await deployments.syncAgentDeployments(db.client, "agent_new")).items;
      assert.equal(item!.action, "error");
      assert.match(item!.detail!, /could not clear its recovery record/);
      assert.ok(marker(db));
      assert.equal(hosted().status, "active");
    });

    test("version move: a recovery record that cannot be cleared is said in the result", async () => {
      const db = customer("live");
      org(db)["lifecycle_status"] = "active";
      sarvam.before = (r) => {
        if (r === "PATCH one") failClearingRecovery(db);
      };
      const r = await move(db, 2);
      assert.match(r.detail, /could not clear its recovery record/);
      assert.ok(marker(db));
    });

    test("the admin actions check the owner and audit a partial pause", () => {
      const source = readFileSync(
        new URL("./telephony-admin.functions.ts", import.meta.url),
        "utf8",
      ).replaceAll("\r\n", "\n");
      const body = (name: string) => {
        const at = source.indexOf(`export const ${name} = `);
        return source.slice(at, source.indexOf("\nexport const ", at + 10));
      };
      for (const name of ["activatePhoneNumber", "setNumberDirection"]) {
        assert.match(body(name), /requireExpectedOwner\(input\)/);
        assert.match(body(name), /expectedOrgId: data\.expectedOrgId/);
        assert.doesNotMatch(body(name), /\.update\(/);
      }
      assert.match(body("suspendPhoneNumber"), /"NUMBER_SUSPEND_INCOMPLETE"/);
      assert.match(body("activatePhoneNumber"), /"NUMBER_REACTIVATE_INCOMPLETE"/);
      assert.match(body("releasePhoneNumber"), /"NUMBER_RELEASE_INCOMPLETE"/);
    });
  });
});

describe("10. final safety pass: holds, inbound off, failed stops, reassignment, closed targets", () => {
  const outcome = (work: Promise<unknown>) =>
    work.then(
      () => "done",
      (e: Error) => e.message,
    );
  const org = (db: World, id = ORG) => db.tables["organizations"]!.find((o) => o["id"] === id)!;
  const held = (db: World) => holdOf(number(db)["metadata"]);
  const alert = (db: World) => lineAlertOf(number(db)["metadata"]);
  const down = () => {
    sarvam.before = () => {
      throw new Error("network down");
    };
  };
  const up = () => {
    sarvam.before = () => undefined;
  };
  const resumes = () => sarvam.writes.filter((w) => w.endsWith("resume"));
  const open = (state: Parameters<typeof customer>[0] = "not_live") => {
    const db = customer(state);
    org(db)["lifecycle_status"] = "active";
    return db;
  };
  const byAdmin = (db: World, action: "pause" | "resume") =>
    deployments.setCustomerDeploymentStatus(db.client, {
      organizationId: ORG,
      deploymentId: "dep-live",
      action,
    });
  const target = { numberId: "num_new", expectedOrgId: ORG };
  const activate = (db: World) => assignment.activateAssignedNumber(db.client, target);
  const suspend = (db: World) =>
    assignment.suspendAssignedNumber(db.client, { ...target, reason: "x" });
  const release = (db: World) => assignment.releaseAssignedNumber(db.client, target);
  const inbound = (db: World, enabled: boolean) =>
    assignment.setAssignedNumberDirection(db.client, { ...target, direction: "inbound", enabled });
  const removeHold = (db: World) => assignment.removeAdminHold(db.client, target);
  const move = (db: World, to = OTHER) =>
    assignment.assignNumberToOrganization(db.client, {
      numberId: "num_new",
      toOrgId: to,
      expectedOrgId: ORG,
    });
  const clock = () => NOW;
  const run: typeof runProvisioning = (a, i) =>
    runProvisioning(
      a,
      i,
      (c, o, h) =>
        runProvisioningPipeline(
          c,
          o,
          {
            loadSnapshot: async () => snapshot(),
            createDeployment: deployments.createInboundDeploymentForNumbers,
            getDeployment: async (id) => adapter().getDeployment(id),
            setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
            syncDeployments: deployments.syncAgentDeployments,
            masterAgentAppId: "Master-agent",
            now: clock,
          },
          h.onStep,
          h,
        ),
      clock,
    );
  /** Every job, retry, recovery and automatic path that touches a line. */
  async function everyAutomaticPath(db: World) {
    await startVoiceActivation(db.client, { orgId: ORG, userId: "c" }, run, clock, async () =>
      snapshot(),
    );
    await run(db.client, { organizationId: ORG, trigger: "admin_retry", force: true });
    await sweepProvisioningRetries(db.client, { now: NOW, run });
    await pipeline(db);
    await deployments.syncAgentDeployments(db.client, "agent_new");
    await resumeAfterFailedRotation(db.client, { organizationId: ORG }, rotationDeps());
    await rotateDeploymentWebhook(
      db.client,
      { organizationId: ORG, confirmPause: true },
      rotationDeps(),
    );
  }

  describe("an admin pause is a hold nothing automatic removes", () => {
    for (const state of ["not_live", "live"] as const)
      test(`${state}: after Pause, no job, retry, recovery or sync resumes the line`, async () => {
        const db = open(state);
        await byAdmin(db, "pause");
        assert.equal(held(db)?.source, "pause");
        sarvam.writes.length = 0;
        await everyAutomaticPath(db);
        assert.deepEqual([hosted().status, resumes()], ["paused", []]);
        assert.equal(held(db)?.source, "pause");
        if (state === "not_live") assert.equal(number(db)["status"], "provisioning");
      });

    test("inbound off on a paused number keeps the pause hold, so inbound on cannot resume it", async () => {
      const db = open("live");
      await byAdmin(db, "pause");
      sarvam.writes.length = 0;
      await inbound(db, false);
      assert.equal(held(db)?.source, "pause");
      assert.match(await outcome(inbound(db, true)), /on an admin pause/);
      assert.deepEqual([hosted().status, resumes()], ["paused", []]);
    });

    test("a malformed hold record still counts as a hold", () => {
      assert.equal(holdOf({ admin_hold: {} })?.source, "pause");
    });

    test("a resume Sarvam does not confirm is reported and keeps the hold", async () => {
      const db = open("live");
      await byAdmin(db, "pause");
      sarvam.before = (r) => {
        if (r === "GET one" && sarvam.writes.some((w) => w.endsWith("resume")))
          hosted().status = "paused";
      };
      sarvam.writes.length = 0;
      const after = await byAdmin(db, "resume");
      assert.match(after.warning ?? "", /does not confirm.*admin pause stays/);
      assert.equal(held(db)?.source, "pause");
    });

    test("the job itself stops at a held number and says why", async () => {
      const db = open();
      await byAdmin(db, "pause");
      sarvam.writes.length = 0;
      const result = await pipeline(db);
      assert.deepEqual([result.state, result.step], ["manual_action_required", 2]);
      assert.match(result.note, /on an admin pause/);
      assert.deepEqual(sarvam.writes, []);
    });

    test("a recovery owed on a held deployment is refused", async () => {
      const db = open("live");
      await byAdmin(db, "pause");
      assert.ok(
        await saveRecoveryMarker(db.client, ["num_new"], "dep-live", {
          deploymentId: "dep-live",
          originalStatus: "active",
          appId: "Customer-app-1",
          appVersion: 1,
          state: "recovery_required",
          recordedAt: NOW.toISOString(),
        }),
      );
      sarvam.writes.length = 0;
      const r = await resumeAfterFailedRotation(db.client, { organizationId: ORG }, rotationDeps());
      assert.equal(r.outcome, "refused", r.detail);
      assert.match(r.detail, /admin pause/);
      assert.deepEqual(sarvam.writes, []);
    });

    test("Sarvam unreachable: the pause is held, the line is not called stopped", async () => {
      const db = open("live");
      down();
      assert.match(
        await outcome(byAdmin(db, "pause")),
        /NOT confirmed paused.*may still be answering/,
      );
      assert.equal(held(db)?.source, "pause");
      assert.deepEqual(alert(db)?.deployments, [{ id: "dep-live", state: "unconfirmed" }]);
      assert.match(customerLineNotice(number(db))!, /not finished/);
      assert.equal((await loadActivationView(db.client, ORG)).switchedOff, true);
      up();
      await everyAutomaticPath(db);
      assert.deepEqual(resumes(), []);
      await byAdmin(db, "pause");
      assert.deepEqual([alert(db), hosted().status], [null, "paused"]);
    });

    test("Sarvam accepts the pause but still answers: reported, held", async () => {
      const db = open("live");
      sarvam.before = (r) => {
        if (r === "GET one") hosted().status = "active";
      };
      assert.match(await outcome(byAdmin(db, "pause")), /NOT confirmed paused/);
      assert.ok(held(db) && alert(db));
    });

    test("another change holds the number: the hold is recorded anyway and the job stops", async () => {
      const db = open("live");
      const lock = await acquireDeploymentLock(db.client, ["num_new"]);
      assert.match(await outcome(byAdmin(db, "pause")), /NOT confirmed paused.*Another change/);
      assert.equal(held(db)?.source, "pause");
      await lock.release();
    });

    test("a pause pressed while the job holds the deployment paused: the job never activates", async () => {
      const db = open();
      let pressed = false;
      sarvam.before = async (r) => {
        if (r !== "PUT status" || pressed) return;
        pressed = true;
        await byAdmin(db, "pause").catch(() => undefined);
      };
      await pipeline(db);
      assert.ok(pressed);
      assert.notEqual(number(db)["status"], "active");
      assert.deepEqual([hosted().status, resumes()], ["paused", []]);
    });

    test("the hold cannot be recorded: nothing is sent", async () => {
      const db = open("live");
      db.failNext("phone_numbers", "update", { message: "db down" });
      assert.match(await outcome(byAdmin(db, "pause")), /could not be recorded/);
      assert.deepEqual(sarvam.writes, []);
    });

    test("Resume lifts the hold only once Sarvam says active; a failed resume keeps it paused", async () => {
      const db = open("live");
      await byAdmin(db, "pause");
      let failed = false;
      sarvam.before = (r) => {
        if (r === "PUT status" && !failed) {
          failed = true;
          hosted().status = "active"; // took effect, then the reply was lost
          throw new Error("timeout");
        }
      };
      assert.match(await outcome(byAdmin(db, "resume")), /admin pause stays/);
      assert.deepEqual([hosted().status, held(db)?.source], ["paused", "pause"]);
      up();
      assert.equal((await byAdmin(db, "resume")).status, "active");
      assert.deepEqual([held(db), alert(db)], [null, null]);
    });

    test("a held number is not activated, moved, or deployed; Remove hold is explicit and starts nothing", async () => {
      const db = open();
      await byAdmin(db, "pause");
      sarvam.writes.length = 0;
      assert.match(await outcome(activate(db)), /on an admin pause/);
      assert.match(await outcome(move(db)), /on an admin pause/);
      number(db)["provider_deployment_id"] = null;
      sarvam.all = [];
      assert.match(
        await outcome(
          deployments.createInboundDeploymentForNumbers(db.client, {
            phoneNumberIds: ["num_new"],
            name: "x",
          }),
        ),
        /admin pause/,
      );
      assert.deepEqual(sarvam.writes, []);
      await removeHold(db);
      assert.deepEqual([held(db), sarvam.writes], [null, []]);
      assert.match(await outcome(removeHold(db)), /no admin hold/);
    });

    test("Remove hold checks the owner, the lock and the customer", async () => {
      const db = open();
      await byAdmin(db, "pause");
      assert.match(
        await outcome(
          assignment.removeAdminHold(db.client, { numberId: "num_new", expectedOrgId: OTHER }),
        ),
        /someone else/,
      );
      const lock = await acquireDeploymentLock(db.client, ["num_new"]);
      assert.match(await outcome(removeHold(db)), /Another change/);
      await lock.release();
      org(db)["lifecycle_status"] = "suspended";
      assert.match(await outcome(removeHold(db)), /suspended/);
      assert.ok(held(db));
    });

    test("reactivating a suspended number is an explicit resume: it lifts the hold", async () => {
      const db = open("live");
      await suspend(db);
      assert.equal(held(db)?.source, "pause");
      await activate(db);
      assert.deepEqual(
        [number(db)["status"], hosted().status, held(db)],
        ["active", "active", null],
      );
    });
  });

  describe("inbound off is enforced on the line", () => {
    test("activating a suspended number with inbound off leaves the line paused and held", async () => {
      const db = open("live");
      await inbound(db, false);
      await suspend(db);
      sarvam.writes.length = 0;
      await activate(db);
      assert.deepEqual(
        [number(db)["status"], hosted().status, held(db)?.source, resumes()],
        ["active", "paused", "inbound_off", []],
      );
    });

    test("off pauses the deployment, reads it back, and holds it", async () => {
      const db = open("live");
      const { warning } = await inbound(db, false);
      assert.equal(warning, null);
      assert.deepEqual(
        [number(db)["inbound_enabled"], hosted().status, held(db)?.source, alert(db)],
        [false, "paused", "inbound_off", null],
      );
      sarvam.writes.length = 0;
      await everyAutomaticPath(db);
      assert.deepEqual(resumes(), []);
      assert.match(await outcome(byAdmin(db, "resume")), /Switch inbound on instead/);
    });

    for (const [name, spoil] of [
      ["Sarvam unreachable", () => down()],
      [
        "a line shared with another number",
        () => (hosted().phone_numbers = [E164, "+917900000009"]),
      ],
      [
        "Sarvam still answering",
        () =>
          (sarvam.before = (r) => {
            if (r === "GET one") hosted().status = "active";
          }),
      ],
    ] as const)
      test(`${name}: off in ClickAI, warned and marked as possibly answering`, async () => {
        const db = open("live");
        spoil();
        const { warning } = await inbound(db, false);
        assert.match(warning!, /NOT confirmed stopped/);
        assert.equal(number(db)["inbound_enabled"], false);
        assert.equal(alert(db)?.operation, "inbound_off");
        assert.match(customerLineNotice(number(db))!, /not finished/);
        up();
        hosted().phone_numbers = [E164];
        assert.equal((await inbound(db, false)).warning, null, "retry finishes it");
        assert.deepEqual([alert(db), hosted().status], [null, "paused"]);
      });

    test("on resumes the line and records it as one step", async () => {
      const db = open("live");
      await inbound(db, false);
      assert.equal((await inbound(db, true)).warning, null);
      assert.deepEqual(
        [number(db)["inbound_enabled"], hosted().status, held(db), alert(db)],
        [true, "active", null, null],
      );
    });

    test("on fails to resume: inbound stays off and the line paused", async () => {
      const db = open("live");
      await inbound(db, false);
      let failed = false;
      sarvam.before = (r) => {
        if (r === "PUT status" && !failed) {
          failed = true;
          throw new Error("network down");
        }
      };
      assert.match(await outcome(inbound(db, true)), /inbound stays off/);
      assert.deepEqual(
        [number(db)["inbound_enabled"], hosted().status, held(db)?.source],
        [false, "paused", "inbound_off"],
      );
    });

    test("on is refused when the line also answers a number that is not this customer's", async () => {
      const db = open("live");
      await inbound(db, false);
      hosted().phone_numbers = [E164, "+917900000009"];
      sarvam.writes.length = 0;
      assert.match(await outcome(inbound(db, true)), /Inbound was not switched on/);
      assert.deepEqual([number(db)["inbound_enabled"], resumes()], [false, []]);
    });

    test("on never lifts an admin pause", async () => {
      const db = open("live");
      await byAdmin(db, "pause");
      number(db)["inbound_enabled"] = false;
      assert.match(await outcome(inbound(db, true)), /on an admin pause/);
      assert.equal(hosted().status, "paused");
    });

    test("outbound switches touch no deployment and set no hold", async () => {
      const db = open("live");
      number(db)["outbound_enabled"] = true;
      await assignment.setAssignedNumberDirection(db.client, {
        ...target,
        direction: "outbound",
        enabled: false,
      });
      assert.deepEqual([sarvam.writes, held(db)], [[], null]);
    });
  });

  describe("a failed suspend or release never looks finished or fine", () => {
    for (const [name, act, done] of [
      ["suspend", suspend, "suspended"],
      ["release", release, "released"],
    ] as const) {
      test(`${name} with Sarvam down: held, marked, shown; the retry settles it once`, async () => {
        const db = open("live");
        down();
        assert.match(await outcome(act(db)), /could not confirm/);
        assert.equal(number(db)["status"], "active");
        assert.equal(alert(db)?.operation, name);
        assert.deepEqual(alert(db)?.deployments, [{ id: "dep-live", state: "unconfirmed" }]);
        assert.ok(held(db));
        assert.match(customerLineNotice(number(db))!, /not finished/);
        assert.equal((await loadActivationView(db.client, ORG)).switchedOff, true);
        up();
        await everyAutomaticPath(db);
        assert.deepEqual(resumes(), []);
        await act(db);
        assert.deepEqual([number(db)["status"], alert(db)], [done, null]);
        assert.match(await outcome(act(db)), /released|done/);
        assert.equal(alert(db), null, "a repeat records nothing new");
      });

      test(`${name}: the line paused but the record failed: says which deployment is paused`, async () => {
        const db = open("live");
        sarvam.before = (r) => {
          if (r === "PUT status") number(db)["status"] = "pending";
        };
        assert.match(await outcome(act(db)), /confirmed: dep-live/);
        assert.deepEqual(alert(db)?.deployments, [{ id: "dep-live", state: "paused" }]);
      });
    }

    test("a closure during a Sarvam outage blocks everything and lists what may still answer", async () => {
      const db = open("live");
      down();
      const result = await assignment.closeCustomer(db.client, {
        organizationId: ORG,
        from: "active",
        patch: { lifecycle_status: "suspended" },
      });
      assert.equal(org(db)["lifecycle_status"], "suspended");
      assert.equal(result.incomplete.length, 2, "the campaigns and the line");
      assert.match(result.incomplete[0]!, /Sarvam campaigns could not be listed/);
      assert.deepEqual(alert(db)?.deployments, [{ id: "dep-live", state: "unconfirmed" }]);
      assert.ok(held(db));
      assert.equal(hosted().status, "active", "and it does not claim otherwise");
      up();
      assert.equal(
        (
          await checkInboundAdmission(db.client, {
            organizationId: ORG,
            agentConfigId: "agent_new",
          })
        ).admitted,
        false,
      );
    });

    test("a call already authorized at closure is reported", async () => {
      const db = open("live");
      db.tables["call_logs"] = [
        {
          id: "c1",
          organization_id: ORG,
          direction: "outbound",
          status: "initiated",
          dial_authorized_at: new Date().toISOString(),
          started_at: new Date().toISOString(),
        },
        {
          id: "c2",
          organization_id: ORG,
          direction: "outbound",
          status: "initiated",
          dial_authorized_at: null,
          started_at: new Date().toISOString(),
        },
      ];
      const result = await assignment.closeCustomer(db.client, {
        organizationId: ORG,
        from: "active",
        patch: { lifecycle_status: "suspended" },
      });
      assert.match(result.incomplete.join(), /^1 outbound call\(s\) were already being placed/);
    });
  });

  describe("suspended numbers and closed customers", () => {
    test("a suspended number is never reassigned, even silent", async () => {
      const db = open("suspended");
      hosted().status = "paused";
      assert.match(await outcome(move(db)), /suspended number cannot be reassigned/);
      assert.deepEqual(
        [number(db)["organization_id"], number(db)["status"], sarvam.writes],
        [ORG, "suspended", []],
      );
    });

    for (const status of ["suspended", "cancelled", "archived"])
      test(`no number is assigned to a ${status} customer`, async () => {
        const db = open();
        hosted().status = "paused";
        org(db, OTHER)["lifecycle_status"] = status;
        const asked: string[] = [];
        sarvam.before = (r) => {
          asked.push(r);
        };
        assert.match(
          await outcome(move(db)),
          new RegExp(`not assigned: the customer is ${status}`),
        );
        assert.equal(number(db)["organization_id"], ORG);
        assert.deepEqual(asked, [], "refused before anything is asked of Sarvam or changed");
      });

    test("a destination closed while the move is in progress is caught at the write", async () => {
      const db = open();
      hosted().status = "paused";
      sarvam.before = (r) => {
        if (r === "GET one") org(db, OTHER)["lifecycle_status"] = "suspended";
      };
      assert.match(await outcome(move(db)), /not assigned: the customer is suspended/);
      assert.equal(number(db)["organization_id"], ORG);
    });

    test("provisioning a number for a customer is refused before buying and again before writing", () => {
      const source = readFileSync(
        new URL("./telephony-admin.functions.ts", import.meta.url),
        "utf8",
      ).replaceAll("\r\n", "\n");
      const from = source.indexOf("export const provisionPhoneNumber");
      const body = source.slice(from, source.indexOf("export const ", from + 20));
      const checks = [
        ...body.matchAll(/await closedCustomerReason\(supabaseAdmin, data\.orgId\)/g),
      ];
      assert.equal(checks.length, 2);
      assert.ok(checks[0]!.index < body.indexOf("provisionNumber("));
      assert.ok(checks[1]!.index < body.indexOf(".insert("));
      for (const refusal of [/if \(closedBefore\) throw/, /if \(closedNow\)\s+throw/])
        assert.match(body, refusal);
      const holdAction = source.slice(source.indexOf("export const removeNumberHold"));
      assert.match(holdAction, /requireExpectedOwner\(input\)/);
      assert.match(holdAction, /"numbers\.write"/);
      assert.match(holdAction, /"NUMBER_HOLD_REMOVED"/);
    });
  });
});

describe("11. nothing a person does while a line is being resumed is lost", () => {
  type Reported = { success: boolean; said: string };
  const org = (db: World) => db.tables["organizations"]!.find((o) => o["id"] === ORG)!;
  const held = (db: World) => holdOf(number(db)["metadata"]);
  const alert = (db: World) => lineAlertOf(number(db)["metadata"]);
  const revision = (db: World) =>
    (number(db)["metadata"] as { admin_hold?: { rev?: string } }).admin_hold?.rev;
  const target = { numberId: "num_new", expectedOrgId: ORG };
  const byAdmin = (db: World, action: "pause" | "resume") =>
    deployments.setCustomerDeploymentStatus(db.client, {
      organizationId: ORG,
      deploymentId: "dep-live",
      action,
    });
  const inbound = (db: World, enabled: boolean) =>
    assignment.setAssignedNumberDirection(db.client, { ...target, direction: "inbound", enabled });
  const close = (db: World) =>
    assignment.closeCustomer(db.client, {
      organizationId: ORG,
      from: String(org(db)["lifecycle_status"]),
      patch: { lifecycle_status: "suspended" },
    });
  const open = (state: Parameters<typeof customer>[0], over: Partial<Dep> = {}) => {
    const db = customer(state, over);
    org(db)["lifecycle_status"] = "active";
    return db;
  };
  /** A rejected call is a failure; a returned one is judged by what it says. */
  const report = <T>(work: Promise<T>, succeeded: (value: T) => boolean): Promise<Reported> =>
    work.then(
      (value) => ({ success: succeeded(value), said: JSON.stringify(value) }),
      (e: Error) => ({ success: false, said: e.message }),
    );
  const isResume = (r: string) => r === "PUT status" && hosted().status === "paused";

  interface Path {
    name: string;
    arrange: () => Promise<World>;
    run: (db: World) => Promise<Reported>;
    /** What must still be true of ClickAI's records when the resume was overridden. */
    notRecorded?: (db: World) => void;
  }
  const paths: Path[] = [
    {
      name: "admin Resume",
      arrange: async () => {
        const db = open("live");
        await byAdmin(db, "pause");
        return db;
      },
      run: (db) => report(byAdmin(db, "resume"), (v) => !v.warning),
    },
    {
      name: "Activate",
      arrange: async () => {
        const db = open("live");
        await assignment.suspendAssignedNumber(db.client, { ...target, reason: "x" });
        return db;
      },
      run: (db) => report(assignment.activateAssignedNumber(db.client, target), () => true),
      notRecorded: (db) => assert.equal(number(db)["status"], "suspended"),
    },
    {
      name: "inbound on",
      arrange: async () => {
        const db = open("live");
        await inbound(db, false);
        return db;
      },
      run: (db) => report(inbound(db, true), (v) => !v.warning),
      notRecorded: (db) => assert.equal(number(db)["inbound_enabled"], false),
    },
    {
      name: "provisioning job",
      arrange: async () => open("not_live"),
      run: (db) => report(pipeline(db), (v) => v.state !== "manual_action_required"),
      notRecorded: (db) => assert.equal(number(db)["status"], "provisioning"),
    },
    {
      name: "webhook update",
      arrange: async () => open("live", { webhook_config: { url: "https://clickai.example/old" } }),
      run: (db) =>
        report(
          rotateDeploymentWebhook(
            db.client,
            { organizationId: ORG, confirmPause: true },
            rotationDeps(),
          ),
          (v) => v.outcome === "rotated",
        ),
    },
    {
      name: "webhook recovery",
      arrange: async () => {
        const db = open("live", { status: "paused" });
        assert.ok(
          await saveRecoveryMarker(db.client, ["num_new"], "dep-live", {
            deploymentId: "dep-live",
            originalStatus: "active",
            appId: "Customer-app-1",
            appVersion: 1,
            state: "recovery_required",
            recordedAt: NOW.toISOString(),
          }),
        );
        return db;
      },
      run: (db) =>
        report(
          resumeAfterFailedRotation(db.client, { organizationId: ORG }, rotationDeps()),
          (v) => v.outcome === "resumed" || v.outcome === "already_resumed",
        ),
    },
    {
      name: "version move",
      arrange: async () => open("live"),
      run: async (db) =>
        report(
          remapLiveAgent(
            db.client,
            {
              organizationId: ORG,
              agentConfigId: "agent_new",
              number: { id: "num_new", e164: E164, organizationId: ORG, deploymentId: "dep-live" },
              appId: "Customer-app-1",
              appVersion: 2,
            },
            await defaultLiveRemapDeps(),
          ),
          (v) => v.outcome === "verified" || v.outcome === "rolled_back",
        ),
      notRecorded: (db) => assert.equal(agent(db)["sarvam_app_version"], 1),
    },
    {
      name: "deployment sync",
      arrange: async () => open("live", { webhook_config: undefined }),
      run: (db) =>
        report(
          deployments.syncAgentDeployments(db.client, "agent_new"),
          (v) => v.items[0]!.action !== "error",
        ),
    },
  ];

  /** Does `action` while the resume request is on its way to Sarvam. */
  function duringResume(action: () => Promise<unknown>, also: (r: string) => void = () => {}) {
    const seen = { happened: false };
    sarvam.before = async (r) => {
      if (seen.happened) return also(r);
      if (!isResume(r)) return;
      seen.happened = true;
      await action().catch(() => undefined);
    };
    return seen;
  }
  /** A Pause that could not take the lock: only its record is written, newer than any before. */
  function newerHold(db: World, rev: string) {
    const row = number(db);
    row["metadata"] = {
      ...(row["metadata"] as Record<string, unknown>),
      admin_hold: { source: "pause", at: NOW.toISOString(), rev },
    };
    row["updated_at"] = `changed-${rev}`;
  }
  /** Runs `change` once, just before the first metadata write that `wanted` picks out. */
  function atWrite(
    db: World,
    wanted: (next: Record<string, unknown>, now: Record<string, unknown>) => boolean,
    change: () => void,
  ) {
    const seen = { happened: false };
    const client = db.client as unknown as { from: (table: string) => unknown };
    const from = client.from.bind(client);
    client.from = (table: string) => {
      const query = from(table) as { update: (p: Record<string, unknown>) => unknown };
      if (table !== "phone_numbers") return query;
      const update = query.update.bind(query);
      query.update = (patch) => {
        const next = patch["metadata"] as Record<string, unknown> | undefined;
        const now = (number(db)["metadata"] ?? {}) as Record<string, unknown>;
        if (!seen.happened && next && wanted(next, now)) {
          seen.happened = true;
          change();
        }
        return update(patch);
      };
      return query;
    };
    return seen;
  }
  const pausePressed = (db: World) => () => byAdmin(db, "pause");
  const closurePressed = (db: World) => () => close(db);

  for (const path of paths) {
    describe(path.name, () => {
      test("undisturbed, it resumes the line and reports success", async () => {
        const db = await path.arrange();
        const result = await path.run(db);
        assert.deepEqual([result.success, hosted().status], [true, "active"], result.said);
        assert.deepEqual([held(db), alert(db)], [null, null]);
      });

      test("closure during the resume: paused again, confirmed, held, never success", async () => {
        const db = await path.arrange();
        const seen = duringResume(closurePressed(db));
        const result = await path.run(db);
        assert.ok(seen.happened, "the closure happened during the resume");
        assert.equal(result.success, false, result.said);
        assert.deepEqual(
          [org(db)["lifecycle_status"], hosted().status, held(db)?.source],
          ["suspended", "paused", "pause"],
          result.said,
        );
        assert.match(result.said, /suspended/);
        path.notRecorded?.(db);
      });

      test("Pause during the resume: the hold survives, paused again, never success", async () => {
        const db = await path.arrange();
        const seen = duringResume(pausePressed(db));
        const result = await path.run(db);
        assert.ok(seen.happened);
        assert.equal(result.success, false, result.said);
        assert.deepEqual([hosted().status, held(db)?.source], ["paused", "pause"], result.said);
        assert.equal(alert(db), null, "Sarvam confirmed the pause, so no warning is left");
        path.notRecorded?.(db);
      });

      for (const [what, action] of [
        ["Pause", pausePressed],
        ["closure", closurePressed],
      ] as const)
        test(`${what} during the resume and the pause fails: marked as possibly answering`, async () => {
          const db = await path.arrange();
          duringResume(action(db), (r) => {
            if (r === "PUT status") throw new Error("network down");
          });
          const result = await path.run(db);
          assert.equal(result.success, false, result.said);
          assert.equal(hosted().status, "active", "the fake line really is still answering");
          assert.equal(held(db)?.source, "pause");
          assert.deepEqual(alert(db)?.deployments, [{ id: "dep-live", state: "unconfirmed" }]);
          assert.match(result.said, /NOT confirm/);
        });

      test("Pause during a resume that fails: held, paused, never success", async () => {
        const db = await path.arrange();
        let once = false;
        sarvam.before = async (r) => {
          if (once || !isResume(r)) return;
          once = true;
          await byAdmin(db, "pause").catch(() => undefined);
          throw new Error("network down");
        };
        const result = await path.run(db);
        assert.ok(once);
        assert.equal(result.success, false, result.said);
        assert.deepEqual([hosted().status, held(db)?.source], ["paused", "pause"], result.said);
      });

      test("a pause recorded as the lock is let go is still enforced", async () => {
        const db = await path.arrange();
        const seen = atWrite(
          db,
          (next, now) => Boolean(now["deployment_lock"]) && !next["deployment_lock"],
          () => newerHold(db, "late"),
        );
        const result = await path.run(db);
        assert.ok(seen.happened, "the lock was released");
        assert.equal(result.success, false, result.said);
        assert.deepEqual([hosted().status, held(db)?.source], ["paused", "pause"], result.said);
      });
    });
  }

  describe("a newer hold is never erased", () => {
    for (const path of paths.slice(0, 3))
      test(`${path.name}: a pause landing as the old hold is being cleared survives`, async () => {
        const db = await path.arrange();
        const seen = atWrite(
          db,
          (next, now) => Boolean(now["admin_hold"]) && !next["admin_hold"],
          () => newerHold(db, "newer"),
        );
        const result = await path.run(db);
        assert.ok(seen.happened);
        assert.equal(result.success, false, result.said);
        assert.ok(revision(db), "a hold is still on record");
        assert.deepEqual([held(db)?.source, hosted().status], ["pause", "paused"]);
      });

    test("Remove hold does not remove a pause placed while it was working", async () => {
      const db = open("live");
      await byAdmin(db, "pause");
      atWrite(
        db,
        (next, now) => Boolean(now["admin_hold"]) && !next["admin_hold"],
        () => newerHold(db, "newer"),
      );
      await assert.rejects(assignment.removeAdminHold(db.client, target), /newer pause/);
      assert.equal(revision(db), "newer");
    });

    test("saveLineState clears only the revision it was shown, old records included", async () => {
      const db = open("live");
      number(db)["metadata"] = { admin_hold: { source: "pause", at: "2026-01-01T00:00:00Z" } };
      const old = holdRevision(number(db)["metadata"]);
      assert.ok(old);
      // The same kind of hold asked for again is a new revision, and keeps its source.
      await saveLineState(db.client, "num_new", {
        hold: { source: "inbound_off", at: "2026-01-01T00:00:00Z" },
        keepHold: true,
      });
      assert.equal(held(db)?.source, "pause");
      const renewed = holdRevision(number(db)["metadata"]);
      assert.notEqual(renewed, old);
      assert.equal(await saveLineState(db.client, "num_new", { lift: { hold: old } }), false);
      assert.equal(await saveLineState(db.client, "num_new", { lift: { hold: null } }), false);
      assert.ok(held(db));
      assert.equal(await saveLineState(db.client, "num_new", { lift: { hold: renewed } }), true);
      assert.equal(held(db), null);
    });
  });

  /** Runs `change` once, just before the first number write that records it answering. */
  function atRecord(db: World, change: () => void) {
    const seen = { happened: false };
    const client = db.client as unknown as { from: (table: string) => unknown };
    const from = client.from.bind(client);
    client.from = (table: string) => {
      const query = from(table) as { update: (p: Record<string, unknown>) => unknown };
      if (table !== "phone_numbers") return query;
      const update = query.update.bind(query);
      query.update = (patch) => {
        if (!seen.happened && (patch["status"] === "active" || patch["inbound_enabled"] === true)) {
          seen.happened = true;
          change();
        }
        return update(patch);
      };
      return query;
    };
    return seen;
  }
  const version = async (db: World, appVersion: number) =>
    remapLiveAgent(
      db.client,
      {
        organizationId: ORG,
        agentConfigId: "agent_new",
        number: { id: "num_new", e164: E164, organizationId: ORG, deploymentId: "dep-live" },
        appId: "Customer-app-1",
        appVersion,
      },
      await defaultLiveRemapDeps(),
    );

  for (const path of paths.slice(1, 3))
    test(`${path.name}: a pause recorded as the number is being recorded is never cleared`, async () => {
      const db = await path.arrange();
      const seen = atRecord(db, () => newerHold(db, "while-recording"));
      const result = await path.run(db);
      assert.ok(seen.happened);
      assert.equal(result.success, false, result.said);
      assert.deepEqual([held(db)?.source, hosted().status], ["pause", "paused"], result.said);
    });

  test("the job does not record a number active when a pause lands after the resume", async () => {
    const db = open("not_live");
    let resumed = false;
    sarvam.before = (r) => {
      if (isResume(r)) resumed = true;
      // The first read after the resume: the lock-held check has passed, nothing is recorded.
      else if (resumed && r === "GET one" && !held(db)) newerHold(db, "after-resume");
    };
    const result = await pipeline(db);
    assert.equal(result.state, "manual_action_required", result.note);
    assert.deepEqual(
      [number(db)["status"], hosted().status, held(db)?.source],
      ["provisioning", "paused", "pause"],
      result.note,
    );
  });

  test("the pause cannot be confirmed and only the record shows it: the re-check warns", async () => {
    const db = open("live");
    await byAdmin(db, "pause");
    duringResume(
      async () => newerHold(db, "record-only"),
      (r) => {
        if (r === "PUT status") throw new Error("network down");
      },
    );
    await assert.rejects(byAdmin(db, "resume"), /NOT confirm/);
    assert.deepEqual(alert(db)?.deployments, [{ id: "dep-live", state: "unconfirmed" }]);
  });

  test("Remove hold works only on the hold it was shown", async () => {
    const db = open("live");
    await byAdmin(db, "pause");
    const client = db.client as unknown as { from: (table: string) => unknown };
    const from = client.from.bind(client);
    let placed = false;
    client.from = (table: string) => {
      // The customer is looked up after the number was read and before the hold is removed.
      if (table === "organizations" && !placed) {
        placed = true;
        newerHold(db, "between");
      }
      return from(table);
    };
    await assert.rejects(assignment.removeAdminHold(db.client, target), /newer pause/);
    assert.equal(revision(db), "between");
  });

  test("webhook update: a pause as the lock is let go is reported as a refusal, not a crash", async () => {
    const db = open("live", { webhook_config: { url: "https://clickai.example/old" } });
    atWrite(
      db,
      (next, now) => Boolean(now["deployment_lock"]) && !next["deployment_lock"],
      () => newerHold(db, "late"),
    );
    const result = await rotateDeploymentWebhook(
      db.client,
      { organizationId: ORG, confirmPause: true },
      rotationDeps(),
    );
    assert.deepEqual([result.outcome, hosted().status], ["refused", "paused"], result.detail);
    assert.match(result.detail, /must not answer/);
  });

  for (const [what, action] of [
    ["Pause", pausePressed],
    ["closure", closurePressed],
  ] as const)
    test(`version move: ${what} while it puts an interrupted line back stops it there`, async () => {
      const db = open("live", { status: "paused" });
      assert.ok(
        await saveRecoveryMarker(db.client, ["num_new"], "dep-live", {
          deploymentId: "dep-live",
          originalStatus: "active",
          appId: "Customer-app-1",
          appVersion: 1,
          state: "recovery_required",
          recordedAt: NOW.toISOString(),
        }),
      );
      const seen = duringResume(action(db));
      // Re-verifying the same version: putting the line back is the only resume there is.
      const result = await version(db, 1);
      assert.ok(seen.happened);
      assert.equal(result.outcome, "recovery_required", result.detail);
      assert.deepEqual([hosted().status, held(db)?.source], ["paused", "pause"], result.detail);
    });

  test("a re-check that cannot be read pauses the line", async () => {
    const db = open("live");
    await byAdmin(db, "pause");
    duringResume(async () => db.failNext("organizations", "select", { message: "db down" }));
    await assert.rejects(byAdmin(db, "resume"), /could not be re-checked/);
    assert.deepEqual([hosted().status, held(db)?.source], ["paused", "pause"]);
  });
});

describe("12. nothing a person does while a deployment is being created is lost", () => {
  const org = (db: World) => db.tables["organizations"]!.find((o) => o["id"] === ORG)!;
  const held = (db: World) => holdOf(number(db)["metadata"]);
  const alert = (db: World) => lineAlertOf(number(db)["metadata"]);
  const outcome = (work: Promise<unknown>) =>
    work.then(
      () => "done",
      (e: Error) => e.message,
    );
  const close = (db: World) =>
    assignment.closeCustomer(db.client, {
      organizationId: ORG,
      from: String(org(db)["lifecycle_status"]),
      patch: { lifecycle_status: "suspended" },
    });
  const fresh = () => {
    const db = customer("not_live");
    org(db)["lifecycle_status"] = "active";
    sarvam.all = [];
    number(db)["provider_deployment_id"] = null;
    return db;
  };
  const create = (db: World) =>
    deployments.createInboundDeploymentForNumbers(db.client, {
      phoneNumberIds: ["num_new"],
      name: "x",
    });
  const theirs = (over: Partial<Dep> = {}): Dep => ({
    deployment_id: "dep-lost",
    app_id: "Customer-app-1",
    app_version: 1,
    phone_numbers: [E164],
    status: "active",
    webhook_config: goodWebhook(),
    ...over,
  });
  /** A Pause that could not take the lock: only its record is written. */
  const newerHold = (db: World) => {
    const row = number(db);
    row["metadata"] = {
      ...(row["metadata"] as Record<string, unknown>),
      admin_hold: { source: "pause", at: NOW.toISOString(), rev: "newer" },
    };
    row["updated_at"] = "changed-by-pause";
  };
  /** Does `action` once, as `request` is on its way to Sarvam. */
  function during(request: string, action: () => unknown, also: (r: string) => void = () => {}) {
    const seen = { happened: false };
    sarvam.before = async (r) => {
      if (seen.happened || r !== request) return also(r);
      seen.happened = true;
      await action();
    };
    return seen;
  }
  const statuses = () => sarvam.all.map((d) => d.status);

  test("undisturbed, the deployment is recorded and left answering", async () => {
    const db = fresh();
    assert.equal((await create(db)).outcome, "created");
    assert.deepEqual([statuses(), held(db), alert(db)], [["active"], null, null]);
    assert.equal(number(db)["provider_deployment_id"], "dep-1");
  });

  for (const [what, action] of [
    ["closure", (db: World) => () => close(db)],
    ["Pause", (db: World) => () => newerHold(db)],
  ] as const) {
    test(`${what} during creation: paused, confirmed, held, never success`, async () => {
      const db = fresh();
      const seen = during("POST list", action(db));
      const said = await outcome(create(db));
      assert.ok(seen.happened);
      assert.match(said, /dep-1 was created but must not answer.*Sarvam confirms/);
      assert.deepEqual([statuses(), held(db)?.source, alert(db)], [["paused"], "pause", null]);
      // Still on record, so it can be found and resumed on purpose.
      assert.equal(number(db)["provider_deployment_id"], "dep-1");
    });

    test(`${what} during creation and the pause fails: marked as possibly answering`, async () => {
      const db = fresh();
      during("POST list", action(db), (r) => {
        if (r === "PUT status") throw new Error("network down");
      });
      assert.match(await outcome(create(db)), /NOT confirm/);
      assert.deepEqual([statuses(), held(db)?.source], [["active"], "pause"]);
      assert.deepEqual(alert(db)?.deployments, [{ id: "dep-1", state: "unconfirmed" }]);
    });

    test(`${what} while an existing deployment is adopted: paused, never success`, async () => {
      const db = fresh();
      sarvam.all.push(theirs());
      const seen = during("GET list", action(db));
      const said = await outcome(create(db));
      assert.ok(seen.happened);
      assert.match(said, /dep-lost was adopted but must not answer/);
      assert.deepEqual([statuses(), held(db)?.source], [["paused"], "pause"]);
    });

    test(`${what} while Sarvam creates it but the reply is lost: found and paused`, async () => {
      const db = fresh();
      const seen = during("POST list", async () => {
        sarvam.all.push(theirs());
        await action(db)();
        throw new Error("network down");
      });
      const said = await outcome(create(db));
      assert.ok(seen.happened);
      assert.match(said, /must not answer/);
      assert.deepEqual([statuses(), held(db)?.source], [["paused"], "pause"]);
    });

    test(`${what}, a lost reply and Sarvam unreadable: said plainly and marked`, async () => {
      const db = fresh();
      let posted = false;
      during(
        "POST list",
        async () => {
          posted = true;
          sarvam.all.push(theirs());
          await action(db)();
          throw new Error("network down");
        },
        (r) => {
          if (posted && r === "GET list") throw new Error("still down");
        },
      );
      assert.match(await outcome(create(db)), /could not check.*must not answer/);
      assert.ok(held(db) && alert(db));
    });

    test(`${what} during the job's creation: the job stops and says so`, async () => {
      const db = fresh();
      during("POST list", action(db));
      const result = await pipeline(db);
      assert.deepEqual([result.state, result.step], ["manual_action_required", 7], result.note);
      assert.match(result.note, /must not answer/);
      assert.deepEqual([statuses(), number(db)["status"]], [["paused"], "provisioning"]);
    });
  }

  test("a lost reply and a closure that recorded no hold: the guard holds the numbers", async () => {
    const db = fresh();
    during("POST list", () => {
      sarvam.all.push(theirs());
      org(db)["lifecycle_status"] = "cancelled";
      throw new Error("network down");
    });
    assert.match(await outcome(create(db)), /cancelled.*admin hold/);
    assert.deepEqual([statuses(), held(db)?.source], [["paused"], "pause"]);
  });

  test("a lost reply with nothing against it is left for a retry to adopt", async () => {
    const db = fresh();
    during("POST list", () => {
      sarvam.all.push(theirs());
      throw new Error("network down");
    });
    assert.doesNotMatch(await outcome(create(db)), /must not answer/);
    assert.deepEqual(statuses(), ["active"]);
    sarvam.before = () => undefined;
    assert.equal((await create(db)).outcome, "adopted");
  });

  test("a number moved during creation: nothing recorded and the new deployment paused", async () => {
    const db = fresh();
    during("POST list", () => {
      number(db)["organization_id"] = OTHER;
    });
    assert.match(await outcome(create(db)), /was not recorded.*must not answer/);
    assert.equal(number(db)["provider_deployment_id"] ?? null, null);
    assert.deepEqual(statuses(), ["paused"]);
    assert.equal(held(db), null, "another customer's number is not touched");
  });

  test("a pause recorded as the lock is let go is still enforced", async () => {
    const db = fresh();
    const client = db.client as unknown as { from: (table: string) => unknown };
    const from = client.from.bind(client);
    let placed = false;
    client.from = (table: string) => {
      const query = from(table) as { update: (p: Record<string, unknown>) => unknown };
      if (table !== "phone_numbers") return query;
      const update = query.update.bind(query);
      query.update = (patch) => {
        const next = patch["metadata"] as Record<string, unknown> | undefined;
        const now = (number(db)["metadata"] ?? {}) as Record<string, unknown>;
        if (!placed && next && now["deployment_lock"] && !next["deployment_lock"]) {
          placed = true;
          newerHold(db);
        }
        return update(patch);
      };
      return query;
    };
    assert.match(await outcome(create(db)), /must not answer/);
    assert.ok(placed);
    assert.deepEqual([statuses(), held(db)?.source], [["paused"], "pause"]);
  });
});
