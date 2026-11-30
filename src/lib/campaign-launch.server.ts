import { assertNotProtected } from "./protected-customers.ts";
import {
  evaluateCampaignLaunchReadiness,
  type LaunchCheck,
  type ReadinessDeps,
} from "./campaign-launch-readiness.server.ts";

/** The conditions that can be withdrawn at any moment, read once more. Fails closed. */
async function lateBlocker(
  deps: ReadinessDeps,
  orgId: string,
  numberId: string,
): Promise<LaunchCheck | null> {
  const blocked = (key: LaunchCheck["key"], label: string, detail: string) => ({
    key,
    label,
    ok: false,
    detail,
  });
  try {
    if (deps.killSwitchOn())
      return blocked(
        "kill_switch",
        "Outbound calling is on for the platform",
        "Outbound calling was switched off for the whole platform.",
      );
    if (await deps.emergencyStopActive())
      return blocked("emergency_stop", "No emergency stop", "ClickAI's emergency stop is engaged.");
    const gate = await deps.numberGate(orgId, numberId);
    return gate.allowed
      ? null
      : blocked(
          "caller_number",
          "Caller number can call out",
          gate.reason ?? "This number cannot make outbound calls.",
        );
  } catch {
    return blocked(
      "caller_number",
      "Caller number can call out",
      "ClickAI could not check the campaign again, so it was paused. Try again.",
    );
  }
}

export type LaunchResult =
  { ok: true; status: "running"; alreadyRunning: boolean } | { ok: false; blockers: LaunchCheck[] };

/**
 * The launch itself, for one campaign of `orgId` (the caller is already
 * authorized as an owner or admin). Runs every readiness check; refuses with
 * all failing checks, or moves the campaign to running with one conditional
 * update (a cancel or a concurrent launch that landed meanwhile wins). The stops
 * and the number gate are read again after that write: a closure or stop that
 * landed meanwhile pauses the campaign again. Every attempt is audited; an audit
 * failure never changes the result.
 */
export async function launchCampaignFor(
  deps: ReadinessDeps,
  orgId: string,
  userId: string,
  campaignId: string,
): Promise<LaunchResult> {
  assertNotProtected(orgId, "launching a campaign");
  const { db } = deps;
  const readiness = await evaluateCampaignLaunchReadiness(deps, orgId, campaignId);
  if (!readiness) throw new Error("Campaign not found.");
  // A repeated launch (double click, retry after a lost response) is not an error.
  if (readiness.status === "running") return { ok: true, status: "running", alreadyRunning: true };

  const audit = async (action: string, value: unknown) => {
    try {
      await db.from("audit_logs").insert({
        admin_user_id: userId,
        action,
        entity_type: "campaign",
        entity_id: campaignId,
        organization_id: orgId,
        new_value: value as never,
        reason: "customer self-service action",
      });
    } catch (err) {
      console.error("campaign_launch:audit_write_failed", (err as Error).message);
    }
  };

  const blockers = readiness.checks.filter((c) => !c.ok);
  if (blockers.length > 0) {
    await audit("CAMPAIGN_LAUNCH_BLOCKED", { blockers: blockers.map((b) => b.key) });
    return { ok: false, blockers };
  }

  const { data: launched, error } = await db
    .from("campaigns")
    .update({ status: "running", launched_at: new Date().toISOString() })
    .eq("id", campaignId)
    .eq("organization_id", orgId)
    .in("status", ["draft", "scheduled", "paused"])
    .select("id");
  if (error) throw error;
  if (!launched?.length) {
    const { data: now } = await db
      .from("campaigns")
      .select("status")
      .eq("id", campaignId)
      .maybeSingle();
    if (now?.status === "running") return { ok: true, status: "running", alreadyRunning: true };
    throw new Error("The campaign changed status; reload and try again.");
  }
  // A closure or stop saved between the checks and the write: never left running.
  const late = await lateBlocker(deps, orgId, readiness.callerNumber!.id);
  if (late) {
    const { error: pauseError } = await db
      .from("campaigns")
      .update({ status: "paused", paused_at: new Date().toISOString() })
      .eq("id", campaignId)
      .eq("status", "running");
    await audit("CAMPAIGN_LAUNCH_BLOCKED", {
      blockers: [late.key],
      after_start: true,
      paused: !pauseError,
    });
    if (pauseError)
      throw new Error(`${late.detail} The campaign could not be paused again: pause it now.`);
    return { ok: false, blockers: [late] };
  }
  await audit("CAMPAIGN_LAUNCHED", {
    from: readiness.status,
    callerNumberId: readiness.callerNumber?.id,
  });
  return { ok: true, status: "running", alreadyRunning: false };
}
