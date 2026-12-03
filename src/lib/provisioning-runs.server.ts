import { assertNotProtected } from "./protected-customers.ts";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import type { ProvisionOrganizationResult } from "./provisioning-orchestrator.server.ts";
import { runProvisioningPipeline, type PipelineResult } from "./provisioning-pipeline.server.ts";
import {
  JOB_STEP_KEYS,
  MAX_AUTOMATIC_ATTEMPTS,
  backoffMs,
  beginStep,
  CUSTOMER_PROBLEM,
  CUSTOMER_RETRYING,
  classifyOutcome,
  endStep,
  sanitizeDiagnostic,
  type FailureCode,
  type JobStepKey,
  type StepStates,
} from "./voice-provisioning-job.ts";
import { AGENT_AUDIT, CONFIRMATION_ACTIONS } from "./tool-auth-checkpoint.server.ts";

/**
 * Persistent, resumable provisioning (provisioning_runs, migration
 * 20261114100000). Each organization has at most one active run
 * (pending/running/waiting), enforced by a partial unique index, so
 * repeated submissions, a submission racing an admin retry, or two Worker
 * isolates can never provision the same organization twice in parallel.
 *
 * A run is claimed with a conditional update before any work starts; a run
 * already "running" is left alone unless it has not moved for
 * STALE_RUNNING_MS (a crashed attempt), in which case it is reclaimed.
 *
 * It is also the automated Voice AI provisioning JOB (migration
 * 20261203090000): per-step state (step_states, current_job_step,
 * last_checkpoint), failure code + retryability, bounded automatic retries
 * with backoff (pending + next_attempt_at = "retrying"), customer-safe
 * message, sanitized diagnostics and an event trail (provisioning_run_events).
 * The pipeline re-reads real provider/DB state every attempt, so resuming
 * "from the last checkpoint" never repeats or duplicates finished work.
 */

export type ProvisioningTrigger =
  "setup_fee" | "phone_service_fee" | "admin_retry" | "customer_activate";
export type ProvisioningRunStatus = "pending" | "running" | "waiting" | "succeeded" | "failed";

export const ACTIVE_RUN_STATUSES = ["pending", "running", "waiting"] as const;
export const STALE_RUNNING_MS = 10 * 60 * 1000;
/** The time one attempt needs to reach its result (observed: about 2 s; Sarvam calls add more). */
export const MIN_ATTEMPT_MS = 10_000;
/**
 * The outgoing requests one attempt may need (measured in provisioning tests: 37-48 for a
 * waiting step, 99 for deploy-verify-activate, plus about 6 for the business snapshot).
 */
export const MIN_ATTEMPT_SUBREQUESTS = 120;
/**
 * The sweep reclaims a crashed ("running" past the stale window) attempt at most this many times
 * in a row. An attempt that dies before recording anything (2026-12-03: the Worker's request cap)
 * would otherwise be restarted every stale window for ever. Past it the job waits, untouched,
 * for a person's Retry; any recorded outcome or a person's retry resets the count.
 */
export const MAX_STALE_RECLAIMS = 2;

type Admin = SupabaseClient<Database>;
export interface OrchestrateHooks {
  /** The pipeline reports each step as it starts; the job persists it. */
  onStep: (key: JobStepKey) => Promise<void>;
  /** Nobody asked for this attempt (the sweep): a live number gets no provider call. */
  unattended: boolean;
  /**
   * The pipeline wrote a fact the sweep watches (the default voice and languages it saves for a
   * new customer): the job's change mark is taken again, so its own write is never news to it.
   */
  afterOwnWrite?: () => Promise<void>;
}
type Orchestrate = (
  admin: Admin,
  organizationId: string,
  hooks: OrchestrateHooks,
) => Promise<ProvisionOrganizationResult>;

export interface RunProvisioningInput {
  organizationId: string;
  trigger: ProvisioningTrigger;
  sourcePaymentId?: string | null;
  createdBy?: string | null;
  /** What the job was started for (default "<trigger>:<organization>"); kept for traceability. */
  idempotencyKey?: string;
  /** Admin retry: run now even if an automatic retry is scheduled for later. */
  force?: boolean;
  /** The sweep: continue this job only, if it is still open. Never creates one. */
  onlyRunId?: string;
}

