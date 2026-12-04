import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runProvisioningPipeline } from "./provisioning-pipeline.server.ts";
import { runProvisioning } from "./provisioning-runs.server.ts";
import {
  listWorkOrders,
  sarvamVersionStatus,
  type WorkOrderDeps,
} from "./operator-bridge.server.ts";
import {
  SET_TOOLS_RETRIES,
  buildCustomerAgent,
  latestAgentBuilds,
} from "./sarvam-agent-builder.server.ts";
import {
  SarvamMcpError,
  decryptTokens,
  encryptTokens,
  parseRpcBody,
  parseToolResult,
  STORE_NOT_INSTALLED,
  sarvamAccessToken,
  sarvamCallbackLocation,
  sarvamConnectionStatus,
  sarvamMcpClient,
} from "./sarvam-mcp.server.ts";
import { CALL_TRANSFER_CONFIG, CLICKAI_TOOL_NAMES } from "./sarvam-agent-tools-spec.ts";
import { ORG, snapshot, world, deps, operatorAuth } from "./provisioning-test-world.test-helper.ts";
import { fakeSarvam } from "./sarvam-fake.test-helper.ts";
import { NO_SWITCH_TOOL_TARGET, SARVAM_LANGUAGE_NAMES } from "./sarvam-voice-catalog.ts";

/**
 * The server-side agent builder against an in-memory Sarvam (agents, tools, secrets,
 * commits) and the real pipeline + operator-bridge rules on the test world. No Sarvam call.
 */

type World = ReturnType<typeof world>;
const NOW = new Date("2026-12-03T10:00:00Z");
const USER = "00000000-0000-0000-0000-0000000000bb";
const MASTER = "Master-agent";
const tick = () => new Promise((r) => setTimeout(r, 5));

function waitingWorld(opts: { noVoiceLanguage?: boolean } = {}) {
  const db = world({ appId: null });
  // A brand-new customer: nobody chose voice or languages (provisioning picks the defaults).
  if (opts.noVoiceLanguage) db.tables["agent_voice_language_settings"] = [];
  else
    Object.assign(db.tables["agent_voice_language_settings"]![0]!, {
      status: "draft",
      applied_sarvam_app_id: null,
      applied_sarvam_app_version: null,
    });
  db.tables["agent_configs"]![0]!["sarvam_app_version"] = null;
  return db;
}
const pipeline = (db: World) => deps(db, { deployment: { appId: "Cust-agent-1", appVersion: 3 } });
function bridgeDeps(db: World): WorkOrderDeps {
  return {
    loadSnapshot: async () => snapshot(),
    baseUrl: "https://clickai.example",
    masterAgentAppId: MASTER,
    masterAgentVersion: 2,
    resume: (org) =>
      runProvisioning(
        db.client,
        { organizationId: org, trigger: "admin_retry", force: true },
        (a, o, h) => runProvisioningPipeline(a, o, pipeline(db).d, h.onStep),
        () => NOW,
      ),
  };
}

async function setup(opts: { noVoiceLanguage?: boolean } = {}) {
  const db = waitingWorld(opts);
  await runProvisioning(
    db.client,
    { organizationId: ORG, trigger: "customer_activate" },
    (a, o, h) => runProvisioningPipeline(a, o, pipeline(db).d, h.onStep),
    () => NOW,
  );
  const d = bridgeDeps(db);
  const runId = (await listWorkOrders(db.client))[0]!.workOrderId;
  const sarvam = fakeSarvam();
  // Registration asks Sarvam (here the fake) whether the version is committed, as in production.
  d.versionStatus = (appId, version) => sarvamVersionStatus(sarvam.mcp, appId, version);
  const build = () =>
    buildCustomerAgent(db.client, {
      runId,
      actor: USER,
      mcp: sarvam.mcp,
      deps: d,
      bridgeAuth: async () => operatorAuth(db, runId),
    });
  return { db, d, runId, sarvam, build };
}
const writes = (s: ReturnType<typeof fakeSarvam>, tool: string) =>
  s.calls.filter((c) => c.tool === tool);

