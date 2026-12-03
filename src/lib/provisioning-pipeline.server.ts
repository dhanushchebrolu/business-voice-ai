import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { AgentRole } from "./agent-roles.ts";
import type { AgentSnapshot } from "./agent-instructions.ts";
import type { ProvisionOrganizationResult } from "./provisioning-orchestrator.server.ts";
import type { ProvisioningState } from "./provisioning-state.ts";
import { normalizeCustomerPhone } from "./phone-number.ts";
import {
  buildOutboundAgentConfig,
  buildUniversalAgentConfig,
  type UniversalAgentConfig,
} from "./universal-agent-config.ts";
import { CLOSED_LIFECYCLES, type FailureCode, type JobStepKey } from "./voice-provisioning-job.ts";
import {
  answerBlocker,
  resumeGuarded,
  ResumeRevoked,
  revokeIfNotAllowed,
} from "./sarvam-resume-guard.server.ts";
import { holdOf } from "./number-line-state.ts";
import { DEFAULT_MASTER_AGENT_APP_ID } from "./sarvam-agent-tools-spec.ts";
import {
  defaultVoiceLanguageSettings,
  validateVoiceLanguageSettings,
} from "./sarvam-voice-catalog.ts";
import type { EnsureAgentContext, EnsureAgentOutcome } from "./sarvam-agent-provisioner.server.ts";
import { acquireDeploymentLock, type DeploymentLock } from "./sarvam-deployment-lock.server.ts";

/**
 * Provisioning pipeline: one dedicated Sarvam agent per customer, copied
 * from ONE universal master agent, on the customer's pre-assigned Sarvam
 * number. Ten steps, each idempotent and safe to re-run:
 *
 *   1  validate onboarding        business, agent and the data each enabled capability needs
 *   2  validate assigned number   a non-released number owned by this customer, on its own
 *                                 connection row, confirmed by an admin to exist in Sarvam
 *   3  generate agent config      universal-agent-config.ts, stored on the run with a fingerprint
 *   4  integration credential     an active per-agent credential must exist (issued by an admin, shown once)
 *   5  manual Sarvam step         an admin copies the master agent, applies the config, commits it
 *   6  register agent id/version  agent_configs.sarvam_app_id/version (never the master template),
 *                                 with voice & languages recorded as applied to that agent+version
 *   7  create or adopt deployment createInboundDeploymentForNumbers (adopts, never duplicates);
 *                                 a definite Sarvam refusal stops at manual_action_required
 *   8  verify deployment          deployment id, agent, version, webhook; a new deployment is paused
 *   9  verify number mapping      Sarvam routes this number and ClickAI's row points at it;
 *                                 the verified ids are saved while the number stays inactive
 *  10  activate                   resume, read back and re-verify, and only then mark the ClickAI
 *                                 number ACTIVE; any failure leaves it inactive
 *  11  outbound credential        an active credential with role "outbound" (separate from the
 *                                 inbound one; ClickAI refuses every write tool for it)
 *  12  outbound agent registered  agent_configs.sarvam_outbound_app_id/version: the customer's own
 *                                 outbound agent, never a master template or the inbound agent
 *
 * The inbound number goes live at step 10 whatever happens to the outbound
 * agent; steps 11-12 only decide whether the run is complete. Registering the
 * outbound agent never switches outbound calling on: that still needs the
 * separate confirmation after a supervised call (setOutboundReady).
 *
 * Steps 7-10 are for a number that has never gone live. Once a number is ACTIVE
 * (switched off for inbound included), no attempt creates, pauses, resumes, edits,
 * re-links or activates anything. An unattended attempt, or a switched-off number,
 * gets no Sarvam call; a person's attempt on a line that is on reads the deployment
 * once. Any doubt about a live number stops for a person and is not retried.
 *
 * The admission gate (sarvam-inbound-admission.server.ts) serves business
 * data only to ACTIVE numbers whose saved verified ids match the mapping.
 *
 * Steps 4-6 and 11-12 need a person (Sarvam has no unattended agent-authoring
 * API and the raw credential is shown once to an admin), so the pipeline stops
 * there with a "waiting" state and resumes on the next run. Every step reads
 * what is already done first, so a retry after a partial success never
 * creates a second deployment, credential or agent registration. It never throws for
 * provider or data problems: those come back as a state plus a note; only
 * unexpected database errors throw (provisioning-runs.server.ts records them).
 */

type Admin = SupabaseClient<Database>;

export interface DeploymentView {
  deploymentId: string;
  appId: string;
  appVersion: number | null;
  status: string | null;
  phoneNumbers: string[];
  webhookUrlConfigured: boolean;
  /**
   * Which accepted token the deployment's webhook URL carries, when the read
   * classified it: "current", "previous" (rotation grace period), "unknown"
   * (one ClickAI would reject) or "none". Absent when not classified.
   */
  webhookTokenStatus?: string;
}

/** The webhook would reach ClickAI and be accepted (presence alone is not enough once classified). */
export function webhookAccepted(
  d: Pick<DeploymentView, "webhookUrlConfigured" | "webhookTokenStatus">,
): boolean {
  if (!d.webhookUrlConfigured) return false;
  return (
    d.webhookTokenStatus === undefined ||
    d.webhookTokenStatus === "current" ||
    d.webhookTokenStatus === "previous"
  );
}

