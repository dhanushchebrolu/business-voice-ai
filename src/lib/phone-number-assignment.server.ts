import { assertNotProtected } from "./protected-customers.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { normalizeCustomerPhone } from "./phone-number.ts";
import { withDeploymentLock, type DeploymentLock } from "./sarvam-deployment-lock.server.ts";
import {
  answerBlocker,
  closedCustomerReason,
  holdRevisions,
  resumeGuarded,
  ResumeRevoked,
  saveLineState,
  type ResumedLine,
} from "./sarvam-resume-guard.server.ts";
import {
  alertRevision,
  holdOf,
  holdRevision,
  type AdminHold,
  type LineOperation,
} from "./number-line-state.ts";
import { recoveryMarkerOf, saveRecoveryMarker } from "./sarvam-webhook-rotation.server.ts";
import { stopCustomerSarvamCampaigns } from "./sarvam-outbound-mode.server.ts";
import { TelephonyAdapterError } from "./telephony/adapter.ts";
import { getTelephonyAdapter } from "./telephony.server.ts";
import { SarvamTelephonyAdapter } from "./telephony/sarvam-provider.server.ts";

/**
 * Number-to-customer assignment rules shared by the admin number actions
 * (telephony-admin.functions.ts). Callers own authorization.
 *
 * The database already guarantees one ACTIVE row per e164 and one UNCLAIMED
 * (pool) row per e164; these checks also cover the states in between
 * (provisioning, suspended), where the indexes alone would let one number sit
 * with two customers at once.
 */

export const NUMBER_HELD_MESSAGE =
  "This number is already assigned to another customer. Release it there first.";
export const NUMBER_OWNER_CHANGED_MESSAGE =
  "This number now belongs to someone else than the screen showed. Reload and check before trying again.";
export const NUMBER_UNASSIGNED_MESSAGE =
  "This number is not assigned to a customer. Assign it first; nothing was changed.";
export const NUMBER_ON_HOLD_MESSAGE =
  "This number is on an admin pause. Resume it, or use Remove hold, first; nothing was changed.";
export const NUMBER_CHANGED_MESSAGE =
  "The number changed while this was being done, so ClickAI did not change it. Reload and try again.";

type Admin = SupabaseClient<Database>;

function sarvam() {
  const adapter = getTelephonyAdapter("sarvam");
  return adapter instanceof SarvamTelephonyAdapter ? adapter : null;
}

/**
 * One number, read under its deployment lock, and only while it still belongs to the owner the
 * caller saw (null: the pool). The lock is the one provisioning, sync and activation take.
 */
async function withOwnedNumber<T>(
  supabaseAdmin: Admin,
  numberId: string,
  expectedOrgId: string | null,
  work: (number: OwnedNumber, lock: DeploymentLock) => Promise<T>,
): Promise<T> {
  return withDeploymentLock(supabaseAdmin, [numberId], async (lock) => {
    const number = await readNumber(supabaseAdmin, numberId);
    if ((number.organization_id ?? null) !== expectedOrgId)
      throw new Error(NUMBER_OWNER_CHANGED_MESSAGE);
    return work(number, lock);
  });
}