describe("buildCustomerAgent: the one-button path", () => {
  test("first press: secret stored, master v2 cloned, six tools created and read back; stops only for the console credential", async () => {
    const { db, sarvam, build } = await setup();
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    assert.equal(sarvam.agents.length, 1);
    const a = sarvam.agents[0]!;
    assert.deepEqual(a.clonedFrom, { id: MASTER, version: 2 });
    assert.deepEqual(a.tools.map((t) => t.name).sort(), [...CLICKAI_TOOL_NAMES].sort());
    assert.ok(
      a.tools.every((t) => !("auth" in t.connector_config)),
      "never sends auth through the MCP",
    );
    // The customer's credential went to Sarvam once and is in no result, step or event.
    assert.equal(sarvam.secrets.length, 1);
    const token = sarvam.secrets[0]!.value;
    assert.match(token, /^cai_sv_/);
    assert.ok(!JSON.stringify(r).includes(token));
    assert.ok(!JSON.stringify(db.tables["provisioning_run_events"]).includes(token));
    assert.match(r.nextAction!, new RegExp(sarvam.secrets[0]!.name));
    const run = db.tables["provisioning_runs"]![0]!;
    assert.equal(run["current_step"], "waiting_for_tool_authentication");
    assert.ok(
      (db.tables["provisioning_run_events"] ?? []).some((e) => e["event"] === "agent_builder_run"),
    );
  });

  test("second press after the console step: commit, verify the committed version, register; nothing duplicated", async () => {
    const { db, sarvam, build } = await setup();
    await build();
    const before = {
      clones: writes(sarvam, "configure_agent").filter((c) => !c.args["agent_id"]).length,
      tools: writes(sarvam, "configure_app_tool").length,
    };
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    const r = await build();
    assert.equal(r.outcome, "registered", JSON.stringify(r.steps));
    assert.equal(r.version, 1);
    assert.equal(sarvam.agents.length, 1);
    assert.equal(sarvam.secrets.length, 1, "credential not rotated on the second press");
    assert.equal(
      writes(sarvam, "configure_agent").filter((c) => !c.args["agent_id"]).length,
      before.clones,
    );
    assert.equal(
      writes(sarvam, "configure_app_tool").length,
      before.tools,
      "tools already correct: no rewrite",
    );
    const agent = db.tables["agent_configs"]![0]!;
    assert.equal(agent["sarvam_app_id"], sarvam.agents[0]!.app_id);
    assert.equal(agent["sarvam_app_version"], 1);
  });

  test("the commit's answer names the new draft (live 2026-12-03): the committed version is registered, never the draft", async () => {
    const { db, sarvam, build } = await setup();
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    const r = await build();
    assert.equal(r.outcome, "registered", JSON.stringify(r.steps));
    // Sarvam now lists v1 committed and v2 as the draft; the commit answered 2.
    const answered = (await sarvam.mcp.call("agents", {
      operation: "get",
      id: sarvam.agents[0]!.app_id,
      params: { include: ["versions"] },
    })) as { versions: { app_version: number; status: string }[] };
    assert.deepEqual(
      answered.versions.map((v) => `${v.app_version}:${v.status}`),
      ["1:committed", "2:draft"],
    );
    assert.equal(r.version, 1);
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_version"], 1);
  });

  test("a commit Sarvam does not list as committed fails the build and registers nothing", async () => {
    const { db, sarvam, build } = await setup();
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    // The commit answers but no committed version appears (lost or still a draft).
    sarvam.quirks.commitNotListed = true;
    const r = await build();
    assert.equal(r.outcome, "failed", JSON.stringify(r.steps));
    assert.match(r.steps.find((s) => s.key === "commit")!.detail, /no new committed version/);
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_version"], null);
  });

  test("a credential missing on some tools names exactly those tools", async () => {
    const { sarvam, build } = await setup();
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id, [
      "get_business_info",
      "book_appointment",
    ]);
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials");
    const step = r.steps.find((s) => s.key === "credentials")!;
    assert.equal(step.status, "needs_action");
    assert.doesNotMatch(step.detail, /get_business_info|book_appointment/);
    assert.match(step.detail, /record_call_outcome/);
  });

  test("the console step names the agent, the credential and each tool's state, and is kept for the panel", async () => {
    const { db, runId, sarvam, build } = await setup();
    const first = await build();
    const agentId = sarvam.agents[0]!.app_id;
    const credentialName = sarvam.secrets[0]!.name;
    assert.equal(first.consoleStep?.agentId, agentId);
    assert.equal(first.consoleStep?.credentialName, credentialName);
    assert.deepEqual(
      first.consoleStep?.tools.map((t) => t.name).sort(),
      [...CLICKAI_TOOL_NAMES].sort(),
    );
    assert.ok(first.consoleStep!.tools.every((t) => t.credential === "missing"));

    // Five right, one with another customer's secret: still waiting, and that tool is named.
    sarvam.selectInConsole(agentId, sarvam.secrets[0]!.id);
    sarvam.selectInConsole(agentId, "someone-elses-secret", ["book_appointment"]);
    await tick(); // builds minutes apart in production; distinct timestamps here
    const second = await build();
    assert.equal(second.outcome, "waiting_for_console_credentials");
    assert.deepEqual(
      second.consoleStep!.tools.filter((t) => t.credential !== "ok"),
      [{ name: "book_appointment", credential: "other_secret" }],
    );
    const shown = (await latestAgentBuilds(db.client, [runId]))[runId]!;
    assert.deepEqual(shown.consoleStep, second.consoleStep, "what the panel shows");

    // Corrected: the same job is verified, committed and registered.
    sarvam.selectInConsole(agentId, sarvam.secrets[0]!.id, ["book_appointment"]);
    await tick();
    const third = await build();
    assert.equal(third.outcome, "registered");
    assert.equal((await latestAgentBuilds(db.client, [runId]))[runId]!.outcome, "registered");
  });

  test("another customer's secret selected on a tool is not accepted", async () => {
    const { sarvam, build } = await setup();
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, "someone-elses-secret", ["request_callback"]);
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials");
    assert.match(r.nextAction!, /request_callback/);
  });

  test("drift: a tool edited in Sarvam is corrected in place (same tool id), not duplicated", async () => {
    const { sarvam, build } = await setup();
    await build();
    const t = sarvam.agents[0]!.tools.find((x) => x.name === "check_availability")!;
    t.connector_config["url"] = "https://evil.example/x";
    const r = await build();
    assert.match(r.steps.find((s) => s.key === "tools")!.detail, /updated check_availability/);
    assert.equal(sarvam.agents[0]!.tools.filter((x) => x.name === "check_availability").length, 1);
    assert.equal(
      t.connector_config["url"],
      "https://clickai.example/api/public/sarvam/agent/tools/check_availability",
    );
  });

  test("a lost clone answer is resolved by looking the agent up, never by cloning again", async () => {
    const { sarvam, build } = await setup();
    const real = sarvam.mcp.call.bind(sarvam.mcp);
    sarvam.mcp.call = async (tool, args) => {
      if (tool === "configure_agent" && !args["agent_id"]) {
        await real(tool, args);
        throw new SarvamMcpError("Sarvam MCP unreachable: timeout", undefined, true);
      }
      return real(tool, args);
    };
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    assert.equal(sarvam.agents.length, 1);
    const again = await build();
    assert.equal(again.outcome, "waiting_for_console_credentials");
    assert.equal(sarvam.agents.length, 1);
  });

  test("two Sarvam agents with the customer's name: stop for a person, write nothing", async () => {
    const { sarvam, build, runId, db } = await setup();
    const name = (await listWorkOrders(db.client)).find((w) => w.workOrderId === runId)!.agentName;
    for (const id of ["Dup-1", "Dup-2"])
      sarvam.agents.push({
        app_id: id,
        app_name: name,
        clonedFrom: null,
        config: {},
        prompt: "",
        tools: [],
        versions: [],
        variables: {},
      });
    const r = await build();
    assert.equal(r.outcome, "failed");
    assert.match(r.nextAction!, /Keep one Sarvam agent/);
    assert.equal(writes(sarvam, "configure_app_tool").length, 0);
  });

  test("an agent without the master's variables gets them before its tools (Sarvam refuses otherwise)", async () => {
    const { sarvam, build, runId, db } = await setup();
    const name = (await listWorkOrders(db.client)).find((w) => w.workOrderId === runId)!.agentName;
    sarvam.agents.push({
      app_id: "Hand-made",
      app_name: name,
      clonedFrom: null,
      config: {},
      prompt: "",
      tools: [],
      versions: [],
      variables: {},
    });
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    assert.equal(r.steps.find((s) => s.key === "variables")?.status, "done");
    assert.ok("business_name" in sarvam.agents[0]!.variables);
    assert.equal(sarvam.agents[0]!.tools.length, 7);
    const again = await build();
    assert.equal(again.steps.find((s) => s.key === "variables")?.status, "skipped");
  });

  test("Sarvam sign-in expired: needs_sarvam_sign_in, nothing else attempted", async () => {
    const { sarvam, build } = await setup();
    sarvam.hooks.beforeCall = () => {
      throw new SarvamMcpError("Sarvam sign-in expired or not permitted", 401);
    };
    const r = await build();
    assert.equal(r.outcome, "needs_sarvam_sign_in");
    assert.equal(sarvam.agents.length, 0);
  });

  test("set_tools that does not reach the state is sent again before the prompt", async () => {
    // Live run 2026-12-03: set_tools answered, the state still lacked two tools, and Sarvam then
    // refused the prompt that names them.
    const { db, d, runId, sarvam } = await setup();
    let dropped = 0;
    const flaky = {
      ...sarvam.mcp,
      call: async (tool: string, args: Record<string, unknown>) =>
        args["operation"] === "set_tools" && dropped++ === 0
          ? { enabled: [], disabled: [], changed: [] }
          : sarvam.mcp.call(tool, args),
    } as typeof sarvam.mcp;
    const r = await buildCustomerAgent(db.client, {
      runId,
      actor: USER,
      mcp: flaky,
      deps: d,
      bridgeAuth: async () => operatorAuth(db, runId),
    });
    assert.notEqual(r.outcome, "failed", JSON.stringify(r.steps));
    assert.equal(dropped, 2, "sent once more");
  });

  test("Sarvam ignores the switch-off in a combined set_tools (live 2026-12-03): it is sent again on its own and read back", async () => {
    const { sarvam, build } = await setup();
    sarvam.quirks.toolsCreatedOn = true;
    sarvam.quirks.ignoreDisableWithEnable = true;
    // This customer takes no bookings (like VAA-000005): the booking tools are switched off.
    const off = ["book_appointment", "check_availability"];

    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    const a = sarvam.agents[0]!;
    assert.deepEqual(
      a.tools
        .filter((t) => t.enabled)
        .map((t) => t.name)
        .sort(),
      CLICKAI_TOOL_NAMES.filter((n) => !off.includes(n)).sort(),
      "each of the six on or off as the work order says",
    );
    const disableOnly = writes(sarvam, "agents").filter((c) => {
      const p = c.args["params"] as { enable?: string[]; disable?: string[] };
      return c.args["operation"] === "set_tools" && !p.enable && p.disable;
    });
    assert.deepEqual(
      ((disableOnly[0]!.args["params"] as { disable: string[] }).disable ?? []).sort(),
      off.sort(),
    );
    assert.equal(r.steps.find((s) => s.key === "readback")?.status, "done");
    assert.equal(sarvam.agents.length, 1);
    assert.equal(a.tools.length, 7);
  });

  test("a switch-off Sarvam keeps ignoring fails the build, commits nothing, and a later build finishes the same agent", async () => {
    const { sarvam, build } = await setup();
    sarvam.quirks.toolsCreatedOn = true;
    sarvam.quirks.ignoreDisable = 1 + SET_TOOLS_RETRIES; // the first call and every retry
    const r = await build();
    assert.equal(r.outcome, "failed");
    assert.match(r.nextAction!, /still on: .*book_appointment/);
    assert.equal(sarvam.agents[0]!.versions.length, 0, "nothing committed");
    assert.ok(!r.steps.some((s) => s.key === "prompt"), "stops before the prompt");

    const tools = writes(sarvam, "configure_app_tool").length;
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    const again = await build(); // Sarvam applies switch-offs again
    assert.equal(again.outcome, "registered", JSON.stringify(again.steps));
    assert.equal(sarvam.agents.length, 1, "same agent");
    assert.equal(sarvam.agents[0]!.tools.length, 7, "no tool duplicated");
    assert.equal(writes(sarvam, "configure_app_tool").length, tools, "tools not rewritten");
    const frozen = sarvam.agents[0]!.versions[0]!.tools;
    assert.deepEqual(
      frozen
        .filter((t) => t.enabled)
        .map((t) => t.name)
        .sort(),
      sarvam.agents[0]!.tools.filter((t) => t.enabled)
        .map((t) => t.name)
        .sort(),
    );
    assert.ok(
      frozen.some((t) => !t.enabled),
      "the committed version keeps its switch-offs",
    );
  });

  test("a tool switched back on after the read-back is never committed", async () => {
    const { sarvam, build } = await setup();
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    // Fourth config read of this build (after the language read-back and two state reads) is the
    // last switch check before the commit: switch a tool on first.
    let reads = 0;
    sarvam.hooks.beforeCall = (tool, args) => {
      const p = (args["params"] ?? {}) as { include?: string[] };
      if (tool === "agents" && args["operation"] === "get" && p.include?.includes("config"))
        if (++reads === 4)
          sarvam.agents[0]!.tools.find((t) => t.name === "book_appointment")!.enabled = true;
    };
    const r = await build();
    assert.ok(reads >= 4);
    assert.equal(r.outcome, "failed", JSON.stringify(r.steps));
    assert.match(r.steps.find((s) => s.key === "commit")!.detail, /book_appointment/);
    assert.equal(sarvam.agents[0]!.versions.length, 0, "not committed");
    assert.equal(
      writes(sarvam, "agents").filter((c) => c.args["operation"] === "commit").length,
      0,
    );
  });

  test("the cloned prompt is replaced when the work order says so (entities decoded before comparing)", async () => {
    const { sarvam, build } = await setup();
    await build();
    const prompt = sarvam.agents[0]!.prompt;
    assert.notEqual(prompt, "MASTER &amp; PROMPT");
    const r = await build();
    assert.equal(r.steps.find((s) => s.key === "prompt")!.status, "skipped");
  });
});

