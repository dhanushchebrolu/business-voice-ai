import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  BridgeError,
  authenticateBridge,
  getWorkOrder,
  issueBridgeToken,
  reportToolsCreated,
  submitAgentResult,
  type BridgeAuth,
  type WorkOrderDeps,
  WORK_ORDER_STATES_BY_ROLE,
} from "./operator-bridge.server.ts";
import { isProtectedCustomer } from "./protected-customers.ts";
import { CLICKAI_TOOL_NAMES, HANDOFF_VARIABLE_DEFINITIONS } from "./sarvam-agent-tools-spec.ts";
import { SarvamMcpError, type SarvamMcp } from "./sarvam-mcp.server.ts";
import { sanitizeDiagnostic } from "./voice-provisioning-job.ts";
import { voiceLanguageMismatches } from "./sarvam-voice-catalog.ts";

/**
 * Builds a customer's inbound Sarvam agent from its work order, server-side, with no AI
 * operator in the loop: the same recipe the operator bridge hands an MCP client
 * (getWorkOrder), executed deterministically over ClickAI's own Sarvam MCP connection.
 *
 * Every run starts from what Sarvam holds now, so it is safe to press again at any point:
 *   credential  ClickAI credential issued and stored as the customer's Sarvam secret (once)
 *   agent       found by its deterministic name, else cloned from the COMMITTED master
 *   voice       the voice/language overlay re-applied (fixes drift)
 *   prompt      replaced only when the work order says so and the draft differs
 *   tools       six tools created or corrected (url, lifecycle, agent_ref), then enabled/disabled
 *   readback    the draft read back and checked
 *   report      reportToolsCreated (bridge checks: master version, ownership, one agent)
 *   credentials every tool must carry the customer's secret. Sarvam refuses to attach a
 *               secret through its MCP (server-side URL allow-list, tested 2026-12-03), so
 *               the first run stops here and the admin selects it in the Sarvam console
 *   commit      commit, read the committed version back, check every tool again
 *   register    submitAgentResult (fingerprint must equal the work order now) -> the pipeline
 *               continues by itself: deployment, number, verification, activation
 *
 * Secret values: the customer's credential is generated and handed to Sarvam inside this
 * function; it is never returned, logged or stored in plaintext by ClickAI.
 * Inbound only. shortcut: two admins pressing at the same moment could both clone; the
 * name re-check after a create turns that into a "two agents with this name" stop for a
 * person instead of silent duplicates; add a run lease if this is ever automated on a timer.
 */

type Admin = SupabaseClient<Database>;
type Json = Record<string, unknown>;

export type BuildStepStatus = "done" | "skipped" | "needs_action" | "failed";
export interface BuildStep {
  key: string;
  status: BuildStepStatus;
  detail: string;
}
export interface BuildResult {
  outcome: "registered" | "waiting_for_console_credentials" | "needs_sarvam_sign_in" | "failed";
  agentId: string | null;
  version: number | null;
  steps: BuildStep[];
  /** What a person has to do next, in plain words; null when nothing. */
  nextAction: string | null;
  /** The console step Sarvam keeps manual: which agent, which credential, each tool's state. */
  consoleStep?: ConsoleStep | null;
}

export interface ConsoleStep {
  agentId: string;
  credentialName: string;
  tools: { name: string; credential: "ok" | "missing" | "other_secret" }[];
}

interface StoredTool {
  id: string;
  name: string;
  enabled?: boolean;
  tool_kind?: string;
  connector_config?: {
    url?: string;
    method?: string;
    lifecycle?: string;
    timeout_seconds?: number;
    body?: { name?: string; type?: string; value?: unknown }[];
    auth?: { type?: string; token?: { secret_id?: string } } | null;
  };
}

/** Extra set_tools rounds (each read back) for switches Sarvam answered without applying. */
export const SET_TOOLS_RETRIES = 3;

const decodeEntities = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const staticBody = (t: StoredTool | undefined, name: string) =>
  t?.connector_config?.body?.find((b) => b?.name === name && b?.type === "static")?.value;