async function readNumber(supabaseAdmin: Admin, numberId: string) {
  const { data, error } = await supabaseAdmin
    .from("phone_numbers")
    .select(
      "id, e164, provider, provider_number_id, status, organization_id, inbound_enabled, outbound_enabled, provider_deployment_id, verified_deployment_id, metadata",
    )
    .eq("id", numberId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Number not found");
  return data;
}
type OwnedNumber = Awaited<ReturnType<typeof readNumber>>;

const canonical = (n: string) => normalizeCustomerPhone(n, null) ?? n;

/**
 * The Sarvam deployments that can still answer this number: those ClickAI has on record for it
 * (including one owed a recovery) and any Sarvam lists for it. Only "paused" or gone counts as
 * silent. Reads only, and fails closed: if Sarvam cannot be asked, this throws.
 */
async function answeringDeployments(number: OwnedNumber) {
  const recorded = [
    number.provider_deployment_id,
    number.verified_deployment_id,
    recoveryMarkerOf(number.metadata)?.deploymentId,
  ].filter((id): id is string => Boolean(id));
  if (number.provider.toLowerCase() !== "sarvam" && !recorded.length) return [];
  const unconfirmed = (why: string) =>
    new Error(
      `Sarvam could not confirm that ${number.e164} has stopped answering (${why}), so the number was not changed.`,
    );
  const adapter = sarvam();
  if (!adapter) throw unconfirmed("Sarvam is not connected");
  const target = canonical(number.e164);
  // Listed first: a deployment Sarvam does not have is believed only once the lookup works.
  const listed = (
    await adapter.listDeployments(number.e164).catch((err: Error) => {
      throw unconfirmed(err.message);
    })
  )
    .filter((d) => !d.phoneNumbers.length || d.phoneNumbers.some((p) => canonical(p) === target))
    .map((d) => d.deploymentId);
  const answering: { deploymentId: string; numbers: string[] }[] = [];
  for (const deploymentId of new Set([...recorded, ...listed])) {
    const seen = await adapter.getDeployment(deploymentId).catch((err: Error) => {
      const gone = err instanceof TelephonyAdapterError && err.status === 404;
      if (gone && !listed.includes(deploymentId)) return null;
      throw unconfirmed(err.message);
    });
    if (!seen) continue;
    const numbers = seen.phoneNumbers.map(canonical);
    if (numbers.length && !numbers.includes(target)) continue; // answers other numbers only
    if (seen.status === "paused") continue;
    answering.push({ deploymentId, numbers });
  }
  return answering;
}

/** A recovery owed on a deployment that is now silent must never resume it later. */
async function dropRecovery(supabaseAdmin: Admin, number: OwnedNumber) {
  const owed = recoveryMarkerOf(number.metadata)?.deploymentId;
  if (owed && !(await saveRecoveryMarker(supabaseAdmin, [number.id], owed, null)))
    throw new Error(
      `ClickAI could not clear the recovery record of ${number.e164}, so the change was not made.`,
    );
}

export interface PauseReport {
  paused: string[];
  unconfirmed: string[];
  notAttempted: string[];
}

/** A plain Error (a subclass does not survive the server-function boundary) saying how far it got. */
function pauseIncomplete(why: string, report: PauseReport) {
  const list = (ids: string[]) => ids.join(", ") || "none";
  return Object.assign(
    new Error(
      `${why} Sarvam deployments paused and confirmed: ${list(report.paused)}; not confirmed paused: ${list(report.unconfirmed)}; not attempted: ${list(report.notAttempted)}. Paused deployments stay paused: check them in Sarvam, then run the same action again.`,
    ),
    { pauseReport: report },
  );
}

export const pauseReportOf = (err: unknown) =>
  (err as { pauseReport?: PauseReport } | null)?.pauseReport;

/**
 * Pauses each deployment and believes only Sarvam's read-back. One that fails does not stop the
 * others (the more that are silent the better); a lost lock does.
 */
async function pauseAll(lock: DeploymentLock, deploymentIds: string[], unchanged: string) {
  const report: PauseReport = { paused: [], unconfirmed: [], notAttempted: [] };
  const problems: string[] = [];
  for (const [i, deploymentId] of deploymentIds.entries()) {
    try {
      await lock.confirm();
    } catch (err) {
      report.notAttempted = deploymentIds.slice(i);
      problems.push((err as Error).message);
      break;
    }
    const adapter = sarvam()!;
    let failure = "";
    await adapter.setDeploymentStatus(deploymentId, "pause").catch((err: Error) => {
      failure = err.message;
    });
    const after = await adapter.getDeployment(deploymentId).catch((err: Error) => {
      failure ||= err.message;
      return null;
    });
    if (after?.status === "paused") report.paused.push(deploymentId);
    else {
      report.unconfirmed.push(deploymentId);
      problems.push(
        `Sarvam did not confirm that deployment ${deploymentId} is paused (${failure || (after?.status ?? "unknown")}).`,
      );
    }
  }
  if (problems.length)
    throw pauseIncomplete(`${problems.join(" ")} ClickAI did not change ${unchanged}.`, report);
  return report.paused;
}

/** Runs what follows a pause, so that a failure there still says what is now paused. */
async function afterPause<T>(paused: string[], step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    if (!paused.length) throw err;
    throw pauseIncomplete((err as Error).message, { paused, unconfirmed: [], notAttempted: [] });
  }
}

/**
 * Pauses every deployment still answering the number and reads each back before returning.
 * A deployment that also answers other numbers is never paused: a person removes this number
 * from it in Sarvam first.
 */
async function silenceNumber(supabaseAdmin: Admin, number: OwnedNumber, lock: DeploymentLock) {
  const answering = await answeringDeployments(number);
  const target = canonical(number.e164);
  const shared = answering.find((d) => !d.numbers.length || d.numbers.some((n) => n !== target));
  if (shared)
    throw new Error(
      `Sarvam deployment ${shared.deploymentId} may answer other numbers besides ${number.e164}, so ClickAI did not pause it and did not change the number. Remove this number from it in Sarvam first.`,
    );
  const paused = await pauseAll(
    lock,
    answering.map((d) => d.deploymentId),
    "the number",
  );
  await afterPause(paused, () => dropRecovery(supabaseAdmin, number));
  return paused;
}

const adminPause = (): AdminHold => ({ source: "pause", at: new Date().toISOString() });

/**
 * Puts the number on an admin hold before its line is asked to stop, so no job starts it again
 * however far the request gets.
 */
async function holdLine(supabaseAdmin: Admin, numberId: string, hold: AdminHold) {
  if (!(await saveLineState(supabaseAdmin, numberId, { hold, keepHold: true })))
    throw new Error("The admin pause could not be recorded, so nothing was changed. Try again.");
}