describe("Sarvam MCP client", () => {
  test("tool errors map to statuses the retry logic understands", () => {
    const err = (text: string) => {
      try {
        parseToolResult({ isError: true, content: [{ type: "text", text }] });
      } catch (e) {
        return e as SarvamMcpError;
      }
      throw new Error("no throw");
    };
    const f = err(
      'Error executing tool create_api_tool: {"ok": false, "error": {"code": "forbidden", "detail": "allow-listed url", "retryable": false}}',
    );
    assert.equal(f.status, 403);
    assert.equal(f.code, "forbidden");
    assert.equal(err('x: {"error": {"code": "rate_limited"}}').status, 429);
    assert.deepEqual(parseToolResult({ content: [{ type: "text", text: '{"id":"a"}' }] }), {
      id: "a",
    });
  });

  test("reads the matching answer from an SSE stream", () => {
    const body = 'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":1}}\n\n';
    assert.deepEqual(parseRpcBody("text/event-stream", body, 7), {
      jsonrpc: "2.0",
      id: 7,
      result: { ok: 1 },
    });
  });

  test("initializes once, carries the session id, and a dropped connection is outcome-unknown", async () => {
    const seen: { method: string; session: string | null; auth: string | null }[] = [];
    let drop = false;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      if (drop) throw new TypeError("network");
      const body = JSON.parse(String(init.body)) as { id?: number; method: string };
      const h = new Headers(init.headers);
      seen.push({
        method: body.method,
        session: h.get("mcp-session-id"),
        auth: h.get("authorization"),
      });
      const result =
        body.method === "tools/call" ? { content: [{ type: "text", text: '{"items":[]}' }] } : {};
      return new Response(
        body.id ? JSON.stringify({ jsonrpc: "2.0", id: body.id, result }) : null,
        {
          status: body.id ? 200 : 202,
          headers: { "content-type": "application/json", "mcp-session-id": "s1" },
        },
      );
    }) as unknown as typeof fetch;
    const c = sarvamMcpClient({ accessToken: "tok", fetchImpl });
    assert.deepEqual(await c.call("secrets", { operation: "list" }), { items: [] });
    await c.call("secrets", { operation: "list" });
    assert.deepEqual(
      seen.map((s) => s.method),
      ["initialize", "notifications/initialized", "tools/call", "tools/call"],
    );
    assert.equal(seen[2]!.session, "s1");
    assert.equal(seen[0]!.auth, "Bearer tok");
    drop = true;
    await assert.rejects(
      c.call("secrets", { operation: "list" }),
      (e: SarvamMcpError) => e.outcomeUnknown === true,
    );
  });

  test("401 from Sarvam is a sign-in problem, not a retry", async () => {
    const c = sarvamMcpClient({
      accessToken: "t",
      fetchImpl: (async () => new Response("", { status: 401 })) as unknown as typeof fetch,
    });
    await assert.rejects(
      c.call("agents", { operation: "list" }),
      (e: SarvamMcpError) => e.status === 401,
    );
  });

  test("stored tokens are encrypted and tamper-evident; no key, no storage", () => {
    const prev = process.env["SARVAM_MCP_TOKEN_KEY"];
    process.env["SARVAM_MCP_TOKEN_KEY"] = Buffer.alloc(32, 7).toString("base64");
    try {
      const enc = encryptTokens('{"access_token":"secret-a"}');
      assert.doesNotMatch(enc, /secret-a/);
      assert.equal(decryptTokens(enc), '{"access_token":"secret-a"}');
      assert.throws(() => decryptTokens(enc.slice(0, -4) + "AAAA"));
      delete process.env["SARVAM_MCP_TOKEN_KEY"];
      assert.throws(() => encryptTokens("x"), /SARVAM_MCP_TOKEN_KEY/);
    } finally {
      if (prev === undefined) delete process.env["SARVAM_MCP_TOKEN_KEY"];
      else process.env["SARVAM_MCP_TOKEN_KEY"] = prev;
    }
  });

  test("the public callback only forwards code and state in the fragment", () => {
    const loc = sarvamCallbackLocation(new URLSearchParams("code=c1&state=s1"));
    assert.equal(loc, "/admin/provisioning#sarvam_code=c1&sarvam_state=s1");
    assert.equal(
      sarvamCallbackLocation(new URLSearchParams("error=access_denied")),
      "/admin/provisioning#sarvam=denied",
    );
  });
  test("before the store migration is applied: a plain 'not installed' status, and building asks for it", async () => {
    const missing = { data: null, error: { code: "PGRST205", message: "relation not found" } };
    const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => missing };
    const admin = { from: () => chain } as unknown as Parameters<typeof sarvamConnectionStatus>[0];
    const s = await sarvamConnectionStatus(admin);
    assert.equal(s.connected, false);
    assert.equal(s.lastError, STORE_NOT_INSTALLED);
    await assert.rejects(
      sarvamAccessToken(admin),
      (e: SarvamMcpError) => e.status === 401 && e.code === "not_installed",
    );
  });
});

