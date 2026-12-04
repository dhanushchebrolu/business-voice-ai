import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runProvisioningPipeline } from "./provisioning-pipeline.server.ts";
import { runProvisioning } from "./provisioning-runs.server.ts";
import {
  authenticateBridge,
  getWorkOrder,
  issueBridgeToken,
  listWorkOrders,
  revokeBridgeTokens,
  sarvamVersionStatus,
  type BridgeAuth,
  type WorkOrderDeps,
} from "./operator-bridge.server.ts";
import { AUTH_FAILURE_MESSAGE, handleBridgeRpc } from "./operator-bridge-mcp.server.ts";
import { CLICKAI_TOOL_NAMES } from "./sarvam-agent-tools-spec.ts";
import {
  ORG,
  OTHER,
  snapshot,
  world,
  deps,
  num,
  operatorAuth,
  toolEvidence,
} from "./provisioning-test-world.test-helper.ts";

/**
 * The operator bridge against an in-memory database and a MOCKED operator
 * client: no Sarvam call is made and no Sarvam token exists anywhere. The
 * operator's Sarvam-side work (clone, configure, commit) is simulated by
 * "building" an agent id and version and reporting it.
 */

type World = ReturnType<typeof world>;
const NOW = new Date("2026-11-26T10:00:00Z");
const USER = "00000000-0000-0000-0000-0000000000aa";

/** A customer who finished onboarding, has a credential and number, but no agent yet. */
function waitingWorld(opts: { credential?: boolean } = {}) {
  const db = world({ appId: null });
  Object.assign(db.tables["agent_voice_language_settings"]![0]!, {
    status: "draft",
    applied_sarvam_app_id: null,
    applied_sarvam_app_version: null,
  });
  db.tables["agent_configs"]![0]!["sarvam_app_version"] = null;
  if (opts.credential === false)
    db.tables["sarvam_agent_integrations"] = db.tables["sarvam_agent_integrations"]!.filter(
      (r) => r["role"] !== "inbound",
    );
  return db;
}

const pipelineFor = (db: World, over: { appId?: string; appVersion?: number } = {}) =>
  deps(db, {
    deployment: { appId: over.appId ?? "Built-agent-1", appVersion: over.appVersion ?? 3 },
  }).d;

const first = (db: World, over = {}) =>
  runProvisioning(
    db.client,
    { organizationId: ORG, trigger: "customer_activate" },
    (a, o, h) => runProvisioningPipeline(a, o, pipelineFor(db, over), h.onStep),
    () => NOW,
  );

function bridgeDeps(
  db: World,
  over: Partial<WorkOrderDeps> = {},
): WorkOrderDeps & { resumed: string[] } {
  const resumed: string[] = [];
  return {
    resumed,
    loadSnapshot: async () => snapshot(),
    baseUrl: "https://clickai.example",
    masterAgentAppId: "Master-agent",
    masterAgentVersion: 2,
    resume: async (org) => {
      resumed.push(org);
      return runProvisioning(
        db.client,
        { organizationId: org, trigger: "admin_retry", force: true },
        (a, o, h) => runProvisioningPipeline(a, o, pipelineFor(db), h.onStep),
        () => NOW,
      );
    },
    ...over,
  };
}

const SIX = [...CLICKAI_TOOL_NAMES];
const bearerFor = (names: readonly string[]) =>
  toolEvidence().filter((e) => names.includes(e.name));

