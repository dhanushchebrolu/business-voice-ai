/**
 * Two facts about a number's phone line, kept in phone_numbers.metadata and shown wherever the
 * number's status is. Pure: used by the server and by the screens.
 *
 * - admin hold: an admin paused the line. Nothing starts it again by itself. It is removed only
 *   by an explicit admin action: "Resume deployment" (a pause), switching inbound on (inbound
 *   off), activating a suspended number, or "Remove hold".
 * - line alert: ClickAI asked for the line to stop and has not confirmed that it did. The line
 *   may still be answering, whatever the number's status says.
 */

export const ADMIN_HOLD_KEY = "admin_hold";
export const LINE_ALERT_KEY = "line_unconfirmed";

export interface AdminHold {
  source: "pause" | "inbound_off";
  at: string;
  /** New on every request for the hold: only the revision that was seen may be cleared. */
  rev?: string;
}

export type LineOperation = "pause" | "close" | "suspend" | "release" | "inbound_off";

export interface LineAlert {
  operation: LineOperation;
  why: string;
  /** What is known of each deployment; only "paused" is confirmed silent. */
  deployments: { id: string; state: "paused" | "unconfirmed" | "not_attempted" }[];
  at: string;
  rev?: string;
}

const entry = (metadata: unknown, key: string): Record<string, unknown> | null => {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>)[key];
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
};

/** Identifies one recorded entry; a record without `rev` is identified by its whole content. */
const revisionOf = (metadata: unknown, key: string): string | null => {
  const found = entry(metadata, key);
  return found ? String(found["rev"] ?? JSON.stringify(found)) : null;
};
/** The hold now on a number, or null. A caller may clear only the revision it was shown. */
export const holdRevision = (metadata: unknown) => revisionOf(metadata, ADMIN_HOLD_KEY);
export const alertRevision = (metadata: unknown) => revisionOf(metadata, LINE_ALERT_KEY);

/** Any recorded hold counts, even a malformed one: it must never be ignored. */
export function holdOf(metadata: unknown): AdminHold | null {
  const hold = entry(metadata, ADMIN_HOLD_KEY);
  if (!hold) return null;
  return {
    source: hold["source"] === "inbound_off" ? "inbound_off" : "pause",
    at: String(hold["at"] ?? ""),
  };
}

export const OUTBOUND_ADMIN_PAUSED_MESSAGE =
  "Outbound calling is paused for this workspace. No call was placed.";

/**
 * Whether this number's hold stops all of its customer's outbound calls: a pause on a number the
 * customer still uses. A hold that cannot be read counts. The database checks the same
 * (outbound_admin_paused).
 */
export function pausesOutbound(number: { status: string; metadata?: unknown }): boolean {
  const { status, metadata } = number;
  if (status === "released" || status === "suspended") return false;
  if (!metadata || typeof metadata !== "object" || !(ADMIN_HOLD_KEY in metadata)) return false;
  return entry(metadata, ADMIN_HOLD_KEY)?.["source"] !== "inbound_off";
}

export function lineAlertOf(metadata: unknown): LineAlert | null {
  const alert = entry(metadata, LINE_ALERT_KEY);
  if (!alert) return null;
  return {
    operation: (alert["operation"] as LineOperation | undefined) ?? "pause",
    why: String(alert["why"] ?? ""),
    deployments: Array.isArray(alert["deployments"])
      ? (alert["deployments"] as LineAlert["deployments"])
      : [],
    at: String(alert["at"] ?? ""),
  };
}

const OPERATION: Record<LineOperation, string> = {
  pause: "Pause",
  close: "Customer closure",
  suspend: "Suspend",
  release: "Release",
  inbound_off: "Inbound off",
};

/** For admins: what is unfinished and what each deployment is known to be doing. */
export function describeLineAlert(alert: LineAlert): string {
  const lines = alert.deployments.map((d) =>
    d.state === "paused" ? `${d.id}: paused` : `${d.id}: may still be answering`,
  );
  return `${OPERATION[alert.operation]} not finished. ${lines.join("; ") || "The line may still be answering."}`;
}

/** What a customer is told in place of "live", or null when nothing is unfinished or held. */
export function customerLineNotice(number: { metadata?: unknown } | null | undefined) {
  if (!number) return null;
  if (lineAlertOf(number.metadata))
    return "A change to your phone line is not finished. Please contact our team.";
  if (holdOf(number.metadata)) return "Your phone line is paused. Please contact our team.";
  return null;
}
