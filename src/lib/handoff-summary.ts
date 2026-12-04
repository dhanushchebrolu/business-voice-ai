/**
 * The one line the leads page shows for an unanswered enquiry (docs/handoff-enquiries.md), so the
 * team knows what to follow up: the latest transfer's result, and how many earlier ones failed.
 * Pure: shared by the page and its test.
 */
export function handoffSummary(lead: {
  handoff_at?: string | null;
  handoff_consent?: string | null;
  transfer_outcome?: string | null;
  /** Transfers started on the call; every one before the last failed (markTransferAttempted). */
  transfer_attempts?: number | null;
}): string | null {
  if (!lead.handoff_at) return null;
  if (lead.handoff_consent === "declined") return "Unanswered question · follow up";
  const outcome: Record<string, string> = {
    connected: "connected to the team",
    attempted: "transfer started, waiting for the call record",
    initiated: "transferred, answer not reported",
    not_transferred: "transfer did not happen",
    unanswered: "transfer not answered",
    busy: "team line busy",
    failed: "transfer failed",
    not_attempted: "not connected",
  };
  const earlier = (lead.transfer_attempts ?? 0) - 1;
  const history =
    earlier > 0 ? ` · ${earlier} earlier transfer${earlier > 1 ? "s" : ""} failed` : "";
  return `Asked for the team · ${outcome[lead.transfer_outcome ?? ""] ?? "not connected"}${history} · follow up`;
}