/**
 * Records on the number that a stop was asked for and is not confirmed, with what is known of
 * each deployment. Returns the error to show, saying so if even that could not be written.
 */
async function stopNotConfirmed(
  supabaseAdmin: Admin,
  number: OwnedNumber,
  operation: LineOperation,
  err: unknown,
) {
  const report = pauseReportOf(err);
  const known = new Map<string, "paused" | "unconfirmed" | "not_attempted">();
  for (const id of [number.provider_deployment_id, number.verified_deployment_id])
    if (id) known.set(id, "unconfirmed");
  for (const id of report?.paused ?? []) known.set(id, "paused");
  for (const id of report?.unconfirmed ?? []) known.set(id, "unconfirmed");
  for (const id of report?.notAttempted ?? []) known.set(id, "not_attempted");
  const saved = await saveLineState(supabaseAdmin, number.id, {
    alert: {
      operation,
      why: (err as Error).message,
      deployments: [...known].map(([id, state]) => ({ id, state })),
      at: new Date().toISOString(),
    },
  });
  if (saved) return err as Error;
  return Object.assign(
    new Error(`${(err as Error).message} (The warning could not be saved on the number.)`),
    { pauseReport: report },
  );
}

/**
 * Pauses what answers one number of a closed customer, under that number's lock, and holds it so
 * that nothing starts it again after a reopening. A deployment that also answers someone else's
 * number, or a number someone else has on record, is never paused. Throws saying why the line is
 * not confirmed silent; `paused` collects what was.
 */
async function silenceForClosure(
  supabaseAdmin: Admin,
  params: { numberId: string; organizationId: string; own: Set<string> },
  paused: string[],
) {
  await withDeploymentLock(supabaseAdmin, [params.numberId], async (lock) => {
    const number = await readNumber(supabaseAdmin, params.numberId);
    // Released or moved since it was listed: no longer this customer's to change.
    if (number.status === "released" || number.organization_id !== params.organizationId) return;
    const answering = await answeringDeployments(number);
    if (answering.length) {
      await holdLine(supabaseAdmin, number.id, adminPause());
      const holder = await findOtherE164Holder(supabaseAdmin, number.e164, number.id);
      if (holder && holder.organization_id !== params.organizationId)
        throw new Error("It is also on record for someone else, so its line was not paused.");
    }
    const foreign = answering.filter(
      (d) => !d.numbers.length || d.numbers.some((n) => !params.own.has(n)),
    );
    try {
      paused.push(
        ...(await pauseAll(
          lock,
          answering.filter((d) => !foreign.includes(d)).map((d) => d.deploymentId),
          "the line",
        )),
      );
    } catch (err) {
      paused.push(...(pauseReportOf(err)?.paused ?? []));
      throw err;
    }
    if (foreign.length)
      throw new Error(
        `Sarvam deployment ${foreign.map((d) => d.deploymentId).join(", ")} may answer numbers that are not this customer's, so it was not paused. Remove those numbers from it in Sarvam.`,
      );
    await dropRecovery(supabaseAdmin, number);
    if (!(await saveLineState(supabaseAdmin, number.id, { alert: null })))
      throw new Error("The line is paused, but its earlier warning could not be cleared.");
  });
}

/**
 * Suspend, cancel and archive. The closed state is written FIRST (only from the state the person
 * saw), which at once blocks what ClickAI controls: outbound calls, inbound business data,
 * activation, resume and provisioning. Then campaigns are paused (those Sarvam paces: at Sarvam,
 * and read back) and each number's line is paused and read back. Nothing after the first write can
 * undo or prevent it: what could not be stopped is returned (a line is also marked on its number).
 * Running the same action again retries only that.
 */
