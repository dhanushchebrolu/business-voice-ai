import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { normalizeCustomerPhone } from "./phone-number.ts";
import { CLOSED_LIFECYCLES } from "./voice-provisioning-job.ts";
import {
  ADMIN_HOLD_KEY,
  LINE_ALERT_KEY,
  alertRevision,
  holdOf,
  holdRevision,
  lineAlertOf,
  type AdminHold,
  type LineAlert,
} from "./number-line-state.ts";
import type { DeploymentLock } from "./sarvam-deployment-lock.server.ts";

type Admin = SupabaseClient<Database>;

/** Why nothing of this customer's may be switched on, or null. */
export async function closedCustomerReason(
  admin: Admin,
  organizationId: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from("organizations")
    .select("lifecycle_status")
    .eq("id", organizationId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return "the customer was not found";
  return CLOSED_LIFECYCLES.includes(data.lifecycle_status)
    ? `the customer is ${data.lifecycle_status}`
    : null;
}

/**
 * Why a Sarvam deployment must not start (or restart) answering for this customer, or null.
 * Every number it routes, and every row it is recorded on, must be this customer's, neither
 * released nor suspended. `deploymentId` is absent only before the deployment exists.
 * `reactivating` is the one suspended number an admin is activating again: its own suspension
 * does not count. A number on an admin hold is refused unless `lifting` names it with the
 * revision of the hold this explicit admin action was started on: a hold placed or renewed
 * since then refuses it. Call under the numbers' deployment lock. Reads only.
 */
export async function answerBlocker(
  admin: Admin,
  params: {
    organizationId: string;
    phoneNumbers: string[];
    deploymentId?: string | undefined;
    reactivating?: string | undefined;
    lifting?: HoldRevisions | undefined;
  },
): Promise<string | null> {
  const closed = await closedCustomerReason(admin, params.organizationId);
  if (closed) return closed;
  if (!params.phoneNumbers.length) return "Sarvam does not say which numbers it answers";
  const problem = async (
    column: "provider_deployment_id" | "e164",
    value: string,
    what: string,
  ) => {
    const { data, error } = await admin
      .from("phone_numbers")
      .select("id, organization_id, status, metadata")
      .eq(column, value)
      .neq("status", "released");
    if (error) throw error;
    const rows = data ?? [];
    if (!rows.length) return `${what} is released or unknown to ClickAI`;
    if (rows.some((r) => r.organization_id !== params.organizationId))
      return `${what} belongs to someone else`;
    if (rows.some((r) => r.status === "suspended" && r.id !== params.reactivating))
      return `${what} is suspended`;
    return rows.some(
      (r) => holdOf(r.metadata) && params.lifting?.get(r.id) !== holdRevision(r.metadata),
    )
      ? `${what} is on an admin pause`
      : null;
  };
  if (params.deploymentId) {
    const recorded = await problem(
      "provider_deployment_id",
      params.deploymentId,
      "the number it is recorded on",
    );
    if (recorded) return recorded;
  }
  for (const raw of params.phoneNumbers) {
    const e164 = normalizeCustomerPhone(raw, null) ?? raw;
    const bad = await problem("e164", e164, e164);
    if (bad) return bad;
  }
  return null;
}

/** Number id to the revision of the hold it carried (null: none) when an action started. */
export type HoldRevisions = ReadonlyMap<string, string | null>;

export const holdRevisions = (rows: { id: string; metadata?: unknown }[]): HoldRevisions =>
  new Map(rows.map((r) => [r.id, holdRevision(r.metadata)]));

/**
 * Writes a number's admin hold and line alert, keeping the other metadata, only if the row is
 * unchanged since it was read. A field left out is not touched. Every hold or alert written gets
 * a new revision; `keepHold` renews a hold already there without changing what kind it is.
 * `lift` clears an entry only if it is still the revision named, so one written meanwhile always
 * survives. `alert: null` clears whatever warning is there: only for a line confirmed paused.
 * False when something was not written or not cleared; never throws.
 */
export async function saveLineState(
  admin: Admin,
  numberId: string,
  change: {
    hold?: AdminHold;
    keepHold?: boolean;
    alert?: LineAlert | null;
    lift?: { hold?: string | null; alert?: string | null };
  },
): Promise<boolean> {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: row, error } = await admin
        .from("phone_numbers")
        .select("metadata, updated_at")
        .eq("id", numberId)
        .maybeSingle();
      if (error || !row) return false;
      const next: Record<string, unknown> = {
        ...(row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
          ? row.metadata
          : {}),
      };
      let changed = false;
      let kept = false;
      const put = (key: string, value: object) => {
        next[key] = { ...value, rev: randomUUID() };
        changed = true;
      };
      const remove = (key: string) => {
        if (!(key in next)) return;
        delete next[key];
        changed = true;
      };
      if (change.hold) {
        const there = change.keepHold ? (next[ADMIN_HOLD_KEY] as object | undefined) : undefined;
        put(ADMIN_HOLD_KEY, there ?? change.hold);
      }
      if (change.alert) put(LINE_ALERT_KEY, change.alert);
      if (change.alert === null) remove(LINE_ALERT_KEY);
      for (const [key, seen, now] of [
        [ADMIN_HOLD_KEY, change.lift?.hold, holdRevision(row.metadata)],
        [LINE_ALERT_KEY, change.lift?.alert, alertRevision(row.metadata)],
      ] as const) {
        if (seen === undefined || now === null) continue;
        if (seen === now) remove(key);
        else kept = true;
      }
      if (!changed) return !kept;
      const { data, error: writeError } = await admin
        .from("phone_numbers")
        .update({ metadata: next as Json })
        .eq("id", numberId)
        .eq("updated_at", row.updated_at)
        .select("id");
      if (writeError) return false;
      if (data?.length) return !kept;
    }
    return false;
  } catch {
    return false;
  }
}