const rawCall = async (
  db: World,
  d: WorkOrderDeps,
  name: string,
  args: Record<string, unknown>,
) => {
  const job = typeof args["workOrderId"] === "string" ? args["workOrderId"] : undefined;
  const out = await handleBridgeRpc(db.client, operatorAuth(db, job), d, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = (out as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { body: JSON.parse(result.content[0]!.text), isError: Boolean(result.isError) };
};

/**
 * The operator's whole flow for tests that are not about the checkpoint itself: a submit
 * first reports the six tools for that agent (once), and carries credential evidence.
 */
const call = async (db: World, d: WorkOrderDeps, name: string, args: Record<string, unknown>) => {
  if (name === "submit_agent_result" && args["toolAuth"] === undefined) {
    const prior = await rawCall(db, d, "report_tools_created", {
      workOrderId: args["workOrderId"],
      agentId: args["agentId"],
      clonedFrom: { agentId: "Master-agent", version: 2 },
      tools: SIX,
    });
    void prior;
    return rawCall(db, d, name, { ...args, toolAuth: bearerFor(SIX) });
  }
  return rawCall(db, d, name, args);
};

describe("bridge tokens", () => {
  /** An open work order, and an admin who may build agents. */
  async function openJob() {
    const db = waitingWorld();
    db.tables["platform_admins"] = [{ user_id: USER, role: "super_admin", is_active: true }];
    await first(db);
    const runId = String(db.tables["provisioning_runs"]![0]!["id"]);
    return { db, runId };
  }

  test("only a hash is stored; the token authenticates until it expires", async () => {
    const { db, runId } = await openJob();
    const t = await issueBridgeToken(db.client, { createdBy: USER, runId, now: NOW });
    const row = db.tables["operator_bridge_tokens"]![0]!;
    assert.notEqual(row["token_hash"], t.token);
    assert.doesNotMatch(JSON.stringify(row), new RegExp(t.token));
    const ok = await authenticateBridge(db.client, `Bearer ${t.token}`, NOW);
    assert.equal(ok.ok, true);
    const later = new Date(NOW.getTime() + 2 * 3_600_000);
    const expired = await authenticateBridge(db.client, `Bearer ${t.token}`, later);
    assert.deepEqual(expired, { ok: false, reason: "expired" });
    assert.match(AUTH_FAILURE_MESSAGE["expired"]!, /create a new one/);
  });

  test("one hour by default, never more than four", async () => {
    const { db, runId } = await openJob();
    const usual = await issueBridgeToken(db.client, { createdBy: USER, runId, now: NOW });
    assert.equal(new Date(usual.expiresAt).getTime() - NOW.getTime(), 3_600_000);
    const t = await issueBridgeToken(db.client, { createdBy: USER, runId, hours: 500, now: NOW });
    assert.equal(new Date(t.expiresAt).getTime() - NOW.getTime(), 4 * 3_600_000);
  });

  test("missing, malformed, unknown and revoked tokens are refused", async () => {
    const { db, runId } = await openJob();
    assert.deepEqual(await authenticateBridge(db.client, null, NOW), {
      ok: false,
      reason: "missing",
    });
    assert.deepEqual(await authenticateBridge(db.client, "Bearer nope", NOW), {
      ok: false,
      reason: "invalid",
    });
    assert.deepEqual(await authenticateBridge(db.client, `Bearer cbr_${"x".repeat(43)}`, NOW), {
      ok: false,
      reason: "invalid",
    });
    const t = await issueBridgeToken(db.client, { createdBy: USER, runId, now: NOW });
    assert.equal(await revokeBridgeTokens(db.client, NOW), 1);
    assert.deepEqual(await authenticateBridge(db.client, `Bearer ${t.token}`, NOW), {
      ok: false,
      reason: "revoked",
    });
  });
});

describe("MCP protocol", () => {
  test("initialize, tools/list, ping, notifications and unknown methods", async () => {
    const db = world();
    const d = bridgeDeps(db);
    const rpc = (method: string, params?: object) =>
      handleBridgeRpc(db.client, operatorAuth(db), d, { jsonrpc: "2.0", id: 7, method, params });
    const init = (await rpc("initialize", { protocolVersion: "2025-06-18" })) as {
      result: { protocolVersion: string; capabilities: object };
    };
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.ok(init.result.capabilities);
    const list = (await rpc("tools/list")) as { result: { tools: { name: string }[] } };
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
      "get_agent_work_order",
      "list_agent_work_orders",
      "report_blocker",
      "report_tools_created",
      "submit_agent_result",
    ]);
    assert.deepEqual(await rpc("ping"), { jsonrpc: "2.0", id: 7, result: {} });
    assert.equal(await rpc("notifications/initialized"), null);
    assert.equal(((await rpc("nope")) as { error: { code: number } }).error.code, -32601);
    assert.equal(
      (
        (await handleBridgeRpc(db.client, operatorAuth(db), d, { id: 1 })) as {
          error: { code: number };
        }
      ).error.code,
      -32600,
    );
  });
});