export async function closeCustomer(
  supabaseAdmin: Admin,
  params: { organizationId: string; from: string; patch: Record<string, unknown> },
) {
  const { data: closed, error } = await supabaseAdmin
    .from("organizations")
    .update(params.patch as never)
    .eq("id", params.organizationId)
    .eq("lifecycle_status", params.from as never)
    .select("id");
  if (error) throw new Error(error.message);
  if (!closed?.length)
    throw new Error(
      "The customer changed while this was being done, so ClickAI did not change it. Reload and try again.",
    );

  const paused: string[] = [];
  const incomplete: string[] = [];

  // Paused, so that reopening the customer never restarts dialling by itself.
  const stop = { status: "paused", paused_at: new Date().toISOString() };
  const { error: campaignError } = await supabaseAdmin
    .from("campaigns")
    .update(stop)
    .eq("organization_id", params.organizationId)
    .in("status", ["scheduled", "queued", "running"]);
  if (campaignError)
    incomplete.push(
      `Campaigns could not be paused (${campaignError.message}). They place no call while the customer is closed.`,
    );

  // A call authorized before the closed state was saved cannot be ended from here: say so.
  const { data: open, error: callError } = await supabaseAdmin
    .from("call_logs")
    .select("dial_authorized_at, started_at")
    .eq("organization_id", params.organizationId)
    .eq("direction", "outbound")
    .in("status", ["initiated", "ringing", "answered", "in_progress"]);
  const recent = Date.now() - 15 * 60_000;
  const dialling = (open ?? []).filter(
    (c) => c.dial_authorized_at && Date.parse(c.started_at) > recent,
  ).length;
  if (callError) incomplete.push(`Calls in progress could not be checked: ${callError.message}`);
  else if (dialling)
    incomplete.push(
      `${dialling} outbound call(s) were already being placed or in progress when the customer was closed. ClickAI cannot end them.`,
    );

  // Campaigns Sarvam paces on its own: the pause above never reaches them.
  incomplete.push(
    ...(await stopCustomerSarvamCampaigns(supabaseAdmin, sarvam(), params.organizationId).catch(
      (err: Error) => [
        `This customer's Sarvam campaigns could not be stopped or checked: ${err.message}`,
      ],
    )),
  );

  const { data: rows, error: listError } = await supabaseAdmin
    .from("phone_numbers")
    .select("id, e164, status, provider_deployment_id, verified_deployment_id")
    .eq("organization_id", params.organizationId);
  if (listError)
    incomplete.push(`The numbers could not be listed, so no line was paused: ${listError.message}`);
  const numbers = (rows ?? []).filter((n) => n.status !== "released");
  const own = new Set(numbers.map((n) => canonical(n.e164)));
  for (const row of numbers) {
    const { id, e164 } = row;
    try {
      await silenceForClosure(
        supabaseAdmin,
        { numberId: id, organizationId: params.organizationId, own },
        paused,
      );
    } catch (err) {
      await holdLine(supabaseAdmin, id, adminPause()).catch(() => undefined);
      const full = await readNumber(supabaseAdmin, id).catch(
        () => ({ ...row, metadata: null }) as unknown as OwnedNumber,
      );
      const shown = await stopNotConfirmed(supabaseAdmin, full, "close", err);
      incomplete.push(`${e164}: ${shown.message}`);
    }
  }
  return { paused, incomplete };
}