describe("multilingual provisioning (2026-12-04): every supported language, no admin step", () => {
  const ALL = [...SARVAM_LANGUAGE_NAMES].sort();
  const SWITCH = SARVAM_LANGUAGE_NAMES.filter((l) => !NO_SWITCH_TOOL_TARGET.includes(l)).sort();
  type LangConfig = {
    language_config: {
      initial_language_name: string;
      supported_languages: string[];
      lid_supported_languages: string[];
      enable_language_identification: boolean;
    };
    llm_config: { agent_config: { supported_languages: string[]; enable_lid: boolean } };
    tool_runner_parameters: {
      parameters: { change_output_language: { allowed_languages: string[] } };
    };
    text_to_speech_config: { internal_id: string };
  };
  const languagesOf = (c: LangConfig) => ({
    supported: [...c.language_config.supported_languages].sort(),
    detected: [...c.language_config.lid_supported_languages].sort(),
    detection: c.language_config.enable_language_identification,
    llm: [...c.llm_config.agent_config.supported_languages].sort(),
    lid: c.llm_config.agent_config.enable_lid,
    switchTargets: [
      ...c.tool_runner_parameters.parameters.change_output_language.allowed_languages,
    ].sort(),
  });
  const expected = {
    supported: ALL,
    detected: ALL,
    detection: true,
    llm: ALL,
    lid: true,
    // ClickAI sends SWITCH (no Assamese); Sarvam stores it widened to every language.
    switchTargets: ALL,
  };
  const readConfig = async (s: ReturnType<typeof fakeSarvam>, version?: number) =>
    (
      (await s.mcp.call("agents", {
        operation: "get",
        id: s.agents[0]!.app_id,
        params: { include: ["config"], ...(version ? { app_version: version } : {}) },
      })) as { config: LangConfig }
    ).config;

  test("a new customer with nothing chosen gets every language and automatic switching, saved once", async () => {
    const { db } = await setup({ noVoiceLanguage: true });
    const rows = db.tables["agent_voice_language_settings"]!;
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.deepEqual([...(row["allowed_languages"] as string[])].sort(), ALL);
    assert.equal(row["auto_language_switch"], true);
    assert.equal(row["default_language"], "English", "the customer's main language (en-IN)");
    assert.equal(row["status"], "pending");
    // Provisioning went on to the agent; it did not stop for an admin to set languages.
    assert.notEqual(
      db.tables["provisioning_runs"]![0]!["current_step"],
      "waiting_for_voice_language",
    );
    assert.equal((await listWorkOrders(db.client)).length, 1);
    // A retry neither adds a second row nor changes the first.
    await runProvisioning(
      db.client,
      { organizationId: ORG, trigger: "admin_retry", force: true },
      (a, o, h) => runProvisioningPipeline(a, o, pipeline(db).d, h.onStep),
      () => NOW,
    );
    assert.equal(db.tables["agent_voice_language_settings"]!.length, 1);
  });

  test("the languages survive the clone, the commit and the registration (read back from Sarvam)", async () => {
    const { db, sarvam, build } = await setup({ noVoiceLanguage: true });
    await build();
    assert.deepEqual(languagesOf(await readConfig(sarvam)), expected, "draft after the clone");
    const sent = sarvam.calls
      .filter((c) => c.tool === "configure_agent")
      .map(
        (c) =>
          (c.args["config"] as Partial<LangConfig> | undefined)?.tool_runner_parameters?.parameters
            ?.change_output_language?.allowed_languages,
      )
      .filter(Boolean);
    assert.ok(sent.length > 0);
    for (const l of sent) assert.deepEqual([...l!].sort(), SWITCH, "ClickAI never sends Assamese");
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    const r = await build();
    assert.equal(r.outcome, "registered", JSON.stringify(r.steps));
    assert.deepEqual(languagesOf(await readConfig(sarvam, 1)), expected, "committed v1");
    assert.match(r.steps.find((s) => s.key === "verify")!.detail, /voice and languages correct/);
    const vl = db.tables["agent_voice_language_settings"]![0]!;
    assert.equal(vl["status"], "applied");
    assert.equal(vl["applied_sarvam_app_id"], sarvam.agents[0]!.app_id);
    assert.equal(vl["applied_sarvam_app_version"], 1);
  });

  test("a language write Sarvam ignores is sent again and read back; the build still finishes", async () => {
    const { sarvam, build } = await setup({ noVoiceLanguage: true });
    sarvam.quirks.ignoreConfig = 2; // the clone overlay is applied; the next two writes are not
    sarvam.hooks.beforeCall = (tool, args) => {
      // Simulate a master-language draft: undo the clone's overlay once, before the first write.
      if (tool === "configure_agent" && args["agent_id"] && !undone) {
        undone = true;
        sarvam.agents[0]!.config["language_config"] = {
          initial_language_name: "English",
          supported_languages: ["English", "Hindi"],
          lid_supported_languages: ["English", "Hindi"],
          enable_language_identification: true,
        };
      }
    };
    let undone = false;
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    const lang = writes(sarvam, "configure_agent").filter(
      (c) =>
        c.args["agent_id"] && (c.args["config"] as Record<string, unknown>)?.["language_config"],
    );
    assert.equal(lang.length, 3, "two ignored writes, then one that took");
    assert.deepEqual(languagesOf(await readConfig(sarvam)), expected);
  });

  test("languages Sarvam never keeps fail the build before any commit; a later build reuses the same agent", async () => {
    const { sarvam, build } = await setup({ noVoiceLanguage: true });
    let undone = false;
    sarvam.hooks.beforeCall = (tool, args) => {
      if (tool === "configure_agent" && args["agent_id"] && !undone) {
        undone = true;
        sarvam.quirks.ignoreConfig = 99;
        sarvam.agents[0]!.config["language_config"] = {
          initial_language_name: "English",
          supported_languages: ["English", "Hindi"],
          lid_supported_languages: ["English", "Hindi"],
          enable_language_identification: true,
        };
      }
    };
    const r = await build();
    assert.equal(r.outcome, "failed");
    assert.match(
      r.steps.find((s) => s.key === "voice_language")!.detail,
      /language_config.supported_languages/,
    );
    assert.equal(sarvam.agents[0]!.versions.length, 0, "nothing committed");
    assert.equal(writes(sarvam, "configure_app_tool").length, 0, "stopped before the tools");
    sarvam.quirks.ignoreConfig = 0;
    delete sarvam.hooks.beforeCall;
    const again = await build();
    assert.equal(again.outcome, "waiting_for_console_credentials", JSON.stringify(again.steps));
    assert.equal(sarvam.agents.length, 1, "no second agent");
    assert.equal(sarvam.secrets.length, 1, "no second credential");
    assert.deepEqual(languagesOf(await readConfig(sarvam)), expected);
  });

  test("languages changed on the draft after the read-back are never committed", async () => {
    const { sarvam, build } = await setup({ noVoiceLanguage: true });
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    // A person narrows the draft's languages in the console between the read-back and the commit.
    const realCall = sarvam.mcp.call.bind(sarvam.mcp);
    let reads = 0;
    sarvam.mcp.call = async (tool, args) => {
      const out = await realCall(tool, args);
      const p = (args["params"] ?? {}) as { include?: string[] };
      // After the draft read-back (the credential check reads tools last), narrow the languages.
      if (tool === "agents" && args["operation"] === "get" && p.include?.includes("tools")) {
        if (++reads === 2)
          (
            sarvam.agents[0]!.config["language_config"] as { supported_languages: string[] }
          ).supported_languages = ["English", "Hindi"];
      }
      return out;
    };
    const r = await build();
    assert.equal(r.outcome, "failed", JSON.stringify(r.steps));
    assert.match(r.steps.find((s) => s.key === "commit")!.detail, /voice and languages changed/);
    assert.equal(sarvam.agents[0]!.versions.length, 0, "not committed");
  });

  test("a committed version that lost the languages is never registered", async () => {
    const { db, sarvam, build } = await setup({ noVoiceLanguage: true });
    await build();
    sarvam.selectInConsole(sarvam.agents[0]!.app_id, sarvam.secrets[0]!.id);
    const realCall = sarvam.mcp.call.bind(sarvam.mcp);
    sarvam.mcp.call = async (tool, args) => {
      const out = await realCall(tool, args);
      // Sarvam freezes the version without the draft's language settings.
      if (tool === "agents" && args["operation"] === "commit")
        (
          sarvam.agents[0]!.versions.at(-1)!.config["language_config"] as {
            supported_languages: string[];
          }
        ).supported_languages = ["English"];
      return out;
    };
    const r = await build();
    assert.equal(r.outcome, "failed", JSON.stringify(r.steps));
    assert.match(
      r.steps.find((s) => s.key === "verify")!.detail,
      /does not carry the voice and languages/,
    );
    assert.equal(db.tables["agent_configs"]![0]!["sarvam_app_id"], null, "nothing registered");
  });

  test("a saved choice is never replaced by the defaults", async () => {
    const { db } = await setup();
    const row = db.tables["agent_voice_language_settings"]![0]!;
    assert.deepEqual(row["allowed_languages"], ["English", "Hindi"]);
    assert.equal(db.tables["agent_voice_language_settings"]!.length, 1);
  });

  test("an existing customer with an agent and no saved languages is left alone (remediation is an admin's call)", async () => {
    const db = world(); // registered agent, live-ready
    db.tables["agent_voice_language_settings"] = [];
    await runProvisioningPipeline(db.client, ORG, pipeline(db).d);
    assert.equal(db.tables["agent_voice_language_settings"]!.length, 0);
  });
});