export interface RunProvisioningResult {
  runId: string;
  /** false when another attempt holds the run (or a retry is scheduled); nothing was done. */
  claimed: boolean;
  status: ProvisioningRunStatus | "running";
  result: ProvisionOrganizationResult | null;
}

/** Maps the orchestrator's state onto the run lifecycle. */
export function runStatusFor(result: ProvisionOrganizationResult): ProvisioningRunStatus {
  if (result.state === "active") return "succeeded";
  if (
    result.state === "failed" ||
    result.state === "verification_failed" ||
    result.state === "manual_action_required"
  )
    return "failed";
  return "waiting";
}

async function findOrCreateActiveRun(admin: Admin, input: RunProvisioningInput): Promise<string> {
  const find = async () => {
    const { data, error } = await admin
      .from("provisioning_runs")
      .select("id")
      .eq("organization_id", input.organizationId)
      .in("status", [...ACTIVE_RUN_STATUSES])
      .maybeSingle();
    if (error) throw error;
    return data?.id ?? null;
  };

  const existing = await find();
  if (existing) return existing;

  const { data, error } = await admin
    .from("provisioning_runs")
    .insert({
      organization_id: input.organizationId,
      trigger: input.trigger,
      source_payment_id: input.sourcePaymentId ?? null,
      created_by: input.createdBy ?? null,
      idempotency_key: input.idempotencyKey ?? `${input.trigger}:${input.organizationId}`,
      status: "pending",
      attempts: 0,
    })
    .select("id")
    .single();
  if (!error) return data.id;
  // Lost a race with a concurrent caller: use the run it created.
  if ((error as { code?: string }).code === "23505") {
    const winner = await find();
    if (winner) return winner;
  }
  throw error;
}

/** Event trail; a failed write is logged, never allowed to break provisioning. */
async function addEvent(
  admin: Admin,
  run: { id: string; organizationId: string },
  event: string,
  step: string | null,
  detail?: Record<string, unknown>,
) {
  const { error } = await admin.from("provisioning_run_events").insert({
    run_id: run.id,
    organization_id: run.organizationId,
    step,
    event,
    detail: (detail ?? null) as Json | null,
  });
  if (error) console.error("provisioning_runs:event_write_failed", event, error.message);
}

const lastDoneStep = (states: StepStates): string | null =>
  [...JOB_STEP_KEYS].reverse().find((k) => states[k]?.status === "done") ?? null;

/** Below PostgREST's default row cap, so a short page really is the last one. */
const PAGE = 500;
const ORG_CHUNK = 200;

/** Every row of a query, page by page (the query must have a stable order). */
async function allRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < PAGE) return rows;
  }
}

type Tables = Database["public"]["Tables"];
/** A table a waiting job can be waiting on, and the columns whose change matters. */
export type WaitedOn = {
  [T in keyof Tables]: {
    table: T;
    columns: (keyof Tables[T]["Row"] & string)[];
    /** Narrows the rows: [column, the values kept]. */
    only?: [keyof Tables[T]["Row"] & string, string[]];
  };
}[keyof Tables];

/**
 * Everything a person changes to resolve a waiting state. Only facts the pipeline never
 * writes itself (not a number's link, deployment, verification or activation) and nothing a
 * live call writes (a credential's last use), so a run is never news to its own job.
 */