/** A deployment was resumed and turned out not to be allowed to answer. */
export class ResumeRevoked extends Error {}

export interface ResumedLine {
  organizationId: string;
  deploymentId: string;
  /** What Sarvam said the deployment answers before it was resumed. */
  phoneNumbers: string[];
  adapter: {
    setDeploymentStatus: (id: string, action: "pause" | "resume") => Promise<unknown>;
    getDeployment: (id: string) => Promise<{ status: string | null; phoneNumbers: string[] }>;
  };
  /** The holds this action may lift; none for anything automatic. */
  lifting?: HoldRevisions;
  reactivating?: string;
  /** A deployment that was just made answering, not resumed. */
  did?: "created" | "adopted";
  /** For a deployment not on record on any number: the numbers to hold and mark instead. */
  numberIds?: string[];
}

/**
 * Re-reads the customer, the numbers and their holds for a line just resumed. If it must not
 * answer (or that cannot be read), puts this customer's numbers on a pause hold, pauses the
 * deployment, reads it back, records a warning unless Sarvam confirms the pause, and throws
 * ResumeRevoked saying what is true (with a `pauseReport` when the pause is unconfirmed).
 */
export async function revokeIfNotAllowed(admin: Admin, line: ResumedLine): Promise<void> {
  const { deploymentId, organizationId, adapter } = line;
  const why = await answerBlocker(admin, {
    organizationId,
    deploymentId: line.numberIds ? undefined : deploymentId,
    phoneNumbers: line.phoneNumbers,
    reactivating: line.reactivating,
    lifting: line.lifting,
  }).catch((err: Error) => `it could not be re-checked (${err.message})`);
  if (!why) return;

  const mine = admin
    .from("phone_numbers")
    .select("id")
    .eq("organization_id", organizationId)
    .neq("status", "released");
  const { data: rows } = await (line.numberIds
    ? mine.in("id", line.numberIds)
    : mine.eq("provider_deployment_id", deploymentId));
  const ids = (rows ?? []).map((r) => r.id);
  const at = new Date().toISOString();
  let recorded = ids.length > 0;
  // Held first: nothing automatic may start it again, whatever the pause below does.
  for (const id of ids)
    recorded = (await saveLineState(admin, id, { hold: { source: "pause", at } })) && recorded;
  // Pausing is the safe direction: sent even if the lock has been lost.
  await adapter.setDeploymentStatus(deploymentId, "pause").catch(() => undefined);
  const after = await adapter.getDeployment(deploymentId).catch(() => null);
  const paused = after?.status === "paused";
  const closed = await closedCustomerReason(admin, organizationId).catch(() => null);
  for (const id of ids) {
    if (!paused) {
      const alert: LineAlert = {
        operation: closed ? "close" : "pause",
        why,
        deployments: [{ id: deploymentId, state: "unconfirmed" }],
        at,
      };
      recorded = (await saveLineState(admin, id, { alert })) && recorded;
      continue;
    }
    // Confirmed paused: a warning about this deployment alone is settled.
    const { data: row } = await admin
      .from("phone_numbers")
      .select("metadata")
      .eq("id", id)
      .maybeSingle();
    if (lineAlertOf(row?.metadata)?.deployments.every((d) => d.id === deploymentId))
      await saveLineState(admin, id, { lift: { alert: alertRevision(row!.metadata) } });
  }
  const revoked = new ResumeRevoked(
    `Deployment ${deploymentId} was ${line.did ?? "resumed"} but must not answer: ${why}. ${
      paused
        ? `It was paused${line.did ? "" : " again"} (Sarvam confirms it)${ids.length ? " and put on an admin hold" : ""}.`
        : `ClickAI could NOT confirm that it is paused${line.did ? "" : " again"}: it may be answering. Pause it in the Sarvam console.`
    }${recorded || !ids.length ? "" : " (The hold or warning could not be saved on the number.)"}`,
  );
  throw paused
    ? revoked
    : Object.assign(revoked, {
        pauseReport: { paused: [], unconfirmed: [deploymentId], notAttempted: [] },
      });
}

/**
 * Every resume goes through here, under the deployment's lock. After `resume`, whether it
 * succeeded or not, the line is re-checked while the lock is held; once more after the lock is
 * let go, so that a pause or closure arriving in between (which could not take the lock) is
 * still enforced. Throws ResumeRevoked if the line must not answer, else `resume`'s own error.
 */
export async function resumeGuarded(
  admin: Admin,
  lock: DeploymentLock,
  line: ResumedLine,
  resume: () => Promise<unknown>,
): Promise<void> {
  let failure: { error: unknown } | null = null;
  try {
    await resume();
  } catch (error) {
    failure = { error };
  }
  await revokeIfNotAllowed(admin, line);
  lock.afterRelease(() => revokeIfNotAllowed(admin, line));
  if (failure) throw failure.error;
}