describe("work orders", () => {
  test("a customer waiting for an agent is listed; nothing else is", async () => {
    const db = waitingWorld();
    assert.deepEqual(await listWorkOrders(db.client), [], "no job yet");
    await first(db);
    const list = await listWorkOrders(db.client);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.stage, "needs_agent");
    assert.match(list[0]!.agentName, /^clickai-org_new-agent_ne/);
  });

  test("the order carries the generated spec, template, fingerprint and steps, and no secrets or other tenants", async () => {
    const db = waitingWorld();
    await first(db);
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const order = await getWorkOrder(db.client, id, bridgeDeps(db));
    assert.equal(order.templateAgentAppId, "Master-agent");
    assert.ok(order.fingerprint);
    assert.equal(order.credentialIssued, true);
    assert.equal(order.tools.length, 7);
    assert.equal(
      order.clone.prompt.action,
      "replace_prompt",
      "a lead-capture-only customer needs a different prompt than the full master",
    );
    assert.match((order.clone.prompt as { text: string }).text, /## Guardrails/);
    assert.doesNotMatch(
      (order.clone.prompt as { text: string }).text,
      /Reply in the language the person is speaking/,
    );
    assert.match(order.instructions.join(" "), /submit_agent_result/);
    const text = JSON.stringify(order);
    assert.doesNotMatch(text, /token_hash|Bearer [A-Za-z0-9]{20}|org_other|agent_other|7900000001/);
    assert.match(text, /clickai\.example/);
  });

  test("incomplete onboarding data is reported, not turned into an agent", async () => {
    const db = waitingWorld();
    await first(db);
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const d = bridgeDeps(db, {
      loadSnapshot: async () => ({ ...snapshot({ calendar_book: true }), services: [] }),
    });
    const r = await call(db, d, "get_agent_work_order", { workOrderId: id });
    assert.equal(r.isError, true);
    assert.equal(r.body.error, "not_ready");
  });

  test("an unknown or closed work order is not found", async () => {
    const db = waitingWorld();
    const r = await call(db, bridgeDeps(db), "get_agent_work_order", { workOrderId: "nope" });
    assert.equal(r.body.error, "not_found");
  });
});

