import { SarvamMcpError, type SarvamMcp } from "./sarvam-mcp.server.ts";

/** In-memory Sarvam Voice Agents MCP (agents, tools, secrets, commits) for tests. No network. */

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
export function fakeSarvam() {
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