export const WAITED_ON: WaitedOn[] = [
  {
    table: "agent_configs",
    columns: [
      "business_id",
      "sarvam_app_id",
      "sarvam_app_version",
      "sarvam_outbound_app_id",
      "sarvam_outbound_app_version",
      "sarvam_outbound_ready_app_id",
      "sarvam_outbound_ready_version",
    ],
  },
  {
    table: "agent_voice_language_settings",
    columns: [
      "status",
      "default_language",
      "allowed_languages",
      "auto_language_switch",
      "sarvam_voice_internal_id",
      "applied_sarvam_app_id",
      "applied_sarvam_app_version",
    ],
  },
  {
    table: "phone_numbers",
    columns: ["e164", "provider", "status", "sarvam_number_confirmed_at"],
  },
  { table: "telephony_connections", columns: ["provider", "provider_connection_id"] },
  { table: "sarvam_agent_integrations", columns: ["role", "status", "expires_at"] },
  {
    table: "provisioning_run_events",
    columns: ["event"],
    only: ["event", ["agent_tools_created", "tool_auth_confirmed", "agent_id_released"]],
  },
  {
    table: "audit_logs",
    columns: ["action"],
    only: ["action", [...CONFIRMATION_ACTIONS, AGENT_AUDIT.released]],
  },
];

/** The business data the onboarding check reads; compared only while a job waits for it. */
export const BUSINESS_SETUP: WaitedOn[] = (
  [
    "agent_configs",
    "businesses",
    "business_hours",
    "services",
    "faqs",
    "business_rules",
    "knowledge_documents",
  ] as const
).map((table) => ({ table, columns: ["updated_at"] }));

/** What one row says that a job could be waiting for; null: nothing. */
function factsOf({ table, columns }: WaitedOn, row: Record<string, unknown>): unknown[] | null {
  if (table !== "phone_numbers") return columns.map((c) => row[c]);
  // A released number is gone, and of its statuses only "suspended" is a person's to resolve
  // (the pipeline itself makes a number "active").
  if (row["status"] === "released") return null;
  return columns.map((c) => (c === "status" ? row[c] === "suspended" : row[c]));
}

/** One digest per customer of the given tables' facts. */
async function digest(admin: Admin, watched: WaitedOn[], organizationIds: string[]) {
  const facts = new Map(organizationIds.map((org) => [org, [] as string[]]));
  // WaitedOn type-checks each table and column; this generic reader is untyped.
  const reader = admin as unknown as SupabaseClient;
  // In chunks: the ids travel in the query's URL.
  for (let i = 0; i < organizationIds.length; i += ORG_CHUNK) {
    const ids = organizationIds.slice(i, i + ORG_CHUNK);
    const results = await Promise.all(
      watched.map((w) =>
        allRows<Record<string, unknown>>((from, to) => {
          const query = reader
            .from(w.table)
            .select(["id", "organization_id", ...w.columns].join(", "))
            .in("organization_id", ids);
          return (w.only ? query.in(w.only[0], w.only[1]) : query)
            .order("id")
            .range(from, to) as unknown as PromiseLike<{
            data: Record<string, unknown>[] | null;
            error: unknown;
          }>;
        }),
      ),
    );
    results.forEach((rows, n) => {
      const w = watched[n]!;
      for (const row of rows) {
        const values = factsOf(w, row);
        if (!values) continue;
        facts
          .get(String(row["organization_id"]))
          ?.push(JSON.stringify([w.table, row["id"], ...values]));
      }
    });
  }
  return new Map(
    [...facts].map(([org, lines]) => [
      org,
      createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 32),
    ]),
  );
}

/**
 * What a waiting job is waiting ON, per customer, as "<prerequisites>#<business setup>"
 * digests of database content (no clocks). A run records the mark it saw BEFORE working, so a
 * change made while it was running still counts as news afterwards. The business setup half is
 * read only for `setupFor`.
 */
export async function changeMarks(
  admin: Admin,
  organizationIds: string[],
  setupFor: string[] = organizationIds,
) {
  const [prerequisites, setup] = await Promise.all([
    digest(admin, WAITED_ON, organizationIds),
    digest(admin, BUSINESS_SETUP, setupFor),
  ]);
  return new Map(
    organizationIds.map((org) => [org, `${prerequisites.get(org)}#${setup.get(org) ?? ""}`]),
  );
}

class Superseded extends Error {}

export const VOICE_AGENT_LIVE_KIND = "voice_agent_live";

/**
 * The customer's in-app notification that their AI receptionist answers calls now. Once per
 * customer: a later job (a re-provision, a retry that finds it live) does not repeat it.
 */