/** Key order and null-valued keys (Sarvam fills defaults with null) do not count as a difference. */
export function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.entries(v as Json)
      .filter(([, x]) => x !== null)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, x]) => [k, sortKeys(x)]),
  );
}

/** The fields whose drift would break a call; the rest is left as Sarvam stores it. */
function toolDiffers(stored: StoredTool, spec: { connectorConfig: Json }, ref: string) {
  const want = spec.connectorConfig as {
    url?: string;
    method?: string;
    lifecycle?: string;
    timeout_seconds?: number;
    body?: { name?: string; type?: string; value?: unknown }[];
  };
  const c = stored.connector_config ?? {};
  // save_enquiry's transfer switch follows the customer's setting (docs/handoff-enquiries.md).
  const ready = want.body?.find((b) => b.name === "transfer_ready" && b.type === "static")?.value;
  return (
    (ready !== undefined && staticBody(stored, "transfer_ready") !== ready) ||
    c.url !== want.url ||
    (want.method ?? "POST") !== (c.method ?? "POST") ||
    (want.lifecycle ?? "run") !== (c.lifecycle ?? "run") ||
    (want.timeout_seconds !== undefined && c.timeout_seconds !== want.timeout_seconds) ||
    staticBody(stored, "agent_ref") !== ref
  );
}

type BridgeAuthOk = Extract<BridgeAuth, { ok: true }>;

/** A single-use bridge identity for this run, checked exactly like an operator's token. */
async function internalBridgeAuth(
  admin: Admin,
  actor: string,
  runId: string,
): Promise<BridgeAuthOk> {
  const issued = await issueBridgeToken(admin, { createdBy: actor, runId, role: "inbound" });
  const auth = await authenticateBridge(admin, `Bearer ${issued.token}`);
  if (!auth.ok) throw new BridgeError("conflict", `internal bridge token refused (${auth.reason})`);
  return auth;
}

