/**
 * The one line the leads page shows for an unanswered enquiry (docs/handoff-enquiries.md), so the
 * team knows what to follow up: the latest transfer's result, and how many earlier ones failed.
 * A transfer whose answer ClickAI cannot see is "outcome unconfirmed", not a missed call; the team
 * closes any follow-up by changing the lead's status from new (for example to Contacted).
 * Pure: shared by the page and its test.
 */
export function handoffSummary(lead: {
  handoff_at?: string | null;
  handoff_consent?: string | null;
  transfer_outcome?: string | null;
  /** Transfers started on the call; every one before the last failed (startTransferAttempt). */
  transfer_attempts?: number | null;
  /** Set to "callback_requested" when a caller who declined then asked for a callback. */
  asked_about?: string | null;
  /** The lead's status; anything but new means the team has followed up. */
  status?: string | null;
}): string | null {
  if (!lead.handoff_at) return null;
  const open = (lead.status ?? "new") === "new";
  // Declined: saved for the team's information, not a callback task, unless the caller asked for
  // a callback themselves (queueDeclinedCallback marks asked_about).
  if (lead.handoff_consent === "declined")
    return lead.asked_about === "callback_requested"
      ? `Unanswered question · declined a transfer, asked for a callback${open ? " · call back" : ""}`
      : "Unanswered question · caller declined a transfer";
  // Transfer started, answer not visible to ClickAI (no leg status from Sarvam).
  const unconfirmed = ["attempted", "initiated"].includes(lead.transfer_outcome ?? "");
  const outcome: Record<string, string> = {
    connected: "connected to the team",
    not_transferred: "transfer did not happen",
    unanswered: "transfer not answered",
    busy: "team line busy",
    rejected: "team declined the transfer",
    failed: "transfer failed",
    not_attempted: "not connected",
  };
  const earlier = (lead.transfer_attempts ?? 0) - 1;
  const history =
    earlier > 0 ? ` · ${earlier} earlier transfer${earlier > 1 ? "s" : ""} failed` : "";
  const head = unconfirmed
    ? "Handoff follow-up — outcome unconfirmed · ClickAI cannot tell whether your team answered"
    : `Asked for the team · ${outcome[lead.transfer_outcome ?? ""] ?? "not connected"}`;
  const next =
    !open || lead.transfer_outcome === "connected"
      ? ""
      : unconfirmed
        ? " · mark Contacted if your team spoke with them"
        : " · follow up";
  return `${head}${history}${next}`;
}