export async function notifyVoiceAgentLive(
  admin: Admin,
  organizationId: string,
  phoneNumberId: string | null,
): Promise<boolean> {
  const { data: already, error } = await admin
    .from("notifications")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("kind", VOICE_AGENT_LIVE_KIND)
    .limit(1);
  if (error) throw error;
  if (already?.length) return false;
  const { data: number } = phoneNumberId
    ? await admin
        .from("phone_numbers")
        .select("e164")
        .eq("id", phoneNumberId)
        .eq("organization_id", organizationId)
        .maybeSingle()
    : { data: null };
  const body = number?.e164
    ? `Calls to ${number.e164} are now answered by your AI receptionist.`
    : "Your AI receptionist now answers your business calls.";
  const { error: insertError } = await admin.from("notifications").insert({
    organization_id: organizationId,
    kind: VOICE_AGENT_LIVE_KIND,
    title: "Your AI receptionist is live",
    body,
  });
  if (insertError) throw insertError;
  // The email goes with the first in-app notice only; a failed send is logged, never fatal.
  const { emailVoiceAgentLive } = await import("./customer-email.server.ts");
  await emailVoiceAgentLive(admin, organizationId, body).then(
    (r) => r.skipped && console.warn("provisioning_runs:email_skipped", organizationId, r.skipped),
    (e) => console.error("provisioning_runs:email_failed", organizationId, (e as Error).message),
  );
  return true;
}