describe("submitting the built agent", () => {
  const setup = async () => {
    const db = waitingWorld();
    await first(db);
    const d = bridgeDeps(db);
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const order = await getWorkOrder(db.client, id, d);
    return { db, d, id, fp: order.fingerprint };
  };

  test("registers the agent, applies voice settings, resumes the job and activates the number", async () => {
    const { db, d, id, fp } = await setup();
    assert.notEqual(num(db, "num_new")["status"], "active");
    const r = await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: fp,
    });
    assert.equal(r.isError, false, JSON.stringify(r.body));
    assert.deepEqual(r.body, { status: "registered", jobResumed: true });
    const agent = db.tables["agent_configs"]![0]!;
    assert.equal(agent["sarvam_app_id"], "Built-agent-1");
    assert.equal(agent["sarvam_app_version"], 3);
    const vl = db.tables["agent_voice_language_settings"]![0]!;
    assert.equal(vl["status"], "applied");
    assert.equal(vl["applied_sarvam_app_version"], 3);
    assert.equal(
      num(db, "num_new")["status"],
      "active",
      "deployment, routing and activation followed",
    );
    assert.equal(db.tables["provisioning_runs"]![0]!["status"], "succeeded");
    const events = (db.tables["provisioning_run_events"] ?? []).map((e) => e["event"]);
    assert.ok(events.includes("agent_submitted"));
    assert.doesNotMatch(
      JSON.stringify(db.tables["provisioning_run_events"]),
      /"token":"cbr_abcd".*secret/,
    );
  });

  test("new customer: only a version Sarvam lists as committed is registered, deployed and verified", async () => {
    const { db, d, id, fp } = await setup();
    const asked: string[] = [];
    d.versionStatus = async (appId, version) => {
      asked.push(`${appId}@${version}`);
      return version === 3 ? "committed" : "draft";
    };
    const r = await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: fp,
    });
    assert.equal(r.isError, false, JSON.stringify(r.body));
    assert.deepEqual(asked, ["Built-agent-1@3"]);
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_version"], 3);
    assert.equal(num(db, "num_new")["verified_sarvam_app_version"], 3);
  });

  for (const [status, message] of [
    ["draft", /editable draft/],
    ["missing", /lists no version/],
    ["unknown", /Could not confirm/],
  ] as const)
    test(`a version Sarvam reports as ${status} is refused: nothing registered, nothing deployed`, async () => {
      const { db, d, id, fp } = await setup();
      d.versionStatus = async () => status;
      const r = await call(db, d, "submit_agent_result", {
        workOrderId: id,
        agentId: "Built-agent-1",
        version: 2,
        fingerprint: fp,
      });
      assert.equal(r.body.error, "conflict");
      assert.match(r.body.message ?? JSON.stringify(r.body), message);
      assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], null);
      assert.notEqual(num(db, "num_new")["status"], "active");
    });

  test("sarvamVersionStatus reads Sarvam's list: committed, draft, missing, and unknown on a failed or malformed read", async () => {
    const list = {
      versions: [
        { app_version: 1, status: "committed" },
        { app_version: 2, status: "draft" },
      ],
    };
    const mcp = (answer: unknown) => ({
      call: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    assert.equal(await sarvamVersionStatus(mcp(list), "A", 1), "committed");
    assert.equal(await sarvamVersionStatus(mcp(list), "A", 2), "draft");
    assert.equal(await sarvamVersionStatus(mcp(list), "A", 3), "missing");
    assert.equal(await sarvamVersionStatus(mcp(new Error("timeout")), "A", 1), "unknown");
    assert.equal(await sarvamVersionStatus(mcp({}), "A", 1), "unknown");
    assert.equal(
      await sarvamVersionStatus(
        mcp({ versions: [{ app_version: 1, status: "archived" }] }),
        "A",
        1,
      ),
      "unknown",
    );
  });

  test("submitting twice changes nothing and creates no second deployment", async () => {
    const { db, d, id, fp } = await setup();
    const args = { workOrderId: id, agentId: "Built-agent-1", version: 3, fingerprint: fp };
    await call(db, d, "submit_agent_result", args);
    const again = await call(db, d, "submit_agent_result", args);
    assert.equal(again.isError, false);
    assert.equal(again.body.status, "already_registered");
    assert.equal(
      d.resumed.length,
      2,
      "one resume for the tools report, one for the registration; the repeat adds none",
    );
    assert.equal(db.tables["provisioning_runs"]!.length, 1);
  });

  test("an agent built from an outdated work order is refused and not registered", async () => {
    const { db, d, id } = await setup();
    const r = await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: "stale-fingerprint",
    });
    assert.equal(r.body.error, "conflict");
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], null);
    assert.equal(
      d.resumed.length,
      1,
      "only the tools report resumed the job; nothing was registered",
    );
  });

  test("the master template, malformed ids and bad versions are refused", async () => {
    const { db, d, id, fp } = await setup();
    const submit = (agentId: string, version: number) =>
      call(db, d, "submit_agent_result", { workOrderId: id, agentId, version, fingerprint: fp });
    assert.equal((await submit("Master-agent", 1)).body.error, "conflict");
    assert.equal((await submit("x y!", 1)).body.error, "invalid");
    assert.equal((await submit("Built-agent-1", 0)).body.error, "invalid");
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], null);
  });

  test("a different agent for a customer that already has one needs the admin screen", async () => {
    const { db, d, id, fp } = await setup();
    await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: fp,
    });
    const r = await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-2",
      version: 1,
      fingerprint: fp,
    });
    assert.equal(r.isError, true);
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], "Built-agent-1");
  });

  test("if resuming fails the agent stays registered and the sweep continues the job", async () => {
    const db = waitingWorld();
    await first(db);
    const d = bridgeDeps(db, {
      resume: async () => {
        throw new Error("temporary outage");
      },
    });
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const fp = (await getWorkOrder(db.client, id, d)).fingerprint;
    const r = await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: fp,
    });
    assert.deepEqual(r.body, { status: "registered", jobResumed: false });
    const { sweepProvisioningRetries } = await import("./provisioning-runs.server.ts");
    const started: string[] = [];
    await sweepProvisioningRetries(db.client, {
      now: NOW,
      run: async (_a, i) => {
        started.push(i.organizationId);
        return { runId: id, claimed: true, status: "succeeded", result: null };
      },
    });
    assert.deepEqual(started, [ORG]);
  });
});