/** Another non-released row holding this e164, if any (the pool counts as a holder). */
export async function findOtherE164Holder(
  supabaseAdmin: SupabaseClient<Database>,
  e164: string,
  exceptNumberId?: string,
): Promise<{ id: string; organization_id: string | null } | null> {
  let query = supabaseAdmin
    .from("phone_numbers")
    .select("id, organization_id")
    .eq("e164", e164)
    .neq("status", "released");
  if (exceptNumberId) query = query.neq("id", exceptNumberId);
  const { data, error } = await query.limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

/**
 * Moves a number to a customer. It always lands `provisioning` with inbound
 * and outbound off, and is linked to the DESTINATION customer's own
 * connection (same provider) and agent, or to none: a number must never keep
 * its previous customer's connection, agent, deployment, verification or
 * confirmation, or a call could be placed or answered through, or a change
 * made to, another tenant's setup. A deployment Sarvam still has for the
 * number stays there until a person removes it; none is adopted from another
 * agent.
 *
 * Only a silent number moves: not active or suspended, no admin hold, inbound off, and no
 * Sarvam deployment answering it. Nothing is paused for the person. The destination must not be
 * closed (the database refuses that write too). `expectedOrgId` is the owner the caller saw
 * (null: pool).
 */
export async function assignNumberToOrganization(
  supabaseAdmin: Admin,
  params: { numberId: string; toOrgId: string; expectedOrgId: string | null },
) {
  assertNotProtected(params.toOrgId, "moving a number to this customer");
  assertNotProtected(params.expectedOrgId, "moving its number");
  return withOwnedNumber(supabaseAdmin, params.numberId, params.expectedOrgId, (number, lock) =>
    reassignLocked(supabaseAdmin, params, number, lock),
  );
}

async function reassignLocked(
  supabaseAdmin: Admin,
  params: { numberId: string; toOrgId: string },
  before: OwnedNumber,
  lock: DeploymentLock,
) {
  if (before.status === "released")
    throw new Error("A released number cannot be reassigned — import or provision it again.");
  if (before.organization_id === params.toOrgId)
    throw new Error("This number is already assigned to this customer.");

  const { data: destOrg } = await supabaseAdmin
    .from("organizations")
    .select("id")
    .eq("id", params.toOrgId)
    .maybeSingle();
  if (!destOrg) throw new Error("Destination client not found");
  const closed = await closedCustomerReason(supabaseAdmin, params.toOrgId);
  if (closed) throw new Error(`The number was not assigned: ${closed}.`);

  if (await findOtherE164Holder(supabaseAdmin, before.e164, before.id))
    throw new Error(NUMBER_HELD_MESSAGE);
  if (before.status === "active")
    throw new Error(
      "This number is active, so it cannot be reassigned. Release it, then import it again.",
    );
  // A suspension has no handover: it must not be shed by moving the number.
  if (before.status === "suspended")
    throw new Error(
      "A suspended number cannot be reassigned. Activate it first, or release it and import it again.",
    );
  if (holdOf(before.metadata)) throw new Error(NUMBER_ON_HOLD_MESSAGE);
  if (before.inbound_enabled)
    throw new Error(
      "Inbound calling is still on for this number. Switch it off first, then reassign it.",
    );
  const [answering] = await answeringDeployments(before);
  if (answering)
    throw new Error(
      `Sarvam deployment ${answering.deploymentId} can still answer ${before.e164}. Pause it or remove it in Sarvam first; nothing was changed.`,
    );
  await dropRecovery(supabaseAdmin, before);

  const [{ data: connection }, { data: agent }] = await Promise.all([
    supabaseAdmin
      .from("telephony_connections")
      .select("id")
      .eq("organization_id", params.toOrgId)
      .eq("provider", before.provider)
      .maybeSingle(),
    supabaseAdmin
      .from("agent_configs")
      .select("id")
      .eq("organization_id", params.toOrgId)
      .maybeSingle(),
  ]);

  await lock.confirm();
  // Again at the write itself; the database trigger makes the same check atomically.
  const closedNow = await closedCustomerReason(supabaseAdmin, params.toOrgId);
  if (closedNow) throw new Error(`The number was not assigned: ${closedNow}.`);
  const write = supabaseAdmin
    .from("phone_numbers")
    .update({
      organization_id: params.toOrgId,
      business_id: null,
      connection_id: connection?.id ?? null,
      agent_config_id: agent?.id ?? null,
      provider_deployment_id: null,
      verified_deployment_id: null,
      verified_sarvam_app_id: null,
      verified_sarvam_app_version: null,
      deployment_verified_at: null,
      sarvam_number_confirmed_at: null,
      sarvam_number_confirmed_by: null,
      admission_blocked_at: null,
      admission_blocked_reason: null,
      status: "provisioning",
      inbound_enabled: false,
      outbound_enabled: false,
      suspended_reason: null,
    })
    .eq("id", params.numberId)
    // Only the row as it was checked: same owner, same state, still switched off.
    .eq("status", before.status)
    .eq("inbound_enabled", false);
  const { data: moved, error } = await (
    before.organization_id
      ? write.eq("organization_id", before.organization_id)
      : write.is("organization_id", null)
  ).select("id");
  if (error) {
    // UNIQUE(organization_id, e164): the customer already has a row for this e164.
    if ((error as { code?: string }).code === "23505") throw new Error(NUMBER_HELD_MESSAGE);
    throw error;
  }
  if (!moved?.length) throw new Error(NUMBER_CHANGED_MESSAGE);
  return before;
}

/**
 * Suspend and release: hold the number, silence its line, then record the new status. Anything
 * that fails is recorded on the number; running the same action again finishes it.
 */
async function stopping<T>(
  supabaseAdmin: Admin,
  number: OwnedNumber,
  lock: DeploymentLock,
  operation: "suspend" | "release",
  record: () => Promise<T>,
): Promise<T> {
  await holdLine(supabaseAdmin, number.id, adminPause());
  try {
    const paused = await silenceNumber(supabaseAdmin, number, lock);
    const result = await afterPause(paused, record);
    await saveLineState(supabaseAdmin, number.id, { alert: null });
    return result;
  } catch (err) {
    throw await stopNotConfirmed(supabaseAdmin, number, operation, err);
  }
}

/**
 * The admin "Suspend" action: the deployments answering the number are paused and confirmed
 * first. Only Activate brings it back.
 */
export async function suspendAssignedNumber(
  supabaseAdmin: Admin,
  params: { numberId: string; expectedOrgId: string | null; reason: string },
) {
  return withOwnedNumber(
    supabaseAdmin,
    params.numberId,
    params.expectedOrgId,
    async (before, lock) => {
      if (before.status === "released") throw new Error("A released number cannot be suspended");
      return stopping(supabaseAdmin, before, lock, "suspend", async () => {
        await lock.confirm();
        const write = supabaseAdmin
          .from("phone_numbers")
          .update({ status: "suspended", suspended_reason: params.reason })
          .eq("id", before.id)
          .eq("status", before.status);
        const { data, error } = await (
          before.organization_id
            ? write.eq("organization_id", before.organization_id)
            : write.is("organization_id", null)
        ).select("id");
        if (error) throw new Error(error.message);
        if (!data?.length) throw new Error(NUMBER_CHANGED_MESSAGE);
        return { status: before.status, organization_id: before.organization_id };
      });
    },
  );
}

/**
 * The admin "Release" action, with the same silence check as Suspend. Returns the row as it
 * was, so the caller can give the number back to its provider only after ClickAI released it.
 */
export async function releaseAssignedNumber(
  supabaseAdmin: Admin,
  params: { numberId: string; expectedOrgId: string | null },
) {
  return withOwnedNumber(
    supabaseAdmin,
    params.numberId,
    params.expectedOrgId,
    async (before, lock) => {
      assertNotProtected(before.organization_id, "releasing its number");
      if (before.status === "released") throw new Error("This number is already released");
      return stopping(supabaseAdmin, before, lock, "release", async () => {
        await lock.confirm();
        const write = supabaseAdmin
          .from("phone_numbers")
          .update({
            status: "released",
            released_at: new Date().toISOString(),
            inbound_enabled: false,
            outbound_enabled: false,
          })
          .eq("id", before.id)
          .eq("status", before.status);
        const { data, error } = await (
          before.organization_id
            ? write.eq("organization_id", before.organization_id)
            : write.is("organization_id", null)
        ).select("id");
        if (error) throw new Error(error.message);
        if (!data?.length) throw new Error(NUMBER_CHANGED_MESSAGE);
        return before;
      });
    },
  );
}

/** The recorded deployment as Sarvam shows it. Reads only. */
async function deploymentForActivation(deploymentId: string) {
  const adapter = sarvam();
  if (!adapter) throw new Error("Sarvam is not connected, so the number was not activated.");
  return adapter.getDeployment(deploymentId).catch((err: Error) => {
    throw new Error(
      `Sarvam could not confirm that deployment ${deploymentId} is answering, so the number was not activated: ${err.message}`,
    );
  });
}

/**
 * Throws unless this number may be activated for this customer. `line` is the deployment that
 * will answer it once activated, and `resume` says that activating a suspended number has to
 * resume it. A number with inbound switched off stays with its line paused. Reads only.
 */
async function checkActivation(
  supabaseAdmin: Admin,
  number: OwnedNumber,
  organizationId: string,
): Promise<{ line: ResumedLine | null; resume: boolean }> {
  const closed = await closedCustomerReason(supabaseAdmin, organizationId);
  if (closed) throw new Error(`The number was not activated: ${closed}.`);
  if (await findOtherE164Holder(supabaseAdmin, number.e164, number.id))
    throw new Error(
      `${number.e164} is on record more than once, so who it belongs to is not certain and it was not activated. Release the extra record first.`,
    );
  const hold = holdOf(number.metadata);
  const suspended = number.status === "suspended";
  // Activating a suspended number is itself an explicit resume; otherwise an admin pause stands.
  if (hold?.source === "pause" && !suspended) throw new Error(NUMBER_ON_HOLD_MESSAGE);
  if (number.provider.toLowerCase() !== "sarvam") return { line: null, resume: false };
  const recorded = number.provider_deployment_id;
  const staysSilent = !number.inbound_enabled && (suspended || hold?.source === "inbound_off");
  let resume = false;
  let line: ResumedLine | null = null;
  if (recorded) {
    const deployment = await deploymentForActivation(recorded);
    if (deployment.status !== "active" && !(staysSilent && deployment.status === "paused")) {
      if (!suspended || deployment.status !== "paused")
        throw new Error(
          `Sarvam deployment ${recorded} is ${deployment.status ?? "in an unknown state"}, so calls are not answered and the number was not activated. Resume the deployment (or retry provisioning), then activate it.`,
        );
      resume = true;
    }
    if (!deployment.phoneNumbers.map(canonical).includes(canonical(number.e164)))
      throw new Error(
        `Sarvam deployment ${recorded} does not answer ${number.e164}, so the number was not activated.`,
      );
    const target = {
      organizationId,
      deploymentId: recorded,
      phoneNumbers: deployment.phoneNumbers,
      reactivating: number.id,
      lifting: holdRevisions(suspended || staysSilent ? [number] : []),
    };
    const blocked = await answerBlocker(supabaseAdmin, target);
    if (blocked) throw new Error(`The number was not activated: ${blocked}.`);
    if (!staysSilent) line = { ...target, adapter: sarvam()! };
  }
  const answering = await answeringDeployments(number).catch((err: Error) => {
    throw new Error(`The number was not activated: ${err.message}`);
  });
  const unrecorded = answering.find((d) => d.deploymentId !== recorded);
  if (unrecorded)
    throw new Error(
      `Sarvam also routes ${number.e164} through deployment ${unrecorded.deploymentId}, which is not the one on record, so the number was not activated.`,
    );
  return { line, resume };
}

/**
 * Records that a line answers, resuming it first when `resume`, as one step. The line is
 * re-checked before the record is written and again once the lock is let go: a pause or closure
 * made meanwhile pauses it again. A failure after our own resume pauses it again too.
 */
async function resumeThenRecord(
  supabaseAdmin: Admin,
  lock: DeploymentLock,
  target: { line: ResumedLine; resume: boolean; failed: string; kept: string },
  record: () => Promise<void>,
) {
  const { deploymentId, adapter } = target.line;
  try {
    await lock.confirm();
    await resumeGuarded(supabaseAdmin, lock, target.line, async () => {
      if (!target.resume) return;
      await adapter.setDeploymentStatus(deploymentId, "resume");
      const after = await adapter.getDeployment(deploymentId);
      if (after.status !== "active")
        throw new Error(
          `Sarvam did not confirm that deployment ${deploymentId} is active (${after.status ?? "unknown"}).`,
        );
    });
    await lock.confirm();
    await record();
  } catch (err) {
    const why = (err as Error).message;
    // Already paused again (or reported as unconfirmed) and held.
    if (err instanceof ResumeRevoked)
      throw Object.assign(new Error(`${target.failed}: ${why} So ${target.kept}.`), {
        pauseReport: pauseReportOf(err),
      });
    if (!target.resume) throw err;
    // Throws, naming the deployment, if the pause cannot be confirmed.
    await pauseAll(lock, [deploymentId], `the number (${why})`);
    throw new Error(`${why} Deployment ${deploymentId} was paused again and ${target.kept}.`);
  }
}

/** The hold and warning this action was started on: the only ones it may clear. */
const seenOn = (number: OwnedNumber) => ({
  hold: holdRevision(number.metadata),
  alert: alertRevision(number.metadata),
});

/** Writes the number only as it was read: same state, same owner. */
async function writeAsRead(
  supabaseAdmin: Admin,
  before: OwnedNumber,
  patch: Database["public"]["Tables"]["phone_numbers"]["Update"],
) {
  const write = supabaseAdmin
    .from("phone_numbers")
    .update(patch)
    .eq("id", before.id)
    .eq("status", before.status);
  return (
    before.organization_id
      ? write.eq("organization_id", before.organization_id)
      : write.is("organization_id", null)
  ).select("id");
}

/**
 * The admin "Activate" action, and the only way a suspended number comes back. Under the number's
 * deployment lock, only for the assigned owner the caller saw, never for a closed customer, and
 * only when the number and every number its deployment answers are unambiguously that customer's.
 * A Sarvam number is not called active while its deployment is not answering. A suspended number
 * with a paused deployment is resumed and recorded active as one step; until that succeeds it
 * stays suspended, so neither the customer nor the provisioning job can bring it back.
 */
export async function activateAssignedNumber(
  supabaseAdmin: Admin,
  params: { numberId: string; expectedOrgId: string | null },
) {
  return withOwnedNumber(
    supabaseAdmin,
    params.numberId,
    params.expectedOrgId,
    async (before, lock) => {
      assertNotProtected(before.organization_id, "activating its number");
      if (before.status === "active") throw new Error("This number is already active");
      if (before.status === "released")
        throw new Error("A released number cannot be reactivated — provision a new one");
      const organizationId = before.organization_id;
      if (!organizationId) throw new Error(NUMBER_UNASSIGNED_MESSAGE);
      const { line, resume } = await checkActivation(supabaseAdmin, before, organizationId);
      const record = async () => {
        const { data, error } = await writeAsRead(supabaseAdmin, before, {
          status: "active",
          suspended_reason: null,
        });
        if (error) {
          // Most likely the global "one active row per e164" uniqueness constraint.
          if ((error as { code?: string }).code === "23505") {
            throw new Error("This number is already active on another organization.");
          }
          throw new Error(error.message);
        }
        if (!data?.length)
          throw new Error("The number changed while it was being activated; reload and try again.");
      };
      if (line) {
        try {
          await resumeThenRecord(
            supabaseAdmin,
            lock,
            {
              line,
              resume,
              failed: "The number was not activated",
              kept: "the number stays suspended",
            },
            record,
          );
        } catch (err) {
          // A pause that could not be confirmed leaves a line that may answer: say so.
          if (pauseReportOf(err))
            throw await stopNotConfirmed(supabaseAdmin, before, "suspend", err);
          throw err;
        }
      } else {
        await lock.confirm();
        await record();
      }
      // The line is meant to answer again: this explicit action lifts the hold and warning it
      // was started on, never ones written since.
      if (resume || before.inbound_enabled)
        await saveLineState(supabaseAdmin, before.id, { lift: seenOn(before) });
      const { status, e164 } = before;
      return { status, organization_id: organizationId, e164 };
    },
  );
}

/**
 * The admin inbound and outbound switches: under the number's deployment lock, only on a number
 * assigned to the owner the caller saw. Switching on needs an active number, held once, of a
 * customer that is not closed.
 *
 * Inbound is enforced at the line, not only in ClickAI. Off holds the number, pauses what
 * answers it and reads each back; if that is not confirmed the result carries a warning and the
 * number says the line may still be answering. On resumes a paused line and records the switch as
 * one step. An admin pause is not lifted by the switch.
 */
export async function setAssignedNumberDirection(
  supabaseAdmin: Admin,
  params: {
    numberId: string;
    expectedOrgId: string | null;
    direction: "inbound" | "outbound";
    enabled: boolean;
  },
) {
  return withOwnedNumber(
    supabaseAdmin,
    params.numberId,
    params.expectedOrgId,
    async (before, lock) => {
      const organizationId = before.organization_id;
      if (!organizationId) throw new Error(NUMBER_UNASSIGNED_MESSAGE);
      // Switching a direction off only makes a protected customer quieter, so it stays allowed.
      if (params.enabled) assertNotProtected(organizationId, "switching calling on");
      if (params.enabled) {
        if (before.status !== "active")
          throw new Error("Only an active number can have inbound/outbound enabled");
        const closed = await closedCustomerReason(supabaseAdmin, organizationId);
        if (closed) throw new Error(`Calling was not switched on: ${closed}.`);
        if (await findOtherE164Holder(supabaseAdmin, before.e164, before.id))
          throw new Error(
            "Calling was not switched on: the number is on record more than once. Release the extra record first.",
          );
      }
      const write = async () => {
        const { data, error } = await writeAsRead(
          supabaseAdmin,
          before,
          params.direction === "inbound"
            ? { inbound_enabled: params.enabled }
            : { outbound_enabled: params.enabled },
        );
        if (error) throw new Error(error.message);
        if (!data?.length) throw new Error(NUMBER_CHANGED_MESSAGE);
      };
      const result = { before, warning: null as string | null };
      const onSarvam =
        before.provider.toLowerCase() === "sarvam" || Boolean(before.provider_deployment_id);
      if (params.direction === "outbound" || !onSarvam) {
        await lock.confirm();
        await write();
        return result;
      }
      if (!params.enabled) {
        await lock.confirm();
        await holdLine(supabaseAdmin, before.id, {
          source: "inbound_off",
          at: new Date().toISOString(),
        });
        await write();
        try {
          await silenceNumber(supabaseAdmin, before, lock);
          await saveLineState(supabaseAdmin, before.id, { alert: null });
        } catch (err) {
          const shown = await stopNotConfirmed(supabaseAdmin, before, "inbound_off", err);
          result.warning = `Inbound is off in ClickAI, but the phone line is NOT confirmed stopped: ${shown.message}`;
        }
        return result;
      }
      if (holdOf(before.metadata)?.source === "pause") throw new Error(NUMBER_ON_HOLD_MESSAGE);
      const recorded = before.provider_deployment_id;
      let line: ResumedLine | null = null;
      let resume = false;
      if (recorded) {
        const deployment = await deploymentForActivation(recorded);
        if (deployment.status === "paused") resume = true;
        else if (deployment.status !== "active")
          throw new Error(
            `Inbound was not switched on: deployment ${recorded} is ${deployment.status ?? "in an unknown state"}.`,
          );
        line = {
          organizationId,
          deploymentId: recorded,
          phoneNumbers: deployment.phoneNumbers,
          lifting: holdRevisions([before]),
          adapter: sarvam()!,
        };
        const blocked = await answerBlocker(supabaseAdmin, line);
        if (blocked) throw new Error(`Inbound was not switched on: ${blocked}.`);
      }
      if (line)
        try {
          await resumeThenRecord(
            supabaseAdmin,
            lock,
            { line, resume, failed: "Inbound was not switched on", kept: "inbound stays off" },
            write,
          );
        } catch (err) {
          // A pause that could not be confirmed leaves a line that may answer: say so.
          if (pauseReportOf(err))
            throw await stopNotConfirmed(supabaseAdmin, before, "inbound_off", err);
          throw err;
        }
      else {
        await lock.confirm();
        await write();
      }
      if (!(await saveLineState(supabaseAdmin, before.id, { lift: seenOn(before) })))
        result.warning = "Inbound is on, but its admin hold could not be removed. Use Remove hold.";
      return result;
    },
  );
}

/**
 * The admin "Remove hold" action: lifts an admin hold and starts nothing. Afterwards the number
 * follows its status again, so the provisioning job may continue it.
 */
export async function removeAdminHold(
  supabaseAdmin: Admin,
  params: { numberId: string; expectedOrgId: string | null },
) {
  return withOwnedNumber(
    supabaseAdmin,
    params.numberId,
    params.expectedOrgId,
    async (before, lock) => {
      assertNotProtected(before.organization_id, "removing a hold");
      const hold = holdOf(before.metadata);
      if (!hold) throw new Error("This number has no admin hold.");
      if (before.organization_id) {
        const closed = await closedCustomerReason(supabaseAdmin, before.organization_id);
        if (closed) throw new Error(`The hold was not removed: ${closed}.`);
      }
      await lock.confirm();
      const seen = { hold: holdRevision(before.metadata) };
      if (!(await saveLineState(supabaseAdmin, before.id, { lift: seen })))
        throw new Error(
          "The hold was not removed: a newer pause was placed meanwhile, or the number changed. Reload and check it.",
        );
      return { organization_id: before.organization_id, hold };
    },
  );
}