export async function runProvisioning(
  admin: Admin,
  input: RunProvisioningInput,
  orchestrate: Orchestrate = (a, org, hooks) =>
    runProvisioningPipeline(a, org, undefined, hooks.onStep, hooks),
  now: () => Date = () => new Date(),
): Promise<RunProvisioningResult> {
  assertNotProtected(input.organizationId, "provisioning");
  const runId = input.onlyRunId ?? (await findOrCreateActiveRun(admin, input));

  const { data: current, error: readError } = await admin
    .from("provisioning_runs")
    .select(
      "id, status, attempts, updated_at, next_attempt_at, max_attempts, step_states, diagnostics",
    )
    .eq("id", runId)
    .single();
  if (readError) throw readError;

  // A job that finished after the sweep listed it stays finished.
  if (!(ACTIVE_RUN_STATUSES as readonly string[]).includes(current.status))
    return {
      runId,
      claimed: false,
      status: current.status as ProvisioningRunStatus,
      result: null,
    };

  const stale =
    current.status === "running" &&
    now().getTime() - new Date(current.updated_at).getTime() > STALE_RUNNING_MS;
  if (current.status === "running" && !stale) {
    return { runId, claimed: false, status: "running", result: null };
  }
  // Only a person's start or retry authorizes a job. The sweep continues those and no other:
  // a job left by an older release carries no authorization and stays as it is.
  const unattended = Boolean(input.onlyRunId);
  const diagnostics = (current.diagnostics ?? {}) as Record<string, unknown>;
  if (unattended && diagnostics["authorized"] !== true)
    return {
      runId,
      claimed: false,
      status: current.status as ProvisioningRunStatus,
      result: null,
    };

  // A scheduled automatic retry waits for its time (only an admin retry jumps the queue).
  if (
    current.status === "pending" &&
    current.next_attempt_at &&
    new Date(current.next_attempt_at).getTime() > now().getTime() &&
    !input.force
  )
    return { runId, claimed: false, status: "pending", result: null };

  // Claim: only succeeds if nobody else changed the run since we read it.
  const { data: claimed, error: claimError } = await admin
    .from("provisioning_runs")
    .update({
      status: "running",
      attempts: current.attempts + 1,
      // The customer's submission takes over an older job, so the sweep may continue it.
      ...(input.trigger === "customer_activate" ? { trigger: input.trigger } : {}),
      // Written by the claim itself: an attempt that dies before recording anything still counts.
      ...(unattended
        ? stale
          ? {
              diagnostics: {
                ...diagnostics,
                staleReclaims: Number(diagnostics["staleReclaims"] ?? 0) + 1,
              } as unknown as Json,
            }
          : {}
        : {
            diagnostics: { ...diagnostics, authorized: true, staleReclaims: 0 } as unknown as Json,
          }),
      started_at: now().toISOString(),
      next_attempt_at: null,
    })
    .eq("id", runId)
    .eq("status", current.status)
    // Every claim bumps attempts, so it doubles as an optimistic version.
    .eq("attempts", current.attempts)
    .select("id");
  if (claimError) throw claimError;
  if (!claimed?.length) return { runId, claimed: false, status: "running", result: null };

  const attempt = current.attempts + 1;
  const maxAttempts = current.max_attempts ?? MAX_AUTOMATIC_ATTEMPTS;
  // Only consecutive failed attempts count toward the retry bound: clicks and
  // sweeps that merely found the job waiting must not use it up.
  const previousStreak = Number(
    (current.diagnostics as { retryStreak?: number } | null)?.retryStreak ?? 0,
  );
  const streak = previousStreak + 1;
  const run = { id: runId, organizationId: input.organizationId };
  let states = (current.step_states ?? {}) as StepStates;
  let currentKey: JobStepKey = "validating";
  let seenChange: string | undefined;
  await addEvent(admin, run, attempt === 1 ? "started" : "resumed", null, {
    attempt,
    trigger: input.trigger,
    checkpoint: lastDoneStep(states),
  });

  const nowIso = () => now().toISOString();
  const onStep = async (key: JobStepKey) => {
    currentKey = key;
    states = beginStep(states, key, nowIso());
    const { data: held, error } = await admin
      .from("provisioning_runs")
      .update({ current_job_step: key, step_states: states as unknown as Json })
      .eq("id", runId)
      .eq("attempts", attempt)
      .select("id");
    if (error) throw error;
    // A newer attempt reclaimed the job: stop here, before the next provider or database step.
    if (!held?.length) throw new Superseded();
    await addEvent(admin, run, "step_started", key, { attempt });
  };

  /** Writes how this attempt ended (shared by the result and the unexpected-error paths). */
  const finish = async (
    kind: "succeeded" | "waiting" | "retry" | "failed",
    f: {
      code: FailureCode | null;
      retryable: boolean | null;
      customerMessage: string | null;
      note: string;
      /** The pipeline state the attempt ended in (absent after an unexpected error). */
      state?: string;
      extra?: Record<string, unknown>;
    },
  ) => {
    if (kind === "succeeded") {
      currentKey = "complete";
      states = endStep(beginStep(states, "complete", nowIso()), "complete", "done", nowIso());
    } else if (states[currentKey]?.status === "running") {
      states = endStep(
        states,
        currentKey,
        kind === "waiting" ? "waiting" : "failed",
        nowIso(),
        f.code ?? undefined,
      );
    }
    const terminal = kind === "succeeded" || kind === "failed";
    const { data: agentRow } = await admin
      .from("agent_configs")
      .select("sarvam_app_id")
      .eq("organization_id", input.organizationId)
      .maybeSingle();
    const { error } = await admin
      .from("provisioning_runs")
      .update({
        status: kind === "retry" ? "pending" : kind,
        ...(f.state ? { current_step: f.state } : {}),
        current_job_step: currentKey,
        step_states: states as unknown as Json,
        last_checkpoint: lastDoneStep(states),
        failure_code: f.code,
        retryable: f.retryable,
        customer_message: f.customerMessage,
        diagnostics: {
          authorized: true,
          attempt,
          maxAttempts,
          retryStreak: kind === "retry" ? streak : 0,
          step: currentKey,
          note: sanitizeDiagnostic(f.note),
          seenChange,
          ...f.extra,
        } as unknown as Json,
        next_attempt_at:
          kind === "retry" ? new Date(now().getTime() + backoffMs(streak)).toISOString() : null,
        // Keep an agent id reported by the operator until the version is registered.
        ...(agentRow?.sarvam_app_id ? { sarvam_agent_id: agentRow.sarvam_app_id } : {}),
        finished_at: terminal ? nowIso() : null,
        // An attempt that got past the error (waiting or done) clears it; the events keep it.
        ...(kind === "failed" || kind === "retry"
          ? { last_error: sanitizeDiagnostic(f.note), last_error_at: nowIso() }
          : { last_error: null, last_error_at: null }),
      })
      .eq("id", runId)
      // A superseded attempt (reclaimed as stale) never overwrites the newer one.
      .eq("attempts", attempt);
    if (error) throw error;
    await addEvent(admin, run, kind === "retry" ? "retry_scheduled" : kind, currentKey, {
      attempt,
      code: f.code,
      retryable: f.retryable,
    });
  };

  let result: ProvisionOrganizationResult;
  try {
    seenChange = (await changeMarks(admin, [input.organizationId])).get(input.organizationId);
    result = await orchestrate(admin, input.organizationId, {
      onStep,
      unattended,
      afterOwnWrite: async () => {
        seenChange = (await changeMarks(admin, [input.organizationId])).get(input.organizationId);
      },
    });
  } catch (err) {
    if (err instanceof Superseded)
      return { runId, claimed: false, status: "running", result: null };
    // An unexpected error ends this attempt (retried with backoff, bounded), never a stuck "running".
    const message = (err as Error).message ?? String(err);
    const retry = streak < maxAttempts;
    await finish(retry ? "retry" : "failed", {
      code: retry ? "INTERNAL_ERROR" : "RETRIES_EXHAUSTED",
      retryable: true,
      customerMessage: retry ? CUSTOMER_RETRYING : CUSTOMER_PROBLEM,
      note: message,
    }).catch((e) =>
      console.error("provisioning_runs:fail_write_failed", runId, (e as Error).message),
    );
    throw err;
  }

  const pipeline = result as Partial<PipelineResult>;
  const outcome = classifyOutcome({
    state: result.state,
    step: currentKey,
    failure: pipeline.failure,
    attempts: streak,
    maxAttempts,
  });
  const failingChecks = (pipeline.verification?.checks ?? []).filter((c) => !c.ok).map((c) => c.id);
  // The inbound number is live; the outbound agent is an internal follow-up.
  if (outcome.kind === "waiting" && result.state.startsWith("waiting_for_outbound")) {
    currentKey = "complete";
    states = endStep(beginStep(states, "complete", nowIso()), "complete", "done", nowIso());
  }
  await finish(
    outcome.kind,
    outcome.kind === "succeeded"
      ? {
          state: result.state,
          code: null,
          retryable: null,
          customerMessage: null,
          note: result.note,
        }
      : {
          state: result.state,
          code: outcome.code,
          retryable:
            outcome.kind === "failed" ? outcome.retryable : outcome.kind === "retry" ? true : null,
          customerMessage: outcome.customerMessage,
          note: result.note,
          extra: { state: result.state, failingChecks },
        },
  );
  const status: ProvisioningRunStatus = outcome.kind === "retry" ? "pending" : outcome.kind;
  // The inbound number is live (with or without the outbound follow-up): tell the customer once.
  if (outcome.kind === "succeeded" || result.state.startsWith("waiting_for_outbound"))
    await notifyVoiceAgentLive(admin, input.organizationId, result.phoneNumberId).catch((e) =>
      console.error("provisioning_runs:notify_failed", runId, (e as Error).message),
    );

  // Fields the pipeline produced that do not depend on the job outcome.
  const { error: saveError } = await admin
    .from("provisioning_runs")
    .update({
      current_step: result.state,
      note: result.note,
      phone_number_id: result.phoneNumberId,
      sarvam_deployment_id: result.deploymentId ?? null,
      ...(pipeline.generatedConfig
        ? {
            generated_agent_config: pipeline.generatedConfig as unknown as Json,
            agent_config_fingerprint: pipeline.generatedConfig.fingerprint,
          }
        : {}),
      ...(pipeline.deploymentVerifiedAt
        ? { deployment_verified_at: pipeline.deploymentVerifiedAt }
        : {}),
      ...(pipeline.verification ? { verification: pipeline.verification as unknown as Json } : {}),
    })
    .eq("id", runId)
    .eq("attempts", attempt);
  if (saveError) throw saveError;

  return { runId, claimed: true, status, result };
}