describe("operator view of a work order", () => {
  const prepared = async (caps?: Record<string, boolean>) => {
    const db = waitingWorld();
    db.tables["organizations"]![0]!["name"] = "New Clinic Pvt Ltd";
    await first(db);
    const d = bridgeDeps(db, caps ? { loadSnapshot: async () => snapshot(caps) } : {});
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    return { db, d, id };
  };

  test("carries everything the operator needs and no full phone number or secret", async () => {
    const { db, d, id } = await prepared();
    const order = await getWorkOrder(db.client, id, d);
    assert.equal(order.status, "WAITING_FOR_AGENT_CREATION");
    assert.equal(order.customer, "New Clinic Pvt Ltd");
    assert.equal(order.customerId, ORG);
    assert.equal(order.jobId, id);
    assert.equal(order.businessType, "dental_clinic");
    assert.equal(order.assignedNumber, "••••0002");
    assert.equal(order.template.kind, "universal_master");
    assert.equal(order.template.masterAgentAppId, "Master-agent");
    assert.ok(order.agent.voiceLanguage);
    assert.ok(order.agent.enabledCapabilities.length);
    assert.equal(order.summary.services, 1);
    assert.ok(
      order.checklist.every((c) => c.ok),
      JSON.stringify(order.checklist),
    );
    assert.doesNotMatch(JSON.stringify(order), /7900000002|token_hash/);
    assert.match(order.instructions[0]!, /report_blocker/);
  });

  test("template profile follows the tools: Booking with booking tools, otherwise Enquiry", async () => {
    const enquiry = await prepared({ capture_lead: true });
    const e = await getWorkOrder(enquiry.db.client, enquiry.id, enquiry.d);
    assert.equal(e.template.profile, "enquiry");
    const booking = await prepared({ calendar_book: true, capture_lead: true });
    const order = await getWorkOrder(booking.db.client, booking.id, booking.d);
    assert.equal(order.template.profile, "booking");
    assert.ok(order.summary.tools.includes("check_availability"));
  });
});

describe("missing Sarvam authentication", () => {
  test("report_blocker parks the job for the operator: no retry, nothing created, visible in the list", async () => {
    const db = waitingWorld();
    await first(db);
    const d = bridgeDeps(db);
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const r = await call(db, d, "report_blocker", {
      workOrderId: id,
      reason: "sarvam_auth_required",
    });
    assert.equal(r.isError, false);
    assert.match(r.body.message, /Sign in/i);
    const run = db.tables["provisioning_runs"]![0]!;
    assert.equal(run["failure_code"], "WAITING_FOR_OPERATOR");
    assert.equal(run["status"], "waiting");
    assert.equal(run["next_attempt_at"] ?? null, null);
    assert.equal((await listWorkOrders(db.client))[0]!.blocked, true);
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], null);
    assert.equal(num(db, "num_new")["status"], "provisioning");
    // The sweep never retries an operator-blocked job: it only resumes once an agent exists.
    const { sweepProvisioningRetries } = await import("./provisioning-runs.server.ts");
    const started: string[] = [];
    await sweepProvisioningRetries(db.client, {
      now: new Date(NOW.getTime() + 3600_000),
      run: async (_a, i) => {
        started.push(i.organizationId);
        return { runId: id, claimed: true, status: "succeeded", result: null };
      },
    });
    assert.deepEqual(started, []);
    // After the operator signs in again, the same job continues to completion.
    const fp = (await getWorkOrder(db.client, id, d)).fingerprint;
    const done = await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: fp,
    });
    assert.equal(done.body.status, "registered");
    assert.equal(db.tables["provisioning_runs"]!.length, 1, "same job, no new one");
    assert.equal(num(db, "num_new")["status"], "active");
  });

  test("blocker reports for unknown jobs are refused", async () => {
    const db = waitingWorld();
    const r = await call(db, bridgeDeps(db), "report_blocker", {
      workOrderId: "nope",
      reason: "sarvam_auth_required",
    });
    assert.equal(r.body.error, "not_found");
  });
});