export interface PipelineDeps {
  loadSnapshot: (admin: Admin, businessId: string) => Promise<AgentSnapshot>;
  createDeployment: (
    admin: Admin,
    params: { phoneNumberIds: string[]; name: string },
  ) => Promise<{ deploymentId: string; outcome?: string }>;
  getDeployment: (deploymentId: string) => Promise<DeploymentView>;
  /** Documented PUT .../deployments/{id}/status (pause | resume). */
  setDeploymentStatus: (deploymentId: string, action: "pause" | "resume") => Promise<unknown>;
  /** Brings the agent's deployments to its registered version, keeping each one's paused/active state. */
  syncDeployments: (admin: Admin, agentConfigId: string, held?: DeploymentLock) => Promise<unknown>;
  /** The universal master agent's Sarvam app id; a customer may never be mapped to it. */
  masterAgentAppId: string | null;
  /** The outbound master template's Sarvam app id; never a customer's outbound agent. */
  outboundMasterAgentAppId?: string | null;
  now: () => Date;
  /** The agent an operator reported (tools created, credentials pending), before any version is registered. */
  reportedAgent?: (
    admin: Admin,
    organizationId: string,
    runId?: string,
    role?: AgentRole,
  ) => Promise<{ appId: string } | null>;
  /** Tool-authentication checkpoint lookup (defaults to the job event trail). */
  toolAuthStatus?: (
    admin: Admin,
    input: { organizationId: string; appId: string; version: number; role?: AgentRole },
  ) => Promise<{ required: boolean; confirmed: boolean }>;
  /**
   * Creates/configures/verifies/registers the customer's own Sarvam agent when
   * the provider supports it. Absent or "unsupported": the pipeline waits for
   * an admin to register the agent by hand (Sarvam has no documented create API).
   */
  ensureAgent?: (admin: Admin, ctx: EnsureAgentContext) => Promise<EnsureAgentOutcome>;
}

export interface VerificationCheck {
  id: string;
  label: string;
  ok: boolean;
  /** Plain-language reason, meaningful when ok is false. */
  detail: string;
}

/** Expected vs actual for steps 8-9, stored on the run for the admin screen. */
export interface VerificationReport {
  deploymentId: string;
  expected: { appId: string; appVersion: number; number: string };
  actual: {
    appId: string;
    appVersion: number | null;
    status: string | null;
    phoneNumbers: string[];
    webhookUrlConfigured: boolean;
    clickaiDeploymentId: string | null;
    /** The Sarvam status the deployment had when this run found it. */
    statusBeforeRun?: string | null;
  };
  checks: VerificationCheck[];
}

export interface PipelineResult extends ProvisionOrganizationResult {
  step: number;
  /** An explicit failure classification from the step itself (overrides state-based defaults). */
  failure?: { code: FailureCode; retryable: boolean };
  generatedConfig: UniversalAgentConfig | null;
  deploymentVerifiedAt: string | null;
  verification: VerificationReport | null;
}

const canonical = (n: string) => normalizeCustomerPhone(n, null) ?? n;

/**
 * What is still missing from this customer's own business setup (customer-safe text); empty
 * when it can be submitted. The same requirements as step 1 below. Voice and languages are set
 * by the ClickAI team and are not part of it.
 */
export async function businessSetupProblems(
  admin: Admin,
  organizationId: string,
  loadSnapshot?: PipelineDeps["loadSnapshot"],
): Promise<string[]> {
  const { data: agent, error } = await admin
    .from("agent_configs")
    .select("business_id")
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (error) throw error;
  if (!agent?.business_id) return ["Complete your business profile and receptionist setup."];
  const load = loadSnapshot ?? (await import("./agent-service.server.ts")).loadSnapshot;
  const snapshot = await load(admin, agent.business_id);
  if (!snapshot.business.business_type?.trim()) return ["Choose your business category."];
  return buildUniversalAgentConfig(snapshot).blockers;
}

/**
 * The identity checks every verification makes against Sarvam's own view of a
 * deployment: the deployment id itself, its status, agent, version, result
 * webhook, the routed number, and ClickAI's record pointing at it.
 */
export function deploymentVerificationChecks(
  d: DeploymentView,
  exp: {
    deploymentId: string;
    appId: string;
    appVersion: number;
    e164: string;
    organizationId: string;
    /** true: must be active; false (before activation): paused or active. */
    wantActive: boolean;
  },
  mapped: { provider_deployment_id: string | null; organization_id: string | null },
): VerificationCheck[] {
  const check = (id: string, label: string, ok: boolean, detail: string): VerificationCheck => ({
    id,
    label,
    ok,
    detail,
  });
  return [
    check(
      "deployment_id",
      "Sarvam returned the expected deployment",
      d.deploymentId === exp.deploymentId,
      `Sarvam returned deployment ${d.deploymentId}, not ${exp.deploymentId}`,
    ),
    check(
      "status",
      exp.wantActive ? "Deployment is active" : "Deployment is paused or active",
      exp.wantActive ? d.status === "active" : d.status === "active" || d.status === "paused",
      `status is ${d.status ?? "unknown"}`,
    ),
    check(
      "agent",
      "Runs this customer's agent",
      d.appId === exp.appId,
      `it runs agent ${d.appId}, not ${exp.appId}`,
    ),
    check(
      "version",
      "Runs the registered version",
      d.appVersion === exp.appVersion,
      `it runs version ${d.appVersion ?? "unknown"}, not ${exp.appVersion}`,
    ),
    check(
      "webhook",
      "Call-result webhook configured with a token ClickAI accepts",
      webhookAccepted(d),
      d.webhookUrlConfigured
        ? "its result webhook carries a verification token ClickAI does not accept (update the webhook token)"
        : "its result webhook is not configured",
    ),
    check(
      "routes_number",
      "Sarvam routes the assigned number",
      d.phoneNumbers.map(canonical).includes(canonical(exp.e164)),
      `deployment ${exp.deploymentId} does not route ${exp.e164}`,
    ),
    check(
      "clickai_mapping",
      "ClickAI's number record points at this deployment",
      mapped.provider_deployment_id === exp.deploymentId &&
        mapped.organization_id === exp.organizationId,
      `ClickAI's record for ${exp.e164} does not point at deployment ${exp.deploymentId}`,
    ),
  ];
}

/** Identity failures (not status or webhook) mean a saved verification is wrong. */
export const isIdentityFailure = (checks: VerificationCheck[]) =>
  checks.some((c) => !c.ok && c.id !== "status" && c.id !== "webhook");

