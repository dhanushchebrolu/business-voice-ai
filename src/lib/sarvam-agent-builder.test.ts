import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runProvisioningPipeline } from "./provisioning-pipeline.server.ts";
import { runProvisioning } from "./provisioning-runs.server.ts";
import { listWorkOrders, type WorkOrderDeps } from "./operator-bridge.server.ts";
import { buildCustomerAgent } from "./sarvam-agent-builder.server.ts";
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
  type SarvamMcp,
} from "./sarvam-mcp.server.ts";
import { CLICKAI_TOOL_NAMES } from "./sarvam-agent-tools-spec.ts";
import { ORG, snapshot, world, deps, operatorAuth } from "./provisioning-test-world.test-helper.ts";

/**
 * The server-side agent builder against an in-memory Sarvam (agents, tools, secrets,
 * commits) and the real pipeline + operator-bridge rules on the test world. No Sarvam call.
 */

type World = ReturnType<typeof world>;
const NOW = new Date("2026-12-03T10:00:00Z");
const USER = "00000000-0000-0000-0000-0000000000bb";
const MASTER = "Master-agent";

interface FakeTool {
  id: string;
  name: string;
  tool_type: string;
  enabled: boolean;
  connector_config: Record<string, unknown>;
}
interface FakeAgent {
  app_id: string;
  app_name: string;
  clonedFrom: { id: string; version: number } | null;
  config: Record<string, unknown>;
  prompt: string;
  tools: FakeTool[];
  versions: { app_version: number; tools: FakeTool[] }[];
}

/** Just enough of Sarvam's MCP tools for the builder; `calls` records every write. */
function fakeSarvam() {
  const agents: FakeAgent[] = [];
  const secrets: { id: string; name: string; value: string }[] = [];
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  let n = 0;
  const hooks: { beforeCall?: (tool: string, args: Record<string, unknown>) => void } = {};
  const agent = (id: unknown) => {
    const a = agents.find((x) => x.app_id === id);
    if (!a) throw new SarvamMcpError("agent not found", 404, false, "not_found");
    return a;
  };
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const mcp: SarvamMcp = {
    async call(tool, args) {
      calls.push({ tool, args: copy(args) });
      hooks.beforeCall?.(tool, args);
      const p = (args["params"] ?? {}) as Record<string, unknown>;
      if (tool === "secrets") return { items: secrets.map(({ id, name }) => ({ id, name })) };
      if (tool === "configure_secret") {
        const s = secrets.find((x) => x.name === args["name"]);
        if (s) s.value = String(args["value"]);
        else
          secrets.push({
            id: `sec-${++n}`,
            name: String(args["name"]),
            value: String(args["value"]),
          });
        const out = secrets.find((x) => x.name === args["name"])!;
        return { id: out.id, name: out.name, created: !s };
      }
      if (tool === "configure_agent") {
        if (!args["agent_id"]) {
          const a: FakeAgent = {
            app_id: `Cust-${++n}`,
            app_name: String(args["name"]),
            clonedFrom: { id: String(args["clone_from"]), version: Number(args["clone_version"]) },
            config: copy((args["config"] as Record<string, unknown>) ?? {}),
            prompt: "MASTER &amp; PROMPT",
            tools: [],
            versions: [],
          };
          agents.push(a);
          return { app_id: a.app_id, changed: [] };
        }
        const a = agent(args["agent_id"]);
        if (args["config"])
          a.config = { ...a.config, ...copy(args["config"] as Record<string, unknown>) };
        const edits = args["prompt_edits"] as { old_text: string; new_text: string }[] | undefined;
        if (edits) {
          if (edits[0]!.old_text !== a.prompt) throw new SarvamMcpError("no match", 400);
          a.prompt = edits[0]!.new_text;
        }
        if (typeof args["prompt_append"] === "string") a.prompt = args["prompt_append"];
        return { app_id: a.app_id };
      }
      if (tool === "configure_app_tool") {
        const a = agent(args["agent_id"]);
        const cfg = copy(args["connector_config"] as Record<string, unknown>);
        if ("auth" in cfg)
          throw new SarvamMcpError(
            "a secret may only be attached to an allow-listed url",
            403,
            false,
            "forbidden",
          );
        if (args["tool_id"]) {
          const t = a.tools.find((x) => x.id === args["tool_id"])!;
          t.connector_config = { ...t.connector_config, ...cfg };
          return { id: t.id };
        }
        const t: FakeTool = {
          id: `tool-${++n}`,
          name: String(args["name"]),
          tool_type: String(args["tool_type"]),
          enabled: false,
          connector_config: cfg,
        };
        a.tools.push(t);
        return { id: t.id };
      }
      if (tool === "agents") {
        const op = args["operation"];
        if (op === "list")
          return {
            items: agents.map((a) => ({ app_id: a.app_id, app_name: a.app_name, app_version: 1 })),
          };
        const a = agent(args["id"]);
        if (op === "set_tools") {
          for (const t of a.tools) {
            if ((p["enable"] as string[]).includes(t.name)) t.enabled = true;
            if ((p["disable"] as string[]).includes(t.name)) t.enabled = false;
          }
          return { ok: true };
        }
        if (op === "commit") {
          const v = a.versions.length + 1;
          a.versions.push({ app_version: v, tools: copy(a.tools) });
          return { app_version: v };
        }
        if (op === "get") {
          const inc = (p["include"] as string[]) ?? [];
          const v = p["app_version"]
            ? a.versions.find((x) => x.app_version === p["app_version"])
            : null;
          if (p["app_version"] && !v)
            throw new SarvamMcpError("no version", 404, false, "not_found");
          return {
            id: a.app_id,
            ...(inc.includes("tools")
              ? {
                  tools: [
                    ...copy(v ? v.tools : a.tools),
                    { id: "core:end_interaction", name: "end_interaction", tool_kind: "core" },
                  ],
                }
              : {}),
            ...(inc.includes("prompt_text")
              ? {
                  prompt_text: {
                    initial_state_name: "start",
                    states: { start: { instructions: a.prompt, prompt_sha: "x" } },
                  },
                }
              : {}),
            ...(inc.includes("versions")
              ? {
                  versions: a.versions.map((x) => ({
                    app_version: x.app_version,
                    status: "committed",
                  })),
                }
              : {}),
          };
        }
      }
      throw new Error(`fake Sarvam: unhandled ${tool}`);
    },
  };
  /** What a person does in the Sarvam console: select a secret on each named tool of the draft. */
  const selectInConsole = (appId: string, secretId: string, only?: string[]) => {
    for (const t of agent(appId).tools)
      if (!only || only.includes(t.name))
        t.connector_config["auth"] = { type: "bearer", token: { secret_id: secretId } };
  };
  return { mcp, agents, secrets, calls, selectInConsole, hooks };
}

function waitingWorld() {
  const db = world({ appId: null });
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

async function setup() {
  const db = waitingWorld();
  await runProvisioning(
    db.client,
    { organizationId: ORG, trigger: "customer_activate" },
    (a, o, h) => runProvisioningPipeline(a, o, pipeline(db).d, h.onStep),
    () => NOW,
  );
  const d = bridgeDeps(db);
  const runId = (await listWorkOrders(db.client))[0]!.workOrderId;
  const sarvam = fakeSarvam();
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
      });
    const r = await build();
    assert.equal(r.outcome, "failed");
    assert.match(r.nextAction!, /Keep one Sarvam agent/);
    assert.equal(writes(sarvam, "configure_app_tool").length, 0);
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
