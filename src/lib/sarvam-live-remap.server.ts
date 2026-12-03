import { assertNotProtected } from "./protected-customers.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  deploymentVerificationChecks,
  isIdentityFailure,
  type DeploymentView,
  type VerificationCheck,
} from "./provisioning-pipeline.server.ts";
import { applySarvamAgentMapping } from "./sarvam-agent-registration.server.ts";
import { withDeploymentLock, type DeploymentLock } from "./sarvam-deployment-lock.server.ts";
import {
  recoveryMarkerOf,
  saveRecoveryMarker,
  type RecoveryMarker,
} from "./sarvam-webhook-rotation.server.ts";
import { answerBlocker, resumeGuarded, ResumeRevoked } from "./sarvam-resume-guard.server.ts";

/**
 * Re-verification for a customer whose Sarvam number is ALREADY LIVE
 * (Phase 5 fix). Changing a live customer's Sarvam agent version must not
 * cut their business data, and must never record an unverified mapping:
 *
 *   1. read the deployment and check it still matches the current mapping
 *      (deployment id, agent, number, ClickAI record);
 *   2. move the deployment to the new version of the SAME agent (documented
 *      PATCH app_version; paused/active state kept);
 *   3. read it back and verify deployment id, agent, NEW version, number,
 *      active status and webhook;
 *   4. only then save the new mapping AND the new verified fields.
 *
 * If step 2 or 3 fails, the Sarvam deployment is put back on the old
 * version, resumed if the move left it paused, and read back: when the old
 * mapping is confirmed the existing verification is kept (business data
 * keeps flowing); when it cannot be confirmed the verified fields are
 * cleared (fail closed) and a person must look.
 *
 * A recovery marker is on record before the deployment is paused and is
 * cleared only once Sarvam confirms it active. If the resume keeps failing
 * the outcome is recovery_required (old verification kept); the next call, or
 * "Resume deployment", puts the line back. A number switched off meanwhile is
 * not resumed.
 *
 * ClickAI's mapping only changes after step 3 passes. No onboarding,
 * voice settings or new-customer steps are required; nothing here creates,
 * pauses for longer than an edit, or activates anything.
 *
 * Calling it with the current agent and version is a plain re-verification:
 * it refreshes the verified fields on success, and writes to Sarvam only to
 * undo a pause that is on record.
 */

type Admin = SupabaseClient<Database>;

export interface LiveRemapDeps {
  getDeployment: (deploymentId: string) => Promise<DeploymentView>;
  /** Same agent, other committed version; keeps paused/active (setDeploymentAppVersion). */
  setDeploymentAppVersion: (deploymentId: string, appVersion: number) => Promise<void>;
  /** Resumes a deployment the move left paused; pauses it again if it must not answer. */
  setDeploymentStatus: (deploymentId: string, action: "pause" | "resume") => Promise<unknown>;
  masterAgentAppId: string | null;
  now: () => Date;
}

export interface LiveNumber {
  id: string;
  e164: string;
  organizationId: string;
  deploymentId: string;
}

export type LiveRemapOutcome =
  /** Verified; mapping and verified fields saved. */
  | "verified"
  /** Failed; Sarvam is back on (or never left) the old version, confirmed; old verification kept. */
  | "rolled_back"
  /** Failed; on the old version but still paused. Old verification kept, recovery on record. */
  | "recovery_required"
  /** Failed and the old mapping could not be confirmed: verified fields cleared, business data blocked. */
  | "blocked";

export interface LiveRemapResult {
  outcome: LiveRemapOutcome;
  detail: string;
  checks: VerificationCheck[];
}

export async function defaultLiveRemapDeps(): Promise<LiveRemapDeps> {
  const [telephony, sarvam, { setDeploymentAppVersion }, { masterAgentAppId }] = await Promise.all([
    import("./telephony.server.ts"),
    import("./telephony/sarvam-provider.server.ts"),
    import("./sarvam-inbound-deployment.server.ts"),
    import("./sarvam-agent-registration.server.ts"),
  ]);
  const adapter = () => {
    const a = telephony.getTelephonyAdapter("sarvam");
    if (!a || !(a instanceof sarvam.SarvamTelephonyAdapter))
      throw new Error("Sarvam is not connected.");
    return a;
  };
  return {
    getDeployment: async (id) => adapter().getDeployment(id),
    setDeploymentAppVersion: async (id, v) => setDeploymentAppVersion(adapter(), id, v),
    setDeploymentStatus: async (id, action) => adapter().setDeploymentStatus(id, action),
    masterAgentAppId: masterAgentAppId(),
    now: () => new Date(),
  };
}