describe("universal human handoff on every new agent (docs/handoff-enquiries.md)", () => {
  const saveEnquiry = (a: {
    tools: { name: string; enabled?: boolean; connector_config: Record<string, unknown> }[];
  }) => a.tools.find((t) => t.name === "save_enquiry")!;
  const ready = (t: { connector_config: Record<string, unknown> }) =>
    (t.connector_config["body"] as { name: string; value?: unknown }[]).find(
      (b) => b.name === "transfer_ready",
    )?.value;

  test("without human transfer: save_enquiry is on, no transfer is configured or named", async () => {
    const { sarvam, build } = await setup();
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    const a = sarvam.agents[0]!;
    assert.equal(ready(saveEnquiry(a)), "false");
    assert.ok(saveEnquiry(a).enabled, "the handoff is on whatever the capabilities");
    assert.ok("handoff_transfer_number" in a.variables);
    // The attempt count only ClickAI sets: the model cannot change it.
    const attempt = a.variables["handoff_transfer_attempt"] as Record<string, unknown>;
    assert.equal(attempt["value"], "", "empty, read as 0");
    assert.equal(attempt["is_agent_updatable"], false);
    assert.equal(
      (a.config["interaction_config"] as { call_transfer_config?: unknown } | undefined)
        ?.call_transfer_config ?? null,
      null,
    );
    assert.match(a.prompt, /## Handoff/);
    assert.doesNotMatch(a.prompt, /call_transfer/);
    assert.equal(r.steps.find((s) => s.key === "call_transfer")?.detail, "human transfer off");
  });

  test("with human transfer: the dynamic transfer is set and read back before the prompt names it", async () => {
    const { sarvam, build, d } = await setup();
    d.loadSnapshot = async () => {
      const s = snapshot({ capture_lead: true, transfer_to_human: true });
      s.agent.transfer_number = "098111 11111";
      return s;
    };
    const r = await build();
    assert.equal(r.outcome, "waiting_for_console_credentials", JSON.stringify(r.steps));
    const a = sarvam.agents[0]!;
    assert.deepEqual(
      (a.config["interaction_config"] as { call_transfer_config: unknown }).call_transfer_config,
      CALL_TRANSFER_CONFIG,
    );
    assert.equal(ready(saveEnquiry(a)), "true");
    assert.match(a.prompt, /call tool:call_transfer/);
    // No team number is written into the agent: it arrives per call from save_enquiry.
    assert.doesNotMatch(JSON.stringify(a), /98111|11111/);
    // A rebuild after transfer is switched off removes it again.
    d.loadSnapshot = async () => snapshot({ capture_lead: true });
    const off = await build();
    assert.equal(off.outcome, "waiting_for_console_credentials", JSON.stringify(off.steps));
    assert.equal(
      (a.config["interaction_config"] as { call_transfer_config: unknown }).call_transfer_config,
      null,
    );
    assert.equal(ready(saveEnquiry(a)), "false");
  });
});