export async function defaultPipelineDeps(): Promise<PipelineDeps> {
  const [
    { loadSnapshot },
    { createInboundDeploymentForNumbers, syncAgentDeployments },
    telephony,
    sarvam,
  ] = await Promise.all([
    import("./agent-service.server.ts"),
    import("./sarvam-inbound-deployment.server.ts"),
    import("./telephony.server.ts"),
    import("./telephony/sarvam-provider.server.ts"),
  ]);
  const sarvamAdapter = () => {
    const adapter = telephony.getTelephonyAdapter("sarvam");
    if (!adapter || !(adapter instanceof sarvam.SarvamTelephonyAdapter))
      throw new Error("Sarvam is not connected.");
    return adapter;
  };
  return {
    loadSnapshot,
    createDeployment: createInboundDeploymentForNumbers,
    getDeployment: async (id) => sarvamAdapter().getDeployment(id),
    setDeploymentStatus: async (id, action) => sarvamAdapter().setDeploymentStatus(id, action),
    syncDeployments: syncAgentDeployments,
    masterAgentAppId:
      process.env["SARVAM_MASTER_AGENT_APP_ID"]?.trim() || DEFAULT_MASTER_AGENT_APP_ID,
    outboundMasterAgentAppId: process.env["SARVAM_OUTBOUND_MASTER_AGENT_APP_ID"]?.trim() || null,
    now: () => new Date(),
    ensureAgent: async (a, ctx) => {
      const { ensureCustomerAgent, defaultAgentProvisioner } =
        await import("./sarvam-agent-provisioner.server.ts");
      return ensureCustomerAgent(a, ctx, defaultAgentProvisioner());
    },
  };
}

export async function runProvisioningPipeline(
  admin: Admin,
  organizationId: string,
  depsIn?: PipelineDeps,
  /** Reports the step the run is on (persisted by provisioning-runs.server.ts for real progress). */
  onStep?: (key: JobStepKey) => Promise<void> | void,
  /** unattended: the sweep's run, with nobody watching. afterOwnWrite: see OrchestrateHooks. */
  options: { unattended?: boolean; afterOwnWrite?: () => Promise<void> } = {},
): Promise<PipelineResult> {
  const holding: { lock?: DeploymentLock } = {};
  let result: PipelineResult;
  try {
    result = await pipelineSteps(admin, organizationId, holding, depsIn, onStep, options);
  } catch (err) {
    await holding.lock?.release().catch(() => undefined);
    throw err;
  }
  try {
    await holding.lock?.release();
  } catch (err) {
    if (!(err instanceof ResumeRevoked)) throw err;
    // A pause or closure arrived as the lock was let go: it overrides what the job reported.
    const revoked: PipelineResult = {
      ...result,
      state: "manual_action_required",
      note: `Step ${result.step}: ${err.message}`,
    };
    delete revoked.failure;
    return revoked;
  }
  return result;
}