export interface SweepResult {
  due: number;
  stuck: number;
  /** Jobs left alone because no person has started or retried them under this release. */
  held: number;
  /** Waiting jobs whose prerequisites changed since their last attempt. */
  changed: number;
  processed: number;
  errors: number;
  /** Runs not started this tick because too little time or too few requests were left. */
  deferred: number;
  /** Crashed runs reclaimed MAX_STALE_RECLAIMS times in a row: left for a person's Retry. */
  parked: number;
}

/**
 * The scheduled tick's provisioning sweep (job kind `sweep.provisioning_retry`,
 * every minute from the Worker cron). It never creates a job, and never reads or changes
 * the deployment of a number that has gone live. It touches only jobs a person has started or
 * retried (diagnostics.authorized, written by that claim), and a waiting one only when it has
 * the change mark of its last attempt. Resumes, through runProvisioning's own claim and
 * backoff checks:
 *   1. jobs whose automatic retry is due (pending + next_attempt_at <= now);
 *   2. jobs stuck "running" past the stale window (a crashed attempt), at most
 *      MAX_STALE_RECLAIMS times in a row; then they wait for a person's Retry;
 *   3. customer-started jobs in ANY waiting state whose prerequisites (WAITED_ON; business
 *      setup too while it waits for onboarding) CHANGED since the job last ran, so every
 *      person's step continues the job by itself. A job that has already re-run on the current
 *      state is left alone: re-running it every minute would change nothing and only grow the
 *      event trail.
 * Bounded per tick (maxRuns claimed runs, budgetMs; no attempt starts with less than
 * MIN_ATTEMPT_MS before options.deadline or fewer than MIN_ATTEMPT_SUBREQUESTS requests left);
 * the rest take their turn in later ticks.
 */