/**
 * The customer's one live Sarvam number for this agent, or null when the
 * customer is not live (not ACTIVE, inbound off, no deployment). Throws when
 * the customer has more than one Sarvam number: that needs a person.
 */
export async function findLiveNumber(
  admin: Admin,
  organizationId: string,
  agentConfigId: string,
): Promise<LiveNumber | null> {
  const { data, error } = await admin
    .from("phone_numbers")
    .select(
      "id, e164, status, provider, organization_id, agent_config_id, inbound_enabled, provider_deployment_id",
    )
    .eq("organization_id", organizationId)
    .eq("provider", "sarvam");
  if (error) throw error;
  const numbers = (data ?? []).filter(
    (n) => n.status !== "released" && n.organization_id === organizationId,
  );
  const live = numbers.filter(
    (n) =>
      n.status === "active" &&
      n.inbound_enabled &&
      n.provider_deployment_id &&
      n.agent_config_id === agentConfigId,
  );
  if (live.length === 0) return null;
  if (numbers.length > 1)
    throw new Error(
      "This live customer has more than one Sarvam number; ClickAI supports one per customer. Resolve the extra numbers by hand first.",
    );
  const n = live[0]!;
  return {
    id: n.id,
    e164: n.e164,
    organizationId,
    deploymentId: n.provider_deployment_id!,
  };
}

interface LiveRemapInput {
  organizationId: string;
  agentConfigId: string;
  number: LiveNumber;
  appId: string;
  appVersion: number;
}

export async function remapLiveAgent(
  admin: Admin,
  input: LiveRemapInput,
  deps: LiveRemapDeps,
): Promise<LiveRemapResult> {
  assertNotProtected(input.organizationId, "moving the live agent to another version");
  try {
    return await withDeploymentLock(admin, [input.number.id], async (lock) => {
      let unsettled = false;
      const result = await remapUnderLock(admin, input, deps, lock, () => (unsettled = true));
      return unsettled
        ? {
            ...result,
            detail: `${result.detail} ClickAI could not clear its recovery record: run "Resume deployment" to confirm and clear it.`,
          }
        : result;
    });
  } catch (err) {
    if (!(err instanceof ResumeRevoked)) throw err;
    // Paused because of a pause or closure: nothing more is moved or called verified.
    return { outcome: "recovery_required", detail: err.message, checks: [] };
  }
}