async function pipelineSteps(
  admin: Admin,
  organizationId: string,
  /** Set once the number's deployment is about to be read or changed. */
  holding: { lock?: DeploymentLock },
  depsIn: PipelineDeps | undefined,
  onStep: ((key: JobStepKey) => Promise<void> | void) | undefined,
  options: { unattended?: boolean; afterOwnWrite?: () => Promise<void> },
): Promise<PipelineResult> {
  const step = async (key: JobStepKey) => {
    await onStep?.(key);
  };
  const deps = depsIn ?? (await defaultPipelineDeps());
  let generatedConfig: UniversalAgentConfig | null = null;
  let phoneNumberId: string | null = null;
  let deploymentId: string | null = null;
  let deploymentCreatedNow = false;
  let verification: VerificationReport | null = null;
  /** The number has been activated at some point (it may be switched off since). */
  let wentLive = false;

  const done = (
    step: number,
    state: ProvisioningState,
    note: string,
    verifiedAt: string | null = null,
    failure?: { code: FailureCode; retryable: boolean },
  ): PipelineResult => {
    // Doubt about a number that has gone live is for a person: never retried by itself.
    if (wentLive && state === "verification_failed") {
      state = "manual_action_required";
      if (failure) failure = { ...failure, retryable: false };
    }
    return {
      organizationId,
      phoneNumberId,
      numberClaimedNow: false,
      deploymentCreatedNow,
      deploymentId,
      note: `Step ${step}: ${note}`,
      state,
      step,
      generatedConfig,
      deploymentVerifiedAt: verifiedAt,
      verification,
      ...(failure ? { failure } : {}),
    };
  };

  await step("validating");
  // 1. Onboarding.
  const { data: org, error: orgError } = await admin
    .from("organizations")
    .select("id, lifecycle_status")
    .eq("id", organizationId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) return done(1, "failed", "organization not found.");
  if (CLOSED_LIFECYCLES.includes(org.lifecycle_status))
    return done(1, "failed", `organization is ${org.lifecycle_status}; nothing provisioned.`);
  const { data: agent, error: agentError } = await admin
    .from("agent_configs")
    .select(
      "id, organization_id, business_id, sarvam_app_id, sarvam_app_version, sarvam_outbound_app_id, sarvam_outbound_app_version, sarvam_outbound_ready_app_id, sarvam_outbound_ready_version, primary_language",
    )
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (agentError) throw agentError;
  if (!agent?.business_id)
    return done(
      1,
      "waiting_for_onboarding",
      "the customer has not finished onboarding (no business profile or agent yet).",
    );

  const snapshot = await deps.loadSnapshot(admin, agent.business_id);
  if (!snapshot.business.business_type?.trim())
    return done(
      1,
      "waiting_for_onboarding",
      "the business category is missing; choose it in your business profile.",
    );

  const readVoiceLanguage = () =>
    admin
      .from("agent_voice_language_settings")
      .select(
        "organization_id, default_language, allowed_languages, auto_language_switch, sarvam_voice_internal_id, status, applied_sarvam_app_id, applied_sarvam_app_version",
      )
      .eq("agent_config_id", agent.id)
      .maybeSingle();
  let { data: voiceLanguage, error: vlError } = await readVoiceLanguage();
  if (vlError) throw vlError;
  // A new customer (no Sarvam agent registered yet) with no voice and languages chosen gets the
  // platform defaults (every supported language, automatic switching on), so no admin step is
  // needed. Never overwrites a saved choice (a row saved meanwhile wins: unique per agent), and
  // never writes for a customer who already has an agent: that is remediation, an admin's call.
  if (!voiceLanguage && !agent.sarvam_app_id) {
    const d = validateVoiceLanguageSettings(
      defaultVoiceLanguageSettings(agent.primary_language ?? null),
    );
    const { error: insertError } = await admin.from("agent_voice_language_settings").insert({
      organization_id: organizationId,
      agent_config_id: agent.id,
      default_language: d.defaultLanguage,
      allowed_languages: d.allowedLanguages,
      auto_language_switch: d.autoLanguageSwitch,
      sarvam_voice_internal_id: d.voice.internalId,
      sarvam_voice_name: d.voice.name,
      status: "pending",
    });
    if (insertError && (insertError as { code?: string }).code !== "23505") throw insertError;
    if (!insertError) await options.afterOwnWrite?.();
    ({ data: voiceLanguage, error: vlError } = await readVoiceLanguage());
    if (vlError) throw vlError;
  }
  if (voiceLanguage && voiceLanguage.organization_id !== organizationId)
    return done(
      3,
      "failed",
      "voice/language settings belong to another customer; fix them by hand.",
    );

  // 3 (computed early so step 1 can report missing capability data).
  generatedConfig = buildUniversalAgentConfig(snapshot, voiceLanguage ?? null);
  if (generatedConfig.blockers.length)
    return done(1, "waiting_for_onboarding", generatedConfig.blockers.join(" "));
  // Business setup complete: setup is underway (forward only, from paid; ready/active stay the
  // admin handover's call). An incomplete customer is left as paid.
  if (org.lifecycle_status === "setup_paid") {
    const { error } = await admin
      .from("organizations")
      .update({ lifecycle_status: "provisioning" })
      .eq("id", organizationId)
      .eq("lifecycle_status", "setup_paid");
    if (error) throw error;
  }
  if (generatedConfig.voiceLanguageProblem)
    return done(
      3,
      "waiting_for_voice_language",
      `${generatedConfig.voiceLanguageProblem} Set them in Voice & language.`,
    );

  // 2. Assigned number.
  const { data: numbers, error: numbersError } = await admin
    .from("phone_numbers")
    .select(
      "id, e164, status, provider, organization_id, connection_id, agent_config_id, provider_deployment_id, inbound_enabled, sarvam_number_confirmed_at, verified_deployment_id, verified_sarvam_app_id, verified_sarvam_app_version, metadata",
    )
    .eq("organization_id", organizationId)
    .neq("status", "released")
    .order("created_at", { ascending: true });
  if (numbersError) throw numbersError;
  const sarvamNumbers = (numbers ?? []).filter((n) => n.provider === "sarvam");
  const number = sarvamNumbers[0] ?? null;
  // One customer = one Sarvam number. Sarvam's tool requests do not say which
  // number was dialled, so the admission gate cannot tell two numbers apart.
  if (sarvamNumbers.length > 1) {
    phoneNumberId = number!.id;
    return done(
      2,
      "manual_action_required",
      `this customer has ${sarvamNumbers.length} Sarvam numbers (${sarvamNumbers.map((n) => n.e164).join(", ")}); ClickAI supports one per customer. Release or reassign the extra ones by hand.`,
    );
  }
  if (!number)
    return done(
      2,
      "waiting_for_number",
      "no Sarvam number is assigned to this customer yet. Assign one from the admin numbers page.",
    );
  phoneNumberId = number.id;
  wentLive = number.status === "active";
  if (number.status === "suspended")
    return done(2, "failed", `number ${number.e164} is suspended; resolve that first.`, null, {
      code: "NUMBER_UNUSABLE",
      retryable: false,
    });
  // An admin paused this line: the job creates, resumes and activates nothing until they act.
  if (!wentLive && holdOf(number.metadata))
    return done(
      2,
      "manual_action_required",
      `number ${number.e164} is on an admin pause; nothing was changed. Resume it or remove the hold, then retry.`,
    );

  const { data: connection, error: connError } = await admin
    .from("telephony_connections")
    .select("id, organization_id, provider_connection_id")
    .eq("organization_id", organizationId)
    .eq("provider", "sarvam")
    .maybeSingle();
  if (connError) throw connError;
  if (!connection?.provider_connection_id)
    return done(
      2,
      "waiting_for_connection",
      "register the Sarvam connection for this customer first.",
    );

  // Link the number to this customer's own connection row and agent (ClickAI-internal write).
  const link: { connection_id?: string; agent_config_id?: string } = {};
  if (number.connection_id !== connection.id) link.connection_id = connection.id;
  if (number.agent_config_id !== agent.id) link.agent_config_id = agent.id;
  if (Object.keys(link).length) {
    if (number.provider_deployment_id || wentLive)
      return done(
        2,
        "failed",
        `number ${number.e164} ${number.provider_deployment_id ? `already has deployment ${number.provider_deployment_id}` : "is live"} but is linked to a different connection or agent; fix it by hand.`,
        null,
        { code: "NUMBER_UNUSABLE", retryable: false },
      );
    const { error } = await admin
      .from("phone_numbers")
      .update(link)
      .eq("id", number.id)
      .eq("organization_id", organizationId);
    if (error) throw error;
  }

  // The number must already exist in Sarvam on this customer's connection.
  // Sarvam documents no API to list or import numbers, so an admin confirms
  // it by hand; nothing here rents, buys or claims a number.
  if (!number.provider_deployment_id && !number.sarvam_number_confirmed_at)
    return done(
      2,
      "waiting_for_number_confirmation",
      `confirm that ${number.e164} already exists in Sarvam on this customer's connection (Sarvam console, Phone numbers), then record it here. ClickAI never rents or claims numbers.`,
    );

  // 4. Integration credential.
  await step("preparing");
  const { data: credential, error: credError } = await admin
    .from("sarvam_agent_integrations")
    .select("id, expires_at")
    .eq("agent_config_id", agent.id)
    .eq("role", "inbound")
    .eq("status", "active")
    .maybeSingle();
  if (credError) throw credError;
  const credentialLive =
    credential && (!credential.expires_at || new Date(credential.expires_at) > deps.now());
  if (!credentialLive)
    return done(
      4,
      "waiting_for_integration_credential",
      "issue this customer's integration credential (Sarvam agent data integration panel), then put it in the customer's Sarvam agent secret.",
    );

  // 5 + 6. The customer's own Sarvam agent, registered as agent id + version:
  // created through the provider when it supports that, else by an admin.
  await step("creating_agent");
  if (!agent.sarvam_app_id || !agent.sarvam_app_version) {
    const ensured: EnsureAgentOutcome = deps.ensureAgent
      ? await deps.ensureAgent(admin, {
          role: "inbound",
          organizationId,
          agentConfigId: agent.id,
          config: generatedConfig,
          masterAgentAppId: deps.masterAgentAppId,
          outboundMasterAgentAppId: deps.outboundMasterAgentAppId ?? null,
          onStep: step,
        })
      : { kind: "unsupported" };
    if (ensured.kind === "unsupported") {
      // The operator already built the agent and its tools; only the credentials (a console
      // step) and the commit are pending: say so, with the agent id, instead of "waiting for agent".
      const lookup =
        deps.reportedAgent ?? (await import("./tool-auth-checkpoint.server.ts")).reportedAgent;
      const reported = await lookup(admin, organizationId);
      if (reported) {
        await step("authorizing_tools");
        return done(
          6,
          "waiting_for_tool_authentication",
          `agent ${reported.appId} and its six tools exist in Sarvam; credentials are not confirmed. Select the ClickAI credential on each tool in the Sarvam console, commit the agent, then confirm it with submit_agent_result.`,
          null,
          { code: "TOOL_AUTH_PENDING", retryable: false },
        );
      }
    }
    if (ensured.kind === "unsupported")
      return done(
        5,
        "waiting_for_agent",
        "the agent has to be built in Sarvam by a signed-in operator (Sarvam has no unattended agent API): connect an MCP client to the ClickAI operator bridge on the Provisioning page and let it process this work order, or copy the master agent by hand and register its agent id and version. The job continues by itself once the agent is registered.",
      );
    // Provider authorization is the one thing ClickAI cannot fix itself: wait for a person
    // (the operator bridge still works), recording exactly why.
    if (ensured.kind === "unauthorized")
      return done(5, "waiting_for_agent", ensured.message, null, {
        code: ensured.code,
        retryable: false,
      });
    if (ensured.kind !== "ready")
      return done(5, "failed", ensured.message, null, {
        code: ensured.code,
        retryable: ensured.kind === "retry",
      });
    agent.sarvam_app_id = ensured.appId;
    agent.sarvam_app_version = ensured.version;
    if (voiceLanguage) {
      voiceLanguage.status = "applied";
      voiceLanguage.applied_sarvam_app_id = ensured.appId;
      voiceLanguage.applied_sarvam_app_version = ensured.version;
    }
  }
  await step("verifying_agent");
  if (deps.masterAgentAppId && agent.sarvam_app_id === deps.masterAgentAppId)
    return done(
      6,
      "failed",
      "this customer is mapped to the universal master agent itself; register the customer's own copy instead.",
    );
  // The registered version must carry the saved voice and languages (step 6).
  if (
    voiceLanguage?.status !== "applied" ||
    voiceLanguage.applied_sarvam_app_id !== agent.sarvam_app_id ||
    voiceLanguage.applied_sarvam_app_version !== agent.sarvam_app_version
  )
    return done(
      6,
      "waiting_for_voice_language",
      `the saved voice and languages are not recorded as applied to Sarvam agent ${agent.sarvam_app_id} version ${agent.sarvam_app_version}. Apply them in Sarvam, commit, and register that agent and version.`,
    );

  // 6b. Tool authentication checkpoint, MANDATORY for every number that is not live yet,
  // however the agent was registered (operator bridge or the admin screen). Sarvam's MCP
  // cannot set tool credentials, so the number is not deployed or activated until a person's
  // confirmation (submit_agent_result) is on record for THIS agent id and version. A number
  // that has gone live is never gated (nothing below changes it).
  await step("authorizing_tools");
  if (!wentLive) {
    const lookup =
      deps.toolAuthStatus ?? (await import("./tool-auth-checkpoint.server.ts")).toolAuthStatus;
    const gate = await lookup(admin, {
      organizationId,
      appId: agent.sarvam_app_id!,
      version: agent.sarvam_app_version!,
    });
    if (!gate.confirmed)
      return done(
        6,
        "waiting_for_tool_authentication",
        `agent ${agent.sarvam_app_id} version ${agent.sarvam_app_version} has no confirmed tool credentials yet: select the ClickAI credential on each of the six tools in the Sarvam console, commit, then confirm the committed version with submit_agent_result (agent ID, version and each tool's credential type).`,
        null,
        { code: "TOOL_AUTH_PENDING", retryable: false },
      );
  }

  // A number that has gone live is never changed by this job, whoever started the attempt:
  // nothing is created, paused, resumed, edited, re-linked or switched on, so switching it off
  // stays a person's choice. Only a person's attempt on a line that is on reads Sarvam.
  if (wentLive) {
    deploymentId = number.provider_deployment_id ?? null;
    const forAPerson = (why: string) =>
      done(8, "manual_action_required", `${number.e164} is live and was left as it is: ${why}`);
    if (!deploymentId) return forAPerson("it has no recorded deployment.");
    if (options.unattended || !number.inbound_enabled) {
      if (
        number.verified_deployment_id !== deploymentId ||
        number.verified_sarvam_app_id !== agent.sarvam_app_id ||
        number.verified_sarvam_app_version !== agent.sarvam_app_version
      )
        return forAPerson(
          'its saved verification does not match the registered agent; use "Re-verify live deployment", then retry.',
        );
      return outboundSteps(
        number.inbound_enabled
          ? `${number.e164} is live on deployment ${deploymentId}.`
          : `${number.e164} is switched off for inbound calls and was left off.`,
        null,
      );
    }
  }

  // 7. Deployment (create or adopt; never a duplicate).
  await step("creating_deployment");
  deploymentId = number.provider_deployment_id ?? null;
  /** A person may activate, suspend or release the number while this attempt works. */
  const changedByAPerson = async () => {
    const { data, error } = await admin
      .from("phone_numbers")
      .select("status, organization_id")
      .eq("id", number.id)
      .maybeSingle();
    if (error) throw error;
    return data?.status !== number.status || data.organization_id !== organizationId;
  };
  const leftAlone = (stepNo: number) =>
    done(
      stepNo,
      "verification_failed",
      `${number.e164} changed while this attempt ran; nothing further was changed.`,
    );
  if (!deploymentId) {
    if (await changedByAPerson()) return leftAlone(7);
    try {
      const created = await deps.createDeployment(admin, {
        phoneNumberIds: [number.id],
        name: `ClickAI ${organizationId.slice(0, 8)} inbound`,
      });
      deploymentId = created.deploymentId;
      deploymentCreatedNow =
        created.outcome !== "adopted" && created.outcome !== "already_recorded";
    } catch (err) {
      const message = (err as Error).message;
      // Paused, or not confirmed paused, because of a pause or closure: for a person.
      if (err instanceof ResumeRevoked) return done(7, "manual_action_required", message);
      // Sarvam refused outright (bad input, unknown number or connection) or
      // the number is already routed elsewhere: retrying cannot help, an admin
      // must act in Sarvam. Timeouts, 5xx and 429 may have succeeded, so a
      // retry is safe: it adopts instead of duplicating.
      const status = (err as { status?: number }).status;
      const definite =
        (err as { outcomeUnknown?: boolean }).outcomeUnknown === false &&
        typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 429;
      if (definite || /already routes|already in different|already have a Sarvam/.test(message))
        return done(
          7,
          "manual_action_required",
          `Sarvam did not create the deployment: ${message} Resolve it in the Sarvam console, then retry.`,
        );
      return done(7, "failed", `deployment could not be created: ${message}`);
    }
  }

  const readDeployment = async (stepNo: number): Promise<DeploymentView | PipelineResult> => {
    try {
      return await deps.getDeployment(deploymentId!);
    } catch (err) {
      return done(
        stepNo,
        "verification_failed",
        `could not read deployment ${deploymentId} from Sarvam: ${(err as Error).message}`,
      );
    }
  };
  const isResult = (v: DeploymentView | PipelineResult): v is PipelineResult => "state" in v;

  // Safe reuse. A deployment ClickAI created or adopted for this customer's
  // admin-confirmed number is ClickAI's to pause until it is verified. Any
  // other deployment on a number that is not live in ClickAI may be serving
  // real calls (a legacy or hand-made deployment): stop for a person. A
  // number that IS live is never paused (re-verification only).
  const { data: sharers, error: sharersError } = await admin
    .from("phone_numbers")
    .select("id, organization_id, status")
    .eq("provider_deployment_id", deploymentId);
  if (sharersError) throw sharersError;
  const others = (sharers ?? []).filter((n) => n.id !== number.id && n.status !== "released");
  if (others.length)
    return done(
      8,
      "manual_action_required",
      `deployment ${deploymentId} is also recorded for ${others.length} other ClickAI number(s); a deployment serves one customer's one number. Resolve it by hand.`,
    );
  const clickaiProvisioned = deploymentCreatedNow || Boolean(number.sarvam_number_confirmed_at);
  if (!wentLive && !clickaiProvisioned)
    return done(
      8,
      "manual_action_required",
      `deployment ${deploymentId} was not created through ClickAI's confirmed-number flow and ${number.e164} is not live in ClickAI, so it may already be answering calls. Check it in the Sarvam console; for a working live customer use "Re-verify live deployment" instead.`,
    );

  // From here to the end, no one else changes this number's deployment, a person's read of a
  // live one included: what it saw must not be saved over a version move.
  try {
    holding.lock = await acquireDeploymentLock(admin, [number.id]);
  } catch (err) {
    return done(8, "verification_failed", (err as Error).message);
  }
  // A change may have finished while this attempt was getting here.
  const { data: mapping, error: mappingError } = await admin
    .from("agent_configs")
    .select("sarvam_app_id, sarvam_app_version")
    .eq("id", agent.id)
    .maybeSingle();
  if (mappingError) throw mappingError;
  if (
    mapping?.sarvam_app_id !== agent.sarvam_app_id ||
    mapping?.sarvam_app_version !== agent.sarvam_app_version ||
    (await changedByAPerson())
  )
    return leftAlone(8);
  /** Before each provider change: still ours to change, and nobody changed the number. */
  const mayChange = async () => {
    await holding.lock!.confirm();
    return !(await changedByAPerson());
  };

  // 8. Read the deployment. Sarvam creates deployments active (documented):
  // a not-yet-live number's deployment is paused (and the pause confirmed)
  // until step 10. Calls can still ring through in the seconds before the
  // pause; only the admission gate keeps business data away from them.
  let stateChangedByUs = false;
  await step("verifying_deployment");
  let read = await readDeployment(8);
  if (isResult(read)) return read;
  let deployment = read;
  const statusBeforeRun = deployment.status;
  if (deployment.status !== "active" && deployment.status !== "paused")
    return done(
      8,
      "manual_action_required",
      `deployment ${deploymentId} is in an unexpected state (${deployment.status ?? "unknown"}); check it in the Sarvam console.`,
    );
  // Never pause, edit or resume a deployment that is not this agent's on this number: the
  // checks below report the mismatch without anything having been changed.
  const ours =
    deployment.appId === agent.sarvam_app_id &&
    deployment.phoneNumbers.map(canonical).includes(canonical(number.e164));
  if (!wentLive && ours && deployment.status === "active") {
    if (!(await mayChange())) return leftAlone(8);
    try {
      await deps.setDeploymentStatus(deploymentId, "pause");
      stateChangedByUs = true;
    } catch (err) {
      return done(
        8,
        "verification_failed",
        `could not pause deployment ${deploymentId} before verification: ${(err as Error).message}`,
      );
    }
    read = await readDeployment(8);
    if (isResult(read)) return read;
    deployment = read;
    if (deployment.status !== "paused")
      return done(
        8,
        "manual_action_required",
        `deployment ${deploymentId} still reports ${deployment.status ?? "unknown"} after pausing; check it in the Sarvam console.`,
      );
  }
  // A deployment on an older version of this same agent is brought up to the
  // registered version (documented PATCH; the sync keeps paused/active as it was).
  // Never a live number's: that is the "Re-verify live deployment" or registration action.
  if (
    !wentLive &&
    deployment.appId === agent.sarvam_app_id &&
    deployment.appVersion !== agent.sarvam_app_version
  ) {
    if (!(await mayChange())) return leftAlone(8);
    try {
      await deps.syncDeployments(admin, agent.id, holding.lock);
    } catch {
      // Reported by the version check below.
    }
    read = await readDeployment(8);
    if (isResult(read)) return read;
    deployment = read;
  }

  // 9 (read ClickAI's side now so both checks are recorded together).
  await step("connecting_number");
  const { data: mapped, error: mappedError } = await admin
    .from("phone_numbers")
    .select("provider_deployment_id, organization_id")
    .eq("id", number.id)
    .single();
  if (mappedError) throw mappedError;

  const checksFor = (d: DeploymentView, wantActive: boolean): VerificationCheck[] =>
    deploymentVerificationChecks(
      d,
      {
        deploymentId: deploymentId!,
        appId: agent.sarvam_app_id!,
        appVersion: agent.sarvam_app_version!,
        e164: number.e164,
        organizationId,
        wantActive,
      },
      mapped,
    );
  const report = (d: DeploymentView, checks: VerificationCheck[]): VerificationReport => ({
    deploymentId: deploymentId!,
    expected: {
      appId: agent.sarvam_app_id!,
      appVersion: agent.sarvam_app_version!,
      number: number.e164,
    },
    actual: {
      appId: d.appId,
      appVersion: d.appVersion,
      status: d.status,
      phoneNumbers: d.phoneNumbers,
      webhookUrlConfigured: d.webhookUrlConfigured,
      clickaiDeploymentId: mapped.provider_deployment_id,
      statusBeforeRun,
    },
    checks,
  });
  const MAPPING_CHECKS = ["routes_number", "clickai_mapping"];
  const failNote = (checks: VerificationCheck[]) =>
    `${checks
      .filter((c) => !c.ok)
      .map((c) => c.detail)
      .join("; ")}.`;
  const failStep = (checks: VerificationCheck[]) =>
    checks.some((c) => !c.ok && !MAPPING_CHECKS.includes(c.id)) ? 8 : 9;
  // An identity mismatch (agent, version, number, deployment, mapping; not a
  // status or webhook problem) withdraws any earlier verification, so the
  // admission gate stops serving business data for this number.
  const clearVerified = async (checks: VerificationCheck[]) => {
    if (!isIdentityFailure(checks)) return;
    const { error } = await admin
      .from("phone_numbers")
      .update({
        verified_deployment_id: null,
        verified_sarvam_app_id: null,
        verified_sarvam_app_version: null,
        deployment_verified_at: null,
      })
      .eq("id", number.id)
      .eq("organization_id", organizationId);
    if (error) throw error;
  };

  const firstChecks = checksFor(deployment, wentLive);
  verification = report(deployment, firstChecks);
  if (firstChecks.some((c) => !c.ok)) {
    // The exact failing step: a deployment check or the number mapping.
    const deploymentCheck = failStep(firstChecks) === 8;
    await step(deploymentCheck ? "verifying_deployment" : "verifying_number");
    await clearVerified(firstChecks);
    return done(failStep(firstChecks), "verification_failed", failNote(firstChecks), null, {
      code: deploymentCheck ? "DEPLOYMENT_VERIFY_FAILED" : "NUMBER_MAPPING_FAILED",
      retryable: true,
    });
  }
  await step("verifying_number");

  // Persist what was verified while the ClickAI number stays inactive.
  const verifiedAt = deps.now().toISOString();
  const { data: persisted, error: persistError } = await admin
    .from("phone_numbers")
    .update({
      verified_deployment_id: deploymentId,
      verified_sarvam_app_id: agent.sarvam_app_id,
      verified_sarvam_app_version: agent.sarvam_app_version,
      deployment_verified_at: verifiedAt,
    })
    .eq("id", number.id)
    .eq("organization_id", organizationId)
    .eq("provider_deployment_id", deploymentId)
    .select("id");
  if (persistError) throw persistError;
  if (!persisted?.length)
    return done(9, "verification_failed", "the number changed during verification; run again.");

  if (wentLive)
    return outboundSteps(`${number.e164} is live on deployment ${deploymentId}.`, verifiedAt);

  // 10. Resume in Sarvam, read it back, and only then mark ClickAI's number
  // ACTIVE. Any failure leaves the ClickAI number inactive and re-pauses.
  await step("activating");
  const repause = async () => {
    if (!stateChangedByUs) return;
    try {
      // A number a person made live meanwhile keeps answering.
      const { data } = await admin
        .from("phone_numbers")
        .select("status")
        .eq("id", number.id)
        .maybeSingle();
      if (data?.status === "active") return;
      await holding.lock!.confirm();
      await deps.setDeploymentStatus(deploymentId!, "pause");
    } catch {
      // Best effort; the admission gate still refuses business data.
    }
  };
  if (!(await mayChange())) return leftAlone(10);
  // The customer may have been closed, or a number it routes taken away, since step 1.
  const blocked = await answerBlocker(admin, {
    organizationId,
    deploymentId,
    phoneNumbers: deployment.phoneNumbers,
  });
  if (blocked) {
    await repause();
    return done(
      10,
      "failed",
      `deployment ${deploymentId} was not resumed and the number was not activated: ${blocked}.`,
      verifiedAt,
    );
  }
  const line = {
    organizationId,
    deploymentId,
    phoneNumbers: deployment.phoneNumbers,
    adapter: { setDeploymentStatus: deps.setDeploymentStatus, getDeployment: deps.getDeployment },
  };
  {
    try {
      await resumeGuarded(admin, holding.lock!, line, async () => {
        if (deployment.status === "active") return;
        stateChangedByUs = true;
        await deps.setDeploymentStatus(deploymentId!, "resume");
      });
    } catch (err) {
      if (err instanceof ResumeRevoked)
        return done(10, "manual_action_required", err.message, verifiedAt);
      await repause();
      return done(
        10,
        "verification_failed",
        `could not resume deployment ${deploymentId}: ${(err as Error).message}`,
        verifiedAt,
      );
    }
  }
  read = await readDeployment(10);
  if (isResult(read)) {
    await repause();
    return read;
  }
  const finalChecks = checksFor(read, true);
  verification = report(read, finalChecks);
  if (finalChecks.some((c) => !c.ok)) {
    await repause();
    await clearVerified(finalChecks);
    return done(10, "verification_failed", failNote(finalChecks), verifiedAt);
  }

  // Once more just before the number is recorded active: Sarvam was asked things meanwhile.
  try {
    await revokeIfNotAllowed(admin, line);
  } catch (err) {
    if (err instanceof ResumeRevoked)
      return done(10, "manual_action_required", err.message, verifiedAt);
    throw err;
  }
  const { data: activated, error } = await admin
    .from("phone_numbers")
    .update({ status: "active", inbound_enabled: true })
    .eq("id", number.id)
    .eq("organization_id", organizationId)
    // Only from the state this attempt started with: never over a suspension or release.
    .eq("status", number.status)
    .eq("provider_deployment_id", deploymentId)
    .eq("verified_deployment_id", deploymentId)
    .eq("verified_sarvam_app_id", agent.sarvam_app_id!)
    .eq("verified_sarvam_app_version", agent.sarvam_app_version!)
    .select("id");
  if (error) {
    await repause();
    if ((error as { code?: string }).code === "23505")
      return done(
        10,
        "failed",
        `${number.e164} is already active for another customer.`,
        verifiedAt,
      );
    throw error;
  }
  if (!activated?.length) {
    await repause();
    return done(
      10,
      "verification_failed",
      "the number changed during activation; run again.",
      verifiedAt,
    );
  }
  // Sarvam confirmed it active just above, so nothing is owed for an earlier pause.
  const { saveRecoveryMarker } = await import("./sarvam-webhook-rotation.server.ts");
  await saveRecoveryMarker(admin, [number.id], deploymentId, null);
  return outboundSteps(`${number.e164} is live on deployment ${deploymentId}.`, verifiedAt);

  // 11 + 12. The outbound agent. Read-only checks: nothing here can disturb
  // the live inbound number, and a retry repeats nothing that is done.
  async function outboundSteps(inboundNote: string, at: string | null): Promise<PipelineResult> {
    const { data: outboundCredential, error: outboundCredError } = await admin
      .from("sarvam_agent_integrations")
      .select("id, expires_at")
      .eq("agent_config_id", agent!.id)
      .eq("role", "outbound")
      .eq("status", "active")
      .maybeSingle();
    if (outboundCredError) throw outboundCredError;
    const outboundLive =
      outboundCredential &&
      (!outboundCredential.expires_at || new Date(outboundCredential.expires_at) > deps.now());
    if (!outboundLive)
      return done(
        11,
        "waiting_for_outbound_credential",
        `${inboundNote} Next: issue the outbound agent's credential (role outbound) and put it in the outbound agent's Sarvam secret.`,
        at,
      );
    let outAppId = agent!.sarvam_outbound_app_id;
    let outVersion = agent!.sarvam_outbound_app_version;
    const authLookup = async () =>
      deps.toolAuthStatus ?? (await import("./tool-auth-checkpoint.server.ts")).toolAuthStatus;
    if (!outAppId || !outVersion) {
      // A provider that can author agents creates the outbound one too; today none can.
      const ensured: EnsureAgentOutcome = deps.ensureAgent
        ? await deps.ensureAgent(admin, {
            role: "outbound",
            organizationId,
            agentConfigId: agent!.id,
            config: buildOutboundAgentConfig(snapshot, voiceLanguage ?? null),
            masterAgentAppId: deps.masterAgentAppId,
            outboundMasterAgentAppId: deps.outboundMasterAgentAppId ?? null,
          })
        : { kind: "unsupported" };
      if (ensured.kind === "ready") {
        outAppId = ensured.appId;
        outVersion = ensured.version;
      }
    }
    if (!outAppId || !outVersion) {
      const lookup =
        deps.reportedAgent ?? (await import("./tool-auth-checkpoint.server.ts")).reportedAgent;
      const reported = await lookup(admin, organizationId, undefined, "outbound");
      if (reported)
        return done(
          12,
          "waiting_for_outbound_tool_authentication",
          `${inboundNote} Outbound agent ${reported.appId} exists in Sarvam: select the outbound credential on each of its tools, commit, then confirm it with submit_agent_result.`,
          at,
        );
      return done(
        12,
        "waiting_for_outbound_agent",
        `${inboundNote} Next: create the customer's outbound agent in Sarvam from the outbound work order (operator bridge, outbound role) or the outbound template, commit it, and register its agent id and version.`,
        at,
      );
    }
    if (
      outAppId === agent!.sarvam_app_id ||
      [deps.masterAgentAppId, deps.outboundMasterAgentAppId].some((m) => m && m === outAppId)
    )
      return done(
        12,
        "failed",
        `${inboundNote} The registered outbound agent ${outAppId} is the inbound agent or a master template; register the customer's own outbound agent.`,
        at,
      );
    // The outbound agent's tools need confirmed credentials too. One already confirmed for
    // calling (before this checkpoint existed) is left as it is.
    const ready =
      agent!.sarvam_outbound_ready_app_id === outAppId &&
      agent!.sarvam_outbound_ready_version === outVersion;
    if (
      !ready &&
      !(
        await (
          await authLookup()
        )(admin, {
          organizationId,
          appId: outAppId,
          version: outVersion,
          role: "outbound",
        })
      ).confirmed
    )
      return done(
        12,
        "waiting_for_outbound_tool_authentication",
        `${inboundNote} Outbound agent ${outAppId} v${outVersion} has no confirmed tool credentials: select the outbound credential on each of its tools, commit, then confirm that version with submit_agent_result.`,
        at,
      );
    return done(
      12,
      "active",
      `${inboundNote} Outbound agent ${outAppId} v${outVersion} is registered; outbound calling stays off until it is confirmed after a supervised call.`,
      at,
    );
  }
}