describe("recovery and ownership", () => {
  test("agent built but the result never arrived: the second run reuses the same agent id, no duplicate registration", async () => {
    const db = waitingWorld();
    await first(db);
    const d = bridgeDeps(db);
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const fp = (await getWorkOrder(db.client, id, d)).fingerprint;
    // Attempt 1: the call never reached ClickAI, so nothing is recorded.
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], null);
    // Attempt 2: the operator finds the agent by its exact name and reports it.
    const args = { workOrderId: id, agentId: "Built-agent-1", version: 3, fingerprint: fp };
    assert.equal((await call(db, d, "submit_agent_result", args)).body.status, "registered");
    assert.equal(
      (await call(db, d, "submit_agent_result", args)).body.status,
      "already_registered",
    );
    assert.equal(db.tables["provisioning_runs"]!.length, 1);
  });

  test("a customer that is already live is never served or written", async () => {
    const db = waitingWorld();
    await first(db);
    db.tables["provisioning_runs"]!.push({
      id: "run_live",
      organization_id: OTHER,
      status: "succeeded",
      current_step: "active",
      phone_number_id: "num_other",
      step_states: {},
    });
    const d = bridgeDeps(db);
    assert.equal((await listWorkOrders(db.client)).length, 1);
    const get = await call(db, d, "get_agent_work_order", { workOrderId: "run_live" });
    assert.equal(get.body.error, "not_found");
    const submit = await call(db, d, "submit_agent_result", {
      workOrderId: "run_live",
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: "x",
    });
    assert.equal(submit.body.error, "not_found");
    assert.equal(db.tables["agent_configs"]![1]!["sarvam_app_id"], "Other-app");
    assert.equal(num(db, "num_other")["provider_deployment_id"], "dep-other");
  });

  test("a job whose customer already has a different agent refuses the submitted one", async () => {
    const db = waitingWorld();
    (db.tables["provisioning_runs"] ??= []).push({
      id: "run_other",
      organization_id: OTHER,
      status: "waiting",
      current_step: "waiting_for_agent",
      phone_number_id: "num_other",
      step_states: {},
    });
    const r = await call(db, bridgeDeps(db), "submit_agent_result", {
      workOrderId: "run_other",
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: "anything",
    });
    assert.equal(r.isError, true);
    assert.equal(db.tables["agent_configs"]![1]!["sarvam_app_id"], "Other-app");
  });

  test("activation is blocked when the deployment does not show the submitted agent version", async () => {
    const db = waitingWorld();
    await first(db);
    const d = bridgeDeps(db, {
      resume: async (org) =>
        runProvisioning(
          db.client,
          { organizationId: org, trigger: "admin_retry", force: true },
          (a, o, h) =>
            runProvisioningPipeline(
              a,
              o,
              pipelineFor(db, { appId: "Built-agent-1", appVersion: 9 }),
              h.onStep,
            ),
          () => NOW,
        ),
    });
    const id = (await listWorkOrders(db.client))[0]!.workOrderId;
    const fp = (await getWorkOrder(db.client, id, d)).fingerprint;
    await call(db, d, "submit_agent_result", {
      workOrderId: id,
      agentId: "Built-agent-1",
      version: 3,
      fingerprint: fp,
    });
    assert.notEqual(num(db, "num_new")["status"], "active");
    assert.equal(db.tables["provisioning_runs"]![0]!["failure_code"], "DEPLOYMENT_VERIFY_FAILED");
    assert.notEqual(db.tables["provisioning_runs"]![0]!["status"], "succeeded");
  });
});