async function remapUnderLock(
  admin: Admin,
  input: LiveRemapInput,
  deps: LiveRemapDeps,
  lock: DeploymentLock,
  onUnsettled: () => void,
): Promise<LiveRemapResult> {
  const { number } = input;
  const appId = input.appId.trim();
  const { data: agent, error: agentError } = await admin
    .from("agent_configs")
    .select("id, organization_id, sarvam_app_id, sarvam_app_version")
    .eq("id", input.agentConfigId)
    .maybeSingle();
  if (agentError) throw agentError;
  if (!agent || agent.organization_id !== input.organizationId)
    throw new Error("That agent does not belong to this customer.");
  if (!agent.sarvam_app_id || !agent.sarvam_app_version)
    throw new Error("This live customer's agent has no Sarvam mapping to start from.");
  if (deps.masterAgentAppId && appId === deps.masterAgentAppId)
    throw new Error(
      "That is the universal master agent. Register the customer's own copy of it instead.",
    );
  // Sarvam cannot repoint a deployment to another agent (app_id is not updatable).
  if (appId !== agent.sarvam_app_id)
    throw new Error(
      `A live customer can only move to another version of its own Sarvam agent (${agent.sarvam_app_id}). A different agent needs a new deployment, set up by hand; nothing was changed.`,
    );
  const oldVersion = agent.sarvam_app_version;
  const newVersion = input.appVersion;

  const mapped = {
    provider_deployment_id: number.deploymentId,
    organization_id: number.organizationId,
  };
  const checksFor = (d: DeploymentView, version: number) =>
    deploymentVerificationChecks(
      d,
      {
        deploymentId: number.deploymentId,
        appId,
        appVersion: version,
        e164: number.e164,
        organizationId: input.organizationId,
        wantActive: true,
      },
      mapped,
    );
  const failed = (checks: VerificationCheck[]) =>
    checks
      .filter((c) => !c.ok)
      .map((c) => c.detail)
      .join("; ");

  const saveVerified = async (version: number) => {
    const { data, error } = await admin
      .from("phone_numbers")
      .update({
        verified_deployment_id: number.deploymentId,
        verified_sarvam_app_id: appId,
        verified_sarvam_app_version: version,
        deployment_verified_at: deps.now().toISOString(),
      })
      .eq("id", number.id)
      .eq("organization_id", input.organizationId)
      .eq("provider_deployment_id", number.deploymentId)
      .eq("status", "active")
      .select("id");
    if (error) throw error;
    if (!data?.length)
      throw new Error("The number changed while it was being verified; run it again.");
  };
  const clearVerified = async () => {
    const { error } = await admin
      .from("phone_numbers")
      .update({
        verified_deployment_id: null,
        verified_sarvam_app_id: null,
        verified_sarvam_app_version: null,
        deployment_verified_at: null,
      })
      .eq("id", number.id)
      .eq("organization_id", input.organizationId);
    if (error) throw error;
  };
  const read = async (): Promise<DeploymentView | null> => {
    try {
      return await deps.getDeployment(number.deploymentId);
    } catch {
      return null;
    }
  };

  const owe = (state: RecoveryMarker["state"]) =>
    saveRecoveryMarker(admin, [number.id], number.deploymentId, {
      deploymentId: number.deploymentId,
      originalStatus: "active",
      appId,
      appVersion: oldVersion,
      state,
      recordedAt: deps.now().toISOString(),
    });
  const settle = async () => {
    const cleared = await saveRecoveryMarker(admin, [number.id], number.deploymentId, null).catch(
      () => false,
    );
    if (!cleared) {
      console.error("sarvam_deployment:recovery_clear_failed", number.deploymentId);
      onUnsettled();
    }
  };
  /** Why this deployment may not be (re)started now, or null. */
  const blockedFor = (d: DeploymentView) =>
    answerBlocker(admin, {
      organizationId: input.organizationId,
      deploymentId: number.deploymentId,
      phoneNumbers: d.phoneNumbers,
    });
  /** Runs something that resumes the deployment, re-checking that it may answer. */
  const guarded = (phoneNumbers: string[], work: () => Promise<unknown>) =>
    resumeGuarded(
      admin,
      lock,
      {
        organizationId: input.organizationId,
        deploymentId: number.deploymentId,
        phoneNumbers,
        adapter: deps,
      },
      work,
    );
  /** A version edit resumes the deployment itself when it found it active. */
  const setVersion = async (version: number) => {
    const found = await read();
    const edit = () => deps.setDeploymentAppVersion(number.deploymentId, version);
    if (found && found.status !== "active") return edit();
    await guarded(found?.phoneNumbers ?? [number.e164], edit);
  };
  /** Resumes what ClickAI itself paused, unless a person has switched the number off since. */
  const resume = async () => {
    const { data, error } = await admin
      .from("phone_numbers")
      .select("status, inbound_enabled, organization_id")
      .eq("id", number.id)
      .maybeSingle();
    if (error) throw error;
    if (data?.status !== "active" || !data.inbound_enabled) return;
    if (data.organization_id !== input.organizationId) return;
    const current = await read();
    if (!current || (await blockedFor(current))) return;
    try {
      await lock.confirm();
      await guarded(current.phoneNumbers, () =>
        deps.setDeploymentStatus(number.deploymentId, "resume"),
      );
    } catch (err) {
      if (err instanceof ResumeRevoked) throw err;
      // The read after it decides.
    }
  };
  /** Back to the verified version (editable only while paused). */
  const moveBack = async () => {
    try {
      await lock.confirm();
      await setVersion(oldVersion);
    } catch (err) {
      if (err instanceof ResumeRevoked) throw err;
      // Confirmed (or not) by the read after it.
    }
  };
  const stillPaused = (why: string, checks: VerificationCheck[]): LiveRemapResult => ({
    outcome: "recovery_required",
    detail: `${why}. Deployment ${number.deploymentId} is on v${oldVersion} but paused and could not be resumed: calls are not answered. The existing verification is kept. Run "Resume deployment" or "Re-verify live deployment".`,
    checks,
  });

  // 1. Before changing anything, the deployment must match the current mapping.
  let before = await read();
  if (!before)
    throw new Error(
      `Could not read deployment ${number.deploymentId} from Sarvam; nothing was changed and the existing verification is kept.`,
    );
  const { data: row, error: rowError } = await admin
    .from("phone_numbers")
    .select("metadata")
    .eq("id", number.id)
    .maybeSingle();
  if (rowError) throw rowError;
  const marker = recoveryMarkerOf(row?.metadata);
  const owed = marker?.deploymentId === number.deploymentId && marker.originalStatus === "active";
  // An earlier change paused this deployment and never confirmed it back: first put it back,
  // on the verified version and answering, then do what was asked.
  if (
    owed &&
    before.status === "paused" &&
    !checksFor(before, oldVersion).some(
      (c) => !c.ok && !["status", "version", "webhook"].includes(c.id),
    )
  ) {
    if (before.appVersion !== oldVersion) await moveBack();
    if ((await read())?.appVersion === oldVersion) await resume();
    before = (await read()) ?? before;
    if (before.status !== "active") {
      const checks = checksFor(before, oldVersion);
      await owe("recovery_required");
      if (!isIdentityFailure(checks))
        return stillPaused("An earlier change is still not undone", checks);
      await clearVerified();
      return {
        outcome: "blocked",
        detail: `Deployment ${number.deploymentId} was left paused by an earlier change and could not be put back (${failed(checks)}). Business data is blocked; run "Re-verify live deployment" to try again.`,
        checks,
      };
    }
  }
  if (owed && before.status === "active") await settle();
  const beforeChecks = checksFor(before, oldVersion);
  /** ClickAI's mapping, saved only once Sarvam is confirmed on the version. */
  const saveMapping = () =>
    applySarvamAgentMapping(admin, {
      agentConfigId: input.agentConfigId,
      organizationId: input.organizationId,
      sarvamAppId: appId,
      sarvamAppVersion: newVersion,
      masterAgentAppId: deps.masterAgentAppId,
      verifiedWithSarvam: true,
    });
  // Paused by a person (no recovery of ClickAI's own owed): it STAYS paused. Verified as paused,
  // moved while paused if asked (Sarvam edits a paused deployment's version), then recorded.
  if (before.status === "paused" && !owed) {
    const pausedChecks = (d: DeploymentView, version: number) =>
      deploymentVerificationChecks(
        d,
        {
          deploymentId: number.deploymentId,
          appId,
          appVersion: version,
          e164: number.e164,
          organizationId: input.organizationId,
          wantActive: false,
        },
        mapped,
      );
    let now: DeploymentView | null = before;
    if (before.appVersion !== newVersion) {
      const onOld = pausedChecks(before, oldVersion);
      if (onOld.some((c) => !c.ok)) {
        if (!isIdentityFailure(onOld))
          return {
            outcome: "rolled_back",
            detail: `Not verified: ${failed(onOld)}. Nothing was changed; the existing verification is kept.`,
            checks: onOld,
          };
        await clearVerified();
        return {
          outcome: "blocked",
          detail: `Deployment ${number.deploymentId} no longer matches this customer's mapping (${failed(onOld)}). Business data is blocked until it is fixed by hand and re-verified.`,
          checks: onOld,
        };
      }
      try {
        await lock.confirm();
        await setVersion(newVersion);
      } catch {
        // The read after it decides.
      }
      now = await read();
    }
    const checks = now ? pausedChecks(now, newVersion) : [];
    if (now && checks.every((c) => c.ok)) {
      if (newVersion !== oldVersion) await saveMapping();
      await saveVerified(newVersion);
      return {
        outcome: "verified",
        detail: `${number.e164} is on ${appId} v${newVersion}, verified with Sarvam while ${now.status}; ClickAI did not resume it. Use "Resume deployment" when it should answer.`,
        checks,
      };
    }
    // Not verified: back to the verified version, still paused.
    if (now?.appVersion !== oldVersion) {
      try {
        await lock.confirm();
        await setVersion(oldVersion);
      } catch {
        // Confirmed (or not) by the read after it.
      }
    }
    const back = await read();
    const backChecks = back ? pausedChecks(back, oldVersion) : [];
    if (back && backChecks.every((c) => c.ok))
      return {
        outcome: "rolled_back",
        detail: `Not verified on v${newVersion}: ${failed(checks) || "deployment unreadable"}. It is back on v${oldVersion}, still paused; the existing verification is kept.`,
        checks,
      };
    await clearVerified();
    return {
      outcome: "blocked",
      detail: `Deployment ${number.deploymentId} could not be confirmed on v${newVersion} or back on v${oldVersion}. Business data is blocked until it is fixed by hand and re-verified.`,
      checks: backChecks.length ? backChecks : checks,
    };
  }
  // An earlier attempt may have moved Sarvam and stopped before saving: finish it.
  const alreadyMoved = checksFor(before, newVersion);
  if (newVersion !== oldVersion && alreadyMoved.every((c) => c.ok)) {
    await saveMapping();
    await saveVerified(newVersion);
    return {
      outcome: "verified",
      detail: `${number.e164} already runs ${appId} v${newVersion}, verified with Sarvam.`,
      checks: alreadyMoved,
    };
  }
  if (isIdentityFailure(beforeChecks)) {
    // The saved verification no longer describes reality: never keep it.
    await clearVerified();
    return {
      outcome: "blocked",
      detail: `Deployment ${number.deploymentId} no longer matches this customer's mapping (${failed(beforeChecks)}). Business data is blocked until it is fixed by hand and re-verified.`,
      checks: beforeChecks,
    };
  }

  // Not active, or no result webhook: change nothing until a person looks.
  if (beforeChecks.some((c) => !c.ok))
    return {
      outcome: "rolled_back",
      detail: `Not verified: ${failed(beforeChecks)}. Nothing was changed; the existing verification is kept.`,
      checks: beforeChecks,
    };

  // Plain re-verification (same version): refresh on success, nothing more to write.
  if (newVersion === oldVersion) {
    await saveVerified(oldVersion);
    return {
      outcome: "verified",
      detail: `${number.e164} re-verified on ${appId} v${oldVersion}.`,
      checks: beforeChecks,
    };
  }

  // The move pauses and resumes: refused where a resume would be.
  const blocked = await blockedFor(before);
  if (blocked)
    return {
      outcome: "rolled_back",
      detail: `Nothing was paused or changed: ${blocked}.`,
      checks: beforeChecks,
    };

  // 2 + 3. Move Sarvam to the new version, read back and verify. The recovery owed is on
  // record before anything is paused.
  if (!(await owe("in_progress")))
    return {
      outcome: "rolled_back",
      detail: "Could not record the recovery marker, so nothing was paused or changed. Retry.",
      checks: beforeChecks,
    };
  let changeError: string | null = null;
  try {
    await lock.confirm();
    await setVersion(newVersion);
  } catch (err) {
    if (err instanceof ResumeRevoked) throw err;
    changeError = (err as Error).message;
  }
  const after = await read();
  const afterChecks = after ? checksFor(after, newVersion) : [];
  if (after && afterChecks.every((c) => c.ok)) {
    // 4. Only now: ClickAI's mapping and the verified fields.
    await saveMapping();
    await saveVerified(newVersion);
    await settle();
    return {
      outcome: "verified",
      detail: `${number.e164} now runs ${appId} v${newVersion}, verified with Sarvam.`,
      checks: afterChecks,
    };
  }
  const why =
    changeError ?? (after ? failed(afterChecks) : "the deployment could not be read back");

  // Roll back: put Sarvam back on the old version unless it never left it.
  if (!after || after.appVersion !== oldVersion) await moveBack();
  let back = await read();
  // The move paused it: never leave it that way when it is confirmed on the verified version.
  if (back && back.status !== "active" && !isIdentityFailure(checksFor(back, oldVersion))) {
    await resume();
    back = await read();
  }
  const backChecks = back ? checksFor(back, oldVersion) : [];
  if (back?.status === "active") await settle();
  else await owe("recovery_required");
  if (back && backChecks.every((c) => c.ok)) {
    await saveVerified(oldVersion);
    return {
      outcome: "rolled_back",
      detail: `Moving to v${newVersion} was not verified (${why}). Sarvam is confirmed back on v${oldVersion}; the mapping and existing verification are kept.`,
      checks: afterChecks,
    };
  }
  if (back && back.status !== "active" && !isIdentityFailure(backChecks))
    return stillPaused(`Moving to v${newVersion} was not verified (${why})`, backChecks);
  await clearVerified();
  return {
    outcome: "blocked",
    detail: `Moving to v${newVersion} was not verified (${why}) and the old v${oldVersion} could not be confirmed${back ? ` (${failed(backChecks)})` : " (Sarvam could not be read)"}. Business data is blocked until a person checks the deployment and re-verifies.`,
    checks: backChecks,
  };
}