export async function buildCustomerAgent(
  admin: Admin,
  input: {
    runId: string;
    actor: string;
    mcp: SarvamMcp;
    deps: WorkOrderDeps;
    /** Tests only: the bridge identity to report with. Default: a fresh internal token. */
    bridgeAuth?: () => Promise<BridgeAuthOk>;
    /** The scheduled pass's clock, so its retry spacing reads the same clock. Default: database time. */
    now?: Date;
  },
): Promise<BuildResult> {
  const { runId, actor, mcp, deps } = input;
  const steps: BuildStep[] = [];
  const step = (key: string, status: BuildStepStatus, detail: string) => {
    steps.push({ key, status, detail: sanitizeDiagnostic(detail, 400) });
  };
  let agentId: string | null = null;
  let version: number | null = null;
  let consoleStep: ConsoleStep | null = null;
  const finish = async (
    outcome: BuildResult["outcome"],
    nextAction: string | null,
  ): Promise<BuildResult> => {
    const result = { outcome, agentId, version, steps, nextAction, consoleStep };
    const { data: run } = await admin
      .from("provisioning_runs")
      .select("organization_id")
      .eq("id", runId)
      .maybeSingle();
    if (run) {
      const { error } = await admin.from("provisioning_run_events").insert({
        run_id: runId,
        organization_id: run.organization_id,
        step: "creating_agent",
        event: "agent_builder_run",
        detail: {
          via: "agent_builder",
          actor,
          outcome,
          agentId,
          version,
          steps,
          consoleStep,
          nextAction,
        } as never,
        ...(input.now ? { created_at: input.now.toISOString() } : {}),
      });
      if (error) console.error("agent_builder:event_write_failed", error.message);
    }
    return result;
  };

  try {
    // Credential first: the pipeline waits on it before the agent step.
    let order = await getWorkOrder(admin, runId, deps);
    const secrets =
      (
        (await mcp.call("secrets", { operation: "list" })) as {
          items?: { id: string; name: string }[];
        }
      ).items ?? [];
    let secret = secrets.find((s) => s.name === order.credentialSecretName) ?? null;
    if (secret && order.credentialIssued)
      step("credential", "skipped", `Sarvam secret ${secret.name} already exists`);
    else {
      const { data: agentRow, error } = await admin
        .from("agent_configs")
        .select("id, sarvam_app_id")
        .eq("organization_id", order.customerId)
        .maybeSingle();
      if (error) throw error;
      if (!agentRow) throw new BridgeError("not_ready", "The customer has no agent record yet.");
      if (agentRow.sarvam_app_id) {
        step(
          "credential",
          "failed",
          "an agent is already registered; ClickAI will not rotate its credential here",
        );
        return finish(
          "failed",
          "Check the customer's integration credential on the Provisioning page.",
        );
      }
      const { issueIntegrationCredential } =
        await import("./sarvam-integration-credential.server.ts");
      const issued = await issueIntegrationCredential(admin, {
        organizationId: order.customerId,
        agentConfigId: agentRow.id,
        role: "inbound",
        createdBy: actor,
      });
      // The only place the raw token goes: straight to Sarvam's secret store.
      const stored = (await mcp.call("configure_secret", {
        name: order.credentialSecretName,
        value: issued.token,
      })) as { id?: string; name?: string };
      if (!stored?.id) throw new SarvamMcpError("Sarvam did not return the secret id", 502);
      secret = { id: stored.id, name: order.credentialSecretName };
      step(
        "credential",
        "done",
        `credential ${issued.prefix}… issued and stored as Sarvam secret ${secret.name}`,
      );
      await deps
        .resume(order.customerId, actor)
        .catch((e) => console.error("agent_builder:resume_failed", (e as Error).message));
      order = await getWorkOrder(admin, runId, deps);
    }

    // Agent: one per customer, by its deterministic name.
    const findByName = async () => {
      const list = (await mcp.call("agents", { operation: "list", fetch_all: true })) as {
        items?: { app_id: string; app_name: string }[];
      };
      return (list.items ?? []).filter((a) => a.app_name === order.agentName);
    };
    let matches = order.reportedAgentId ? [{ app_id: order.reportedAgentId }] : await findByName();
    if (matches.length > 1) {
      step("agent", "failed", `${matches.length} Sarvam agents are named ${order.agentName}`);
      return finish(
        "failed",
        `Keep one Sarvam agent named ${order.agentName} and archive the others, then build again.`,
      );
    }
    const master = order.master.agentId;
    if (!master) {
      step("agent", "failed", "no master agent is configured in ClickAI");
      return finish("failed", "Set the master agent in the Worker configuration.");
    }
    if (matches.length === 1) {
      agentId = matches[0]!.app_id;
      step("agent", "skipped", `reusing ${agentId}`);
    } else {
      try {
        const created = (await mcp.call("configure_agent", {
          name: order.clone.configureAgent.name,
          clone_from: master,
          clone_version: order.master.version,
          ...(order.clone.configureAgent.config
            ? { config: order.clone.configureAgent.config }
            : {}),
        })) as { app_id?: string; id?: string; agent_id?: string };
        agentId = created.app_id ?? created.agent_id ?? created.id ?? null;
      } catch (e) {
        if (!(e as SarvamMcpError).outcomeUnknown) throw e;
      }
      // Answer lost, or confirm there is exactly one: look again before anything else.
      matches = await findByName();
      if (matches.length !== 1) {
        step(
          "agent",
          "failed",
          matches.length
            ? `${matches.length} agents now carry this name`
            : "the clone outcome is unknown and no agent was found",
        );
        return finish(
          "failed",
          matches.length
            ? `Keep one Sarvam agent named ${order.agentName}, then build again.`
            : "Build again.",
        );
      }
      agentId = matches[0]!.app_id;
      step("agent", "done", `cloned ${master} v${order.master.version} as ${agentId}`);
    }
    if (agentId === master || agentId === deps.outboundMasterAgentAppId) {
      step("agent", "failed", "resolved to a master template");
      return finish("failed", "The customer's agent must be its own copy, never the master.");
    }

    // Voice and languages: a merge, so re-applying is harmless, creates nothing and repairs
    // drift. Read back after each write; a write Sarvam answered without applying is retried.
    const readConfig = async (appVersion?: number) =>
      (
        (await mcp.call("agents", {
          operation: "get",
          id: agentId,
          params: { include: ["config"], ...(appVersion ? { app_version: appVersion } : {}) },
        })) as { config?: unknown }
      ).config;
    const overlay = order.clone.configureAgent.config;
    if (!overlay) {
      step("voice_language", "failed", "the work order carries no voice and languages");
      return finish("failed", "Save the customer's voice and languages, then build again.");
    }
    let languageOff: string[] = [];
    for (let i = 0; i <= SET_TOOLS_RETRIES; i++) {
      await mcp.call("configure_agent", { agent_id: agentId, config: overlay });
      languageOff = voiceLanguageMismatches(await readConfig(), overlay);
      if (!languageOff.length) break;
    }
    if (languageOff.length) {
      step("voice_language", "failed", `Sarvam did not apply: ${languageOff.join(", ")}`);
      return finish(
        "failed",
        "Sarvam did not keep the voice and language settings. Build again; if it repeats, set them in the Sarvam console.",
      );
    }
    step(
      "voice_language",
      "done",
      `voice and languages applied and read back (${overlay.language_config.supported_languages.length} languages)`,
    );

    // Variables the tools save into: a clone has the master's; any the agent lacks (a drifted or
    // hand-made agent) are copied from the master's committed version, read only. Sarvam refuses
    // a tool that binds a missing variable (found in the live run 2026-12-03).
    type Vars = { variables?: Record<string, Record<string, unknown>> };
    const masterVars =
      (
        (await mcp.call("agents", {
          operation: "get",
          id: master,
          params: { app_version: order.master.version, include: ["variables"] },
        })) as Vars
      ).variables ?? {};
    const ownVars =
      (
        (await mcp.call("agents", {
          operation: "get",
          id: agentId,
          params: { include: ["variables"] },
        })) as Vars
      ).variables ?? {};
    // The handoff's transfer number and attempt are ClickAI's own variables: added even when the
    // master lacks them.
    const wanted: Record<string, Record<string, unknown>> = {
      ...Object.fromEntries(HANDOFF_VARIABLE_DEFINITIONS.map((d) => [d.name, { ...d }])),
      ...masterVars,
    };
    const lacking = Object.keys(wanted).filter((k) => !(k in ownVars));
    if (lacking.length) {
      const entries = Object.fromEntries(
        lacking.map((k) => [
          k,
          Object.fromEntries(Object.entries(wanted[k]!).filter(([, v]) => v !== null)),
        ]),
      );
      await mcp.call("configure_agent", {
        agent_id: agentId,
        config: { llm_config: { agent_config: { agent_variables: entries } } },
      });
      step("variables", "done", `added ${lacking.length} variable(s): ${lacking.join(", ")}`);
    } else step("variables", "skipped", "all of the master's variables present");

    // Tools before the prompt: Sarvam refuses a prompt naming a tool the agent lacks
    // (tool_not_found, found in the live run 2026-12-03).
    const readTools = async (appVersion?: number) =>
      (
        (
          (await mcp.call("agents", {
            operation: "get",
            id: agentId,
            params: { include: ["tools"], ...(appVersion ? { app_version: appVersion } : {}) },
          })) as { tools?: StoredTool[] }
        ).tools ?? []
      ).filter((t) => t.tool_kind !== "core");
    let tools = await readTools();
    const changed: string[] = [];
    for (const spec of order.tools) {
      const existing = tools.find((t) => t.name === spec.name);
      if (existing && !toolDiffers(existing, spec, order.agentRef)) continue;
      await mcp.call("configure_app_tool", {
        agent_id: agentId,
        tool_type: spec.toolType,
        name: spec.name,
        description: spec.description,
        connector_config: spec.connectorConfig,
        ...(existing ? { tool_id: existing.id } : {}),
      });
      changed.push(`${existing ? "updated" : "created"} ${spec.name}`);
    }
    const enable = order.tools.filter((t) => t.enabled).map((t) => t.name);
    const disable = order.tools.filter((t) => !t.enabled).map((t) => t.name);
    const stateTools = async (appVersion?: number) => {
      const c = (await readConfig(appVersion)) as
        | {
            llm_config?: {
              agent_config?: {
                initial_state_name?: string;
                states?: Record<string, { tool_names?: string[] }>;
              };
            };
          }
        | undefined;
      const ac = c?.llm_config?.agent_config;
      return ac?.states?.[ac.initial_state_name ?? "start"]?.tool_names ?? [];
    };
    await mcp.call("agents", { operation: "set_tools", id: agentId, params: { enable, disable } });
    // Sarvam has answered set_tools without applying it, both halves seen live 2026-12-03: a tool
    // to switch on still missing from the state, and (with enable in the same call) every tool to
    // switch off still listed. Read the state back after each try and send what did not take,
    // on and off as separate calls. By name only: nothing is created, so retrying is harmless.
    let listed = await stateTools();
    let missing = enable.filter((n) => !listed.includes(n));
    let lingering = disable.filter((n) => listed.includes(n));
    for (let i = 0; i < SET_TOOLS_RETRIES && (missing.length || lingering.length); i++) {
      if (missing.length)
        await mcp.call("agents", {
          operation: "set_tools",
          id: agentId,
          params: { enable: missing },
        });
      if (lingering.length)
        await mcp.call("agents", {
          operation: "set_tools",
          id: agentId,
          params: { disable: lingering },
        });
      listed = await stateTools();
      missing = enable.filter((n) => !listed.includes(n));
      lingering = disable.filter((n) => listed.includes(n));
    }
    if (missing.length || lingering.length)
      return finish(
        "failed",
        `Sarvam did not apply the tool switches${missing.length ? `; still off: ${missing.join(", ")}` : ""}${lingering.length ? `; still on: ${lingering.join(", ")}` : ""}. Set them in the Sarvam console, then build again.`,
      );
    step(
      "tools",
      changed.length ? "done" : "skipped",
      changed.length ? changed.join(", ") : `all ${order.tools.length} present and correct`,
    );

    // Human transfer (docs/handoff-enquiries.md). Sarvam refuses a prompt naming a tool the agent
    // lacks, so switching it ON goes before the prompt and switching it OFF after the prompt no
    // longer names it. A merge, read back like the voice; null switches it off.
    const readTransfer = async (appVersion?: number) =>
      (
        (await mcp.call("agents", {
          operation: "get",
          id: agentId,
          params: {
            include: ["call_handling"],
            ...(appVersion ? { app_version: appVersion } : {}),
          },
        })) as { call_handling?: { call_transfer_config?: unknown } }
      ).call_handling?.call_transfer_config ?? null;
    const transferMatches = (got: unknown) =>
      order.callTransfer === null
        ? got === null
        : JSON.stringify(sortKeys(got)) === JSON.stringify(sortKeys(order.callTransfer));
    const applyTransfer = async () => {
      let ok = transferMatches(await readTransfer());
      for (let i = 0; i < SET_TOOLS_RETRIES && !ok; i++) {
        await mcp.call("configure_agent", {
          agent_id: agentId,
          config: { interaction_config: { call_transfer_config: order.callTransfer } },
        });
        ok = transferMatches(await readTransfer());
      }
      if (ok)
        step(
          "call_transfer",
          "done",
          order.callTransfer
            ? "human transfer on (team number set per call)"
            : "human transfer off",
        );
      else step("call_transfer", "failed", "Sarvam did not keep the call transfer setting");
      return ok;
    };
    const transferFailed = () =>
      finish(
        "failed",
        "Sarvam did not keep the human transfer setting. Build again; if it repeats, check the agent's call transfer in the Sarvam console.",
      );
    if (order.callTransfer && !(await applyTransfer())) return transferFailed();

    // Prompt.
    if (order.clone.prompt.action === "replace_prompt") {
      const got = (await mcp.call("agents", {
        operation: "get",
        id: agentId,
        params: { include: ["prompt_text"] },
      })) as {
        prompt_text?: {
          initial_state_name?: string;
          states?: Record<string, { instructions?: string; prompt_sha?: string }>;
        };
      };
      const st = got.prompt_text?.states?.[got.prompt_text?.initial_state_name ?? "start"];
      const current = st?.instructions ?? "";
      if (decodeEntities(current) === order.clone.prompt.text)
        step("prompt", "skipped", "already the customer's prompt");
      else {
        await mcp.call("configure_agent", {
          agent_id: agentId,
          ...(current
            ? {
                prompt_edits: [{ old_text: current, new_text: order.clone.prompt.text }],
                expected_prompt_sha: st?.prompt_sha,
              }
            : { prompt_append: order.clone.prompt.text }),
        });
        step("prompt", "done", "prompt replaced with the customer's");
      }
    } else step("prompt", "skipped", "the master's committed prompt is this customer's");
    if (!order.callTransfer && !(await applyTransfer())) return transferFailed();

    // Read back the draft.
    // On or off is the state's tool list: Sarvam's per-tool "enabled" stays true after
    // set_tools turns a tool off (seen live 2026-12-03).
    tools = await readTools();
    listed = await stateTools();
    const wrong = order.tools.filter((spec) => {
      const t = tools.find((x) => x.name === spec.name);
      return (
        !t || toolDiffers(t, spec, order.agentRef) || listed.includes(spec.name) !== spec.enabled
      );
    });
    if (wrong.length) {
      step(
        "readback",
        "failed",
        `draft does not match the work order: ${wrong.map((t) => t.name).join(", ")}`,
      );
      return finish("failed", "Build again; if it repeats, check the tools in the Sarvam console.");
    }
    step("readback", "done", "draft matches the work order");

    // Report (bridge rules decide; idempotent). One internal token, revoked at the end.
    const auth = await (input.bridgeAuth ?? (() => internalBridgeAuth(admin, actor, runId)))();
    try {
      const reported = await reportToolsCreated(
        admin,
        {
          workOrderId: runId,
          appId: agentId,
          clonedFrom: { agentId: master, version: order.master.version },
          tools: [...CLICKAI_TOOL_NAMES],
        },
        auth,
        deps,
      );
      step(
        "report",
        reported.status === "recorded" ? "done" : "skipped",
        `tools reported for ${agentId}`,
      );

      // Credentials on every tool (selected in the console; Sarvam's MCP cannot attach them).
      consoleStep = {
        agentId: agentId!,
        credentialName: secret!.name,
        tools: order.tools.map((spec) => {
          const id = tools.find((x) => x.name === spec.name)?.connector_config?.auth?.token
            ?.secret_id;
          return {
            name: spec.name,
            credential: id === secret!.id ? "ok" : id ? "other_secret" : "missing",
          } as const;
        }),
      };
      const noAuth = consoleStep.tools.filter((t) => t.credential !== "ok");
      if (noAuth.length) {
        step(
          "credentials",
          "needs_action",
          `no ${secret!.name} credential on: ${noAuth.map((t) => t.name).join(", ")}`,
        );
        return await finish(
          "waiting_for_console_credentials",
          `In the Sarvam console open agent ${agentId}; on each of these tools select the credential "${secret!.name}" and save: ${noAuth.map((t) => t.name).join(", ")}. Do not commit. Then press "Credentials selected: verify now" (or wait: the scheduler re-checks every few minutes).`,
        );
      }
      step("credentials", "done", `all ${order.tools.length} tools use ${secret!.name}`);

      // The draft may have changed since the read-back (the console step is a person's): never
      // commit unless each tool is still on or off as the work order says.
      const switchedWrong = (on: string[]) =>
        order.tools.filter((spec) => on.includes(spec.name) !== spec.enabled).map((t) => t.name);
      const draftWrong = switchedWrong(await stateTools());
      if (draftWrong.length) {
        step(
          "commit",
          "failed",
          `not committed: switched on or off against the work order: ${draftWrong.join(", ")}`,
        );
        return await finish("failed", "Build again; it switches the tools as the work order says.");
      }
      const draftLanguageOff = voiceLanguageMismatches(await readConfig(), overlay);
      if (draftLanguageOff.length) {
        step(
          "commit",
          "failed",
          `not committed: voice and languages changed on the draft: ${draftLanguageOff.join(", ")}`,
        );
        return await finish("failed", "Build again; it reapplies the voice and languages.");
      }

      // Commit, then check the frozen version. The version comes from Sarvam's list, never the
      // commit's answer: live 2026-12-03 that answer carried the NEW DRAFT's number (v2 while
      // v1 was committed), and registering it deployed an editable draft.
      const latestCommitted = async () => {
        const v = (await mcp.call("agents", {
          operation: "get",
          id: agentId,
          params: { include: ["versions"] },
        })) as { versions?: { app_version: number; status: string }[] };
        return Math.max(
          0,
          ...(v.versions ?? [])
            .filter((x) => x.status === "committed")
            .map((x) => Number(x.app_version)),
        );
      };
      const before = await latestCommitted();
      await mcp.call("agents", { operation: "commit", id: agentId });
      const after = await latestCommitted();
      version = after > before ? after : null;
      if (!version) {
        step(
          "commit",
          "failed",
          `Sarvam lists no new committed version after the commit (latest committed: ${before || "none"})`,
        );
        return await finish("failed", "Build again.");
      }
      step("commit", "done", `committed version ${version}`);
      const frozen = await readTools(version);
      const frozenOn = await stateTools(version);
      const evidence = order.tools.map((spec) => {
        const t = frozen.find((x) => x.name === spec.name);
        const ok =
          t &&
          !toolDiffers(t, spec, order.agentRef) &&
          frozenOn.includes(spec.name) === spec.enabled &&
          t.connector_config?.auth?.token?.secret_id === secret!.id;
        return {
          name: spec.name,
          authType: ok ? String(t!.connector_config!.auth!.type ?? "none") : "none",
          agentRef: String(staticBody(t, "agent_ref") ?? ""),
        };
      });
      const frozenLanguageOff = voiceLanguageMismatches(await readConfig(version), overlay);
      if (frozenLanguageOff.length) {
        step(
          "verify",
          "failed",
          `committed version ${version} does not carry the voice and languages: ${frozenLanguageOff.join(", ")}`,
        );
        return await finish("failed", "Build again; nothing was registered.");
      }
      if (!transferMatches(await readTransfer(version))) {
        step(
          "verify",
          "failed",
          `committed version ${version} does not carry the human transfer setting`,
        );
        return await finish("failed", "Build again; nothing was registered.");
      }
      const bad = evidence.filter((e) => e.authType === "none").map((e) => e.name);
      if (bad.length) {
        step(
          "verify",
          "failed",
          `committed version ${version} is missing the credential or settings on: ${bad.join(", ")}`,
        );
        return await finish(
          "failed",
          "Fix those tools on the draft in the Sarvam console, then build again.",
        );
      }
      step(
        "verify",
        "done",
        `committed version ${version} read back: ${order.tools.length} tools, credential, agent_ref, human transfer, voice and languages correct`,
      );

      const submitted = await submitAgentResult(
        admin,
        {
          workOrderId: runId,
          appId: agentId,
          version,
          fingerprint: order.fingerprint,
          toolAuth: evidence,
        },
        auth,
        deps,
      );
      step(
        "register",
        "done",
        `agent registered (${submitted.status}); provisioning continues with deployment and verification`,
      );
      return await finish("registered", null);
    } finally {
      await admin
        .from("operator_bridge_tokens")
        .update({ revoked_at: new Date().toISOString() })
        .eq("id", auth.tokenId)
        .is("revoked_at", null);
    }
  } catch (e) {
    const err = e as SarvamMcpError & BridgeError;
    if (e instanceof SarvamMcpError && err.status === 401) {
      step("sarvam", "needs_action", err.message);
      return finish(
        "needs_sarvam_sign_in",
        "Connect Sarvam on the Provisioning page, then build again.",
      );
    }
    step(
      "error",
      "failed",
      e instanceof BridgeError || e instanceof SarvamMcpError ? err.message : "unexpected error",
    );
    if (!(e instanceof BridgeError) && !(e instanceof SarvamMcpError))
      console.error("agent_builder:failed", (e as Error).message);
    return finish("failed", "Build again. Everything done so far is kept and reused.");
  }
}

