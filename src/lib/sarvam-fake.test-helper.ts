import { OUTBOUND_AGENT_TOOLS } from "./agent-roles.ts";
import { CONTEXT_VARIABLES } from "./sarvam-agent-tools-spec.ts";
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
  versions: { app_version: number; tools: FakeTool[]; config: Record<string, unknown> }[];
  variables: Record<string, Record<string, unknown>>;
}

/** Just enough of Sarvam's MCP tools for the builder; `calls` records every write. */
export function fakeSarvam() {
  const agents: FakeAgent[] = [];
  const secrets: { id: string; name: string; value: string }[] = [];
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  let n = 0;
  const hooks: { beforeCall?: (tool: string, args: Record<string, unknown>) => void } = {};
  /**
   * Sarvam behaviour seen live, off unless a test turns it on:
   * - toolsCreatedOn: a new tool is listed on the state at once (as on the 2026-12-03 clone);
   * - ignoreDisableWithEnable: a set_tools carrying enable AND disable applies only the enable;
   * - ignoreDisable: the next N set_tools calls answer but leave every disable unapplied;
   * - commitNotListed: a commit answers but no new committed version is listed;
   * - ignoreConfig: the next N configure_agent config writes answer but change nothing.
   */
  const quirks = {
    toolsCreatedOn: false,
    ignoreDisableWithEnable: false,
    ignoreDisable: 0,
    commitNotListed: false,
    ignoreConfig: 0,
  };
  /** Like Sarvam's update: objects merge key by key, a list replaces the old list whole. */
  const merge = (into: Record<string, unknown>, patch: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...into };
    for (const [k, v] of Object.entries(patch)) {
      const cur = out[k];
      out[k] =
        v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object"
          ? merge(cur as Record<string, unknown>, v as Record<string, unknown>)
          : v;
    }
    return out;
  };
  /** Sarvam widens the switch tool's list to every language the agent speaks (read back 2026-12-04). */
  const widenSwitch = (cfg: Record<string, unknown>) => {
    const c = cfg as {
      language_config?: { supported_languages?: string[] };
      tool_runner_parameters?: {
        parameters?: { change_output_language?: { allowed_languages?: string[] } };
      };
    };
    const sw = c.tool_runner_parameters?.parameters?.change_output_language;
    if (sw?.allowed_languages && c.language_config?.supported_languages)
      for (const l of c.language_config.supported_languages)
        if (!sw.allowed_languages.includes(l)) sw.allowed_languages.push(l);
    return cfg;
  };
  /** The master's committed language settings (master v2, read 2026-12-03): English + Hindi. */
  const masterConfig = {
    language_config: {
      initial_language_name: "English",
      supported_languages: ["English", "Hindi"],
      lid_supported_languages: ["English", "Hindi"],
      enable_language_identification: true,
    },
    llm_config: { agent_config: { supported_languages: ["English", "Hindi"], enable_lid: true } },
    tool_runner_parameters: {
      parameters: { change_output_language: { allowed_languages: ["English", "Hindi"] } },
    },
    text_to_speech_config: { config_version: "2.0", internal_id: "master-voice" },
  };
  const agent = (id: unknown) => {
    const a = agents.find((x) => x.app_id === id);
    if (!a) throw new SarvamMcpError("agent not found", 404, false, "not_found");
    return a;
  };
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  /** The master's committed variables (Master-agent): what every clone starts with. */
  const masterVariables = Object.fromEntries(
    [...CONTEXT_VARIABLES, "call_summary"].map((n) => [n, { name: n, value: "", description: n }]),
  ) as Record<string, Record<string, unknown>>;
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
            config: widenSwitch(
              merge(copy(masterConfig), copy((args["config"] as Record<string, unknown>) ?? {})),
            ),
            prompt: "MASTER &amp; PROMPT",
            tools: [],
            versions: [],
            variables: copy(masterVariables),
          };
          agents.push(a);
          return { app_id: a.app_id, changed: [] };
        }
        const a = agent(args["agent_id"]);
        // Like Sarvam's validator: a write that leaves the prompt naming a tool the agent no
        // longer has is refused whole.
        const dropsTransfer =
          (
            args["config"] as
              { interaction_config?: { call_transfer_config?: unknown } } | undefined
          )?.interaction_config?.call_transfer_config === null;
        if (dropsTransfer && a.prompt.includes("tool:call_transfer"))
          throw new SarvamMcpError("the prompt calls call_transfer, which the config removes", 400);
        if (args["config"] && !(quirks.ignoreConfig > 0 && quirks.ignoreConfig-- > 0))
          a.config = widenSwitch(merge(a.config, copy(args["config"] as Record<string, unknown>)));
        const vars = ((
          args["config"] as { llm_config?: { agent_config?: { agent_variables?: unknown } } }
        )?.llm_config?.agent_config?.agent_variables ?? {}) as Record<
          string,
          Record<string, unknown> | null
        >;
        for (const [k, v] of Object.entries(vars))
          if (v === null) delete a.variables[k];
          else a.variables[k] = copy(v);
        const edits = args["prompt_edits"] as { old_text: string; new_text: string }[] | undefined;
        const next = edits ? edits[0]!.new_text : (args["prompt_append"] as string | undefined);
        // Like Sarvam (seen live 2026-12-03): a prompt naming a tool the agent lacks is refused,
        // and so is one naming a tool its state does not list (a tool switched off).
        const missing: string[] = next
          ? OUTBOUND_AGENT_TOOLS.filter(
              (t) => next.includes(t) && !a.tools.some((x: { name: string }) => x.name === t),
            )
          : [];
        // call_transfer exists only while the agent has a call transfer configured.
        const transferOn = Boolean(
          (a.config["interaction_config"] as { call_transfer_config?: unknown } | undefined)
            ?.call_transfer_config,
        );
        if (next?.includes("tool:call_transfer") && !transferOn) missing.push("call_transfer");
        if (missing.length)
          throw new SarvamMcpError(`tool_not_found — Tool '${missing[0]}' not found`, 400);
        const off = next
          ? a.tools.filter(
              (t: { name: string; enabled: boolean }) => !t.enabled && next.includes(t.name),
            )
          : [];
        if (off.length)
          throw new SarvamMcpError(
            `state 'start' calls ${off[0]!.name}, but the state does not list that tool`,
            400,
          );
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
        // Like Sarvam (seen live 2026-12-03): binding a variable the agent lacks is refused.
        const unbound = ((cfg["save_to_variables"] ?? []) as { variable_name: string }[])
          .map((v) => v.variable_name)
          .filter((v) => !(v in a.variables));
        if (unbound.length)
          throw new SarvamMcpError(
            `The tool binds agent variables this agent does not have: ${unbound.join(", ")}`,
            400,
          );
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
          enabled: quirks.toolsCreatedOn,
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
        // The master is read only (its committed variables).
        if (op === "get" && args["id"] === "Master-agent")
          return { id: "Master-agent", variables: copy(masterVariables) };
        const a = agent(args["id"]);
        if (op === "set_tools") {
          const enable = (p["enable"] as string[]) ?? [];
          const disable = (p["disable"] as string[]) ?? [];
          const skipDisable =
            (quirks.ignoreDisableWithEnable && enable.length > 0) ||
            (disable.length > 0 && quirks.ignoreDisable > 0 && quirks.ignoreDisable-- > 0);
          for (const t of a.tools) {
            if (enable.includes(t.name)) t.enabled = true;
            if (!skipDisable && disable.includes(t.name)) t.enabled = false;
          }
          // Answers as if all applied, like Sarvam.
          return { enabled: enable, disabled: disable, changed: ["tools"] };
        }
        if (op === "commit") {
          if (!quirks.commitNotListed)
            a.versions.push({
              app_version: a.versions.length + 1,
              tools: copy(a.tools),
              config: copy(a.config),
            });
          // Like Sarvam (seen live 2026-12-03): the answer names the NEW DRAFT, not the commit.
          return { app_version: a.versions.length + 1, changed: ["committed"] };
        }
        if (op === "get") {
          const inc = (p["include"] as string[]) ?? [];
          // Like Sarvam: the draft is numbered one past the last commit and reads as the draft.
          const draftNo = a.versions.length + 1;
          const v =
            p["app_version"] && p["app_version"] !== draftNo
              ? a.versions.find((x) => x.app_version === p["app_version"])
              : null;
          if (p["app_version"] && p["app_version"] !== draftNo && !v)
            throw new SarvamMcpError("no version", 404, false, "not_found");
          return {
            id: a.app_id,
            ...(inc.includes("variables") ? { variables: copy(a.variables) } : {}),
            ...(inc.includes("call_handling")
              ? {
                  call_handling: {
                    // Like Sarvam: unset optional fields read back as null.
                    call_transfer_config: (() => {
                      const c = (
                        (v ? v.config : a.config)["interaction_config"] as
                          { call_transfer_config?: Record<string, unknown> | null } | undefined
                      )?.call_transfer_config;
                      return c ? { ...copy(c), sip_headers: null, post_dial_digits: null } : null;
                    })(),
                  },
                }
              : {}),
            ...(inc.includes("tools")
              ? {
                  // Like Sarvam: the per-tool flag stays true; on/off is the state's list.
                  tools: [
                    ...copy(v ? v.tools : a.tools).map((t: object) => ({ ...t, enabled: true })),
                    { id: "core:end_interaction", name: "end_interaction", tool_kind: "core" },
                  ],
                }
              : {}),
            ...(inc.includes("config")
              ? {
                  config: merge(copy(v ? v.config : a.config), {
                    llm_config: {
                      agent_config: {
                        initial_state_name: "start",
                        states: {
                          start: {
                            // A committed version keeps the switches it was committed with.
                            tool_names: (v ? v.tools : a.tools)
                              .filter((t: { enabled: boolean }) => t.enabled)
                              .map((t: { name: string }) => t.name),
                          },
                        },
                      },
                    },
                  }),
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
                  versions: [
                    ...a.versions.map((x) => ({ app_version: x.app_version, status: "committed" })),
                    { app_version: draftNo, status: "draft" },
                  ],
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
  return { mcp, agents, secrets, calls, selectInConsole, hooks, quirks };
}