export async function sweepProvisioningRetries(
  admin: Admin,
  options: {
    now?: Date;
    maxRuns?: number;
    budgetMs?: number;
    /** When the surrounding job is cut off (epoch ms): no attempt starts too close to it. */
    deadline?: number;
    /** Outgoing requests this Worker invocation may still make: no attempt starts without enough. */
    subrequestsLeft?: () => number;
    clock?: () => number;
    run?: (admin: Admin, input: RunProvisioningInput) => Promise<RunProvisioningResult>;
  } = {},
): Promise<SweepResult> {
  const clock = options.clock ?? Date.now;
  const now = options.now ?? new Date();
  const run = options.run ?? ((a, i) => runProvisioning(a, i));
  // Every candidate is read (no fixed window that a job could stay outside of).
  // shortcut: a full scan each minute; with thousands of waiting jobs, mark changed jobs instead.
  const [allDue, allStuck, allWaiting] = await Promise.all([
    allRows((from, to) =>
      admin
        .from("provisioning_runs")
        .select("id, organization_id, trigger, diagnostics")
        .eq("status", "pending")
        .lte("next_attempt_at", now.toISOString())
        .order("next_attempt_at", { ascending: true })
        .order("id")
        .range(from, to),
    ),
    allRows((from, to) =>
      admin
        .from("provisioning_runs")
        .select("id, organization_id, trigger, diagnostics")
        .eq("status", "running")
        .lt("updated_at", new Date(now.getTime() - STALE_RUNNING_MS).toISOString())
        .order("id")
        .range(from, to),
    ),
    allRows((from, to) =>
      admin
        .from("provisioning_runs")
        .select("id, organization_id, trigger, current_step, diagnostics")
        .eq("status", "waiting")
        // The customer's own activation click, or their verified setup-fee payment
        // (payment-provisioning.server.ts), authorizes going live automatically.
        .in("trigger", ["customer_activate", "setup_fee"])
        .order("id")
        .range(from, to),
    ),
  ]);

  const authorized = (r: { diagnostics: unknown }) =>
    (r.diagnostics as { authorized?: unknown } | null)?.authorized === true;
  const seenChange = (r: { diagnostics: unknown }) =>
    (r.diagnostics as { seenChange?: unknown } | null)?.seenChange;
  const due = allDue.filter(authorized);
  const staleReclaims = (r: { diagnostics: unknown }) =>
    Number((r.diagnostics as { staleReclaims?: unknown } | null)?.staleReclaims ?? 0);
  const stuckAuthorized = allStuck.filter(authorized);
  const stuck = stuckAuthorized.filter((r) => staleReclaims(r) < MAX_STALE_RECLAIMS);
  const parked = stuckAuthorized.length - stuck.length;
  if (parked)
    console.warn("provisioning_sweep:stale_parked", {
      runs: stuckAuthorized.filter((r) => staleReclaims(r) >= MAX_STALE_RECLAIMS).map((r) => r.id),
      reclaims: MAX_STALE_RECLAIMS,
    });
  // Without the mark of its last attempt nothing can be called "new", so it is not run.
  const waiting = allWaiting.filter((w) => authorized(w) && typeof seenChange(w) === "string");
  const held =
    allDue.length +
    allStuck.length +
    allWaiting.length -
    due.length -
    stuckAuthorized.length -
    waiting.length;

  let changed: typeof waiting = [];
  if (waiting.length) {
    const onboarding = (w: (typeof waiting)[number]) => w.current_step === "waiting_for_onboarding";
    const marks = await changeMarks(
      admin,
      waiting.map((w) => w.organization_id),
      waiting.filter(onboarding).map((w) => w.organization_id),
    );
    changed = waiting.filter((w) => {
      const mark = marks.get(w.organization_id)!;
      const seen = seenChange(w) as string;
      // Only a change since the job's last attempt is news; otherwise it would wait again.
      return onboarding(w) ? mark !== seen : mark.split("#")[0] !== seen.split("#")[0];
    });
  }

  // Fairness: each tick starts one place further along every list, and the lists take turns,
  // so jobs that keep failing (or a flood of one kind) cannot hold the others back.
  const tick = Math.floor(now.getTime() / 60_000);
  const lists = [due, stuck, changed].map((list) => {
    const at = list.length ? tick % list.length : 0;
    return [...list.slice(at), ...list.slice(0, at)];
  });
  const turns = Array.from({ length: Math.max(0, ...lists.map((l) => l.length)) }, (_, i) =>
    lists.flatMap((l) => l.slice(i, i + 1)),
  ).flat();
  const seen = new Set<string>();
  const queue = turns.filter((r) => !seen.has(r.organization_id) && seen.add(r.organization_id));
  const maxRuns = options.maxRuns ?? 3;
  const deadline = clock() + (options.budgetMs ?? 15_000);
  let processed = 0;
  let errors = 0;
  let deferred = 0;
  // Only claimed runs use up the tick's slots; a failing job does not block the next one.
  for (const r of queue) {
    if (processed >= maxRuns || errors >= maxRuns * 3 || clock() > deadline) break;
    // An attempt cut off mid-step (job timeout, or the Worker's per-invocation request cap)
    // stays "running" until the stale window and cannot even record why: start none that
    // could not finish. The job is left exactly as it is for a later tick.
    const outOfTime = options.deadline !== undefined && options.deadline - clock() < MIN_ATTEMPT_MS;
    const left = options.subrequestsLeft?.() ?? Infinity;
    if (outOfTime || left < MIN_ATTEMPT_SUBREQUESTS) {
      deferred = queue.length - queue.indexOf(r);
      console.warn("provisioning_sweep:deferred", {
        runs: deferred,
        reason: outOfTime ? "job time" : "worker subrequest limit",
        subrequestsLeft: left,
        needed: MIN_ATTEMPT_SUBREQUESTS,
      });
      break;
    }
    try {
      const out = await run(admin, {
        organizationId: r.organization_id,
        trigger: r.trigger as ProvisioningTrigger,
        onlyRunId: r.id,
      });
      if (out.claimed) processed++;
    } catch (err) {
      errors++;
      console.error("provisioning_sweep:run_failed", (err as Error).message);
    }
  }
  return {
    due: due.length,
    stuck: stuck.length,
    held,
    changed: changed.length,
    processed,
    errors,
    deferred,
    parked,
  };
}