/** How long the scheduled pass leaves a job alone after a build, by that build's outcome. */
export const AUTO_BUILD_RETRY_MS: Record<BuildResult["outcome"], number> = {
  // Polls until a person has selected the credentials in the Sarvam console, then finishes.
  waiting_for_console_credentials: 5 * 60_000,
  failed: 15 * 60_000,
  needs_sarvam_sign_in: 15 * 60_000,
  registered: 0,
};

/**
 * The scheduled pass (inside the per-minute provisioning sweep): every authorized job waiting
 * on its inbound agent (credential, agent, or tool credentials) is built with
 * buildCustomerAgent, no admin click needed. The Admin "Build agent" button stays for recovery.
 * Bounded: `maxBuilds` per tick, and each job is left alone for AUTO_BUILD_RETRY_MS after a
 * build. Without a Sarvam connection nothing is attempted.
 */
export async function autoBuildAgents(
  admin: Admin,
  options: {
    now?: Date;
    maxBuilds?: number;
    connect?: () => Promise<{ mcp: SarvamMcp; actor: string } | null>;
    deps?: () => Promise<WorkOrderDeps>;
    build?: typeof buildCustomerAgent;
  } = {},
): Promise<{ candidates: number; built: { runId: string; outcome: string }[]; skipped?: string }> {
  const now = options.now ?? new Date();
  const { data: rows, error } = await admin
    .from("provisioning_runs")
    .select("id, organization_id, diagnostics")
    .eq("status", "waiting")
    .in("current_step", WORK_ORDER_STATES_BY_ROLE.inbound)
    .order("updated_at", { ascending: true })
    .limit(50);
  if (error) throw error;
  const candidates = (rows ?? []).filter(
    (r) =>
      (r.diagnostics as { authorized?: unknown } | null)?.authorized === true &&
      !isProtectedCustomer(r.organization_id),
  );
  const due: string[] = [];
  for (const r of candidates) {
    const { data: last, error: lastError } = await admin
      .from("provisioning_run_events")
      .select("created_at, detail")
      .eq("run_id", r.id)
      .eq("event", "agent_builder_run")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastError) throw lastError;
    const outcome = (last?.detail as { outcome?: BuildResult["outcome"] } | null)?.outcome;
    const wait = outcome ? (AUTO_BUILD_RETRY_MS[outcome] ?? 0) : 0;
    if (!last || now.getTime() - new Date(last.created_at).getTime() >= wait) due.push(r.id);
  }
  if (!due.length) return { candidates: candidates.length, built: [] };
  const connect =
    options.connect ??
    (async () => (await import("./sarvam-mcp.server.ts")).connectedSarvam(admin));
  const sarvam = await connect();
  if (!sarvam) return { candidates: candidates.length, built: [], skipped: "sarvam_not_connected" };
  const deps = await (
    options.deps ??
    (async () => (await import("./operator-bridge.server.ts")).defaultWorkOrderDeps())
  )();
  const build = options.build ?? buildCustomerAgent;
  const built: { runId: string; outcome: string }[] = [];
  for (const runId of due.slice(0, options.maxBuilds ?? 1)) {
    const r = await build(admin, { runId, actor: sarvam.actor, mcp: sarvam.mcp, deps, now });
    built.push({ runId, outcome: r.outcome });
    if (r.outcome === "needs_sarvam_sign_in") break;
  }
  return { candidates: candidates.length, built };
}

/** The latest builder result per job, as recorded (what the admin panel shows without a press). */
export async function latestAgentBuilds(
  admin: Admin,
  runIds: string[],
): Promise<Record<string, BuildResult & { at: string }>> {
  if (!runIds.length) return {};
  const { data, error } = await admin
    .from("provisioning_run_events")
    .select("run_id, created_at, detail")
    .in("run_id", runIds.slice(0, 100))
    .eq("event", "agent_builder_run")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw error;
  const out: Record<string, BuildResult & { at: string }> = {};
  for (const e of data ?? []) {
    if (out[e.run_id]) continue;
    const d = (e.detail ?? {}) as Partial<BuildResult>;
    out[e.run_id] = {
      outcome: d.outcome ?? "failed",
      agentId: d.agentId ?? null,
      version: d.version ?? null,
      steps: d.steps ?? [],
      nextAction: d.nextAction ?? null,
      consoleStep: d.consoleStep ?? null,
      at: e.created_at,
    };
  }
  return out;
}
