/**
 * The team follow-up for a saved handoff enquiry (docs/handoff-enquiries.md, "Failed-transfer
 * fallback"). Sarvam's blind call_transfer hands the call to the telephony provider and the agent
 * leaves it: if the team is busy, does not answer or the transfer fails, nothing comes back to the
 * agent. So the safety net is put in place before the transfer starts: the enquiry is saved (on the
 * call's lead, which is the team's follow-up list) and the workspace gets one in-app notification
 * for it. Only once that notification exists may the agent tell the caller the team will get back.
 *
 * Once per lead, and never a promise without a notification: the notification row is its own
 * claim. Its dedupe_key ("handoff:<lead id>") is unique per workspace, so of concurrent requests
 * exactly one insert commits; the others get a unique violation, which PostgreSQL raises only once
 * the first row is committed. A request therefore reports "queued" only when a committed
 * notification exists, and a failed insert leaves nothing to release.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

type Client = SupabaseClient<Database>;

export const HANDOFF_FOLLOWUP_KIND = "handoff_enquiry";

export const followUpKey = (leadId: string) => `handoff:${leadId}`;

export interface HandoffFollowUp {
  leadId: string;
  organizationId: string;
  /** E.164 caller number, as saved on the lead; null when the caller id was withheld. */
  phone: string | null;
  name: string | null;
  question: string | null;
  /** The team phone is being rung for this enquiry right now. */
  transferring: boolean;
  /** The caller declined the transfer but asked for a callback themselves (request_callback). */
  callbackRequested?: boolean;
}

export const FOLLOWUP_TITLE_UNCONFIRMED = "Handoff follow-up — outcome unconfirmed";
export const FOLLOWUP_TITLE_NOT_CONNECTED = "Handoff follow-up — not connected";
export const FOLLOWUP_TITLE_CALLBACK = "Handoff follow-up — callback requested";
/** leads.asked_about on a declined handoff whose caller then asked for a callback. */
export const CALLBACK_REQUESTED = "callback_requested";

/**
 * The workspace's notification: the caller's own number and question. It says only what ClickAI
 * knows. A transfer was started, never whether the team answered, so a transfer the team took is
 * not presented as a missed call: the team closes it by marking the enquiry Contacted in Leads.
 * ClickAI never calls or messages the caller itself.
 */
export function followUpNotification(f: HandoffFollowUp): { title: string; body: string } {
  const who = [f.name, f.phone].filter(Boolean).join(", ") || "a caller with a hidden number";
  const asked = f.question ? `They asked: ${f.question.slice(0, 500)}` : "";
  const next = f.callbackRequested
    ? "They declined being connected to your team, then asked to be called back. Call them back, then mark the enquiry Contacted in Leads."
    : f.transferring
      ? "The call was handed to your team number. ClickAI cannot currently tell whether your team answered. If your team already spoke with them, mark the enquiry Contacted in Leads; otherwise call them back."
      : "They were not connected to your team and were told the team will get back to them. Call them back, then mark the enquiry Contacted in Leads.";
  return {
    title: f.callbackRequested
      ? FOLLOWUP_TITLE_CALLBACK
      : f.transferring
        ? FOLLOWUP_TITLE_UNCONFIRMED
        : FOLLOWUP_TITLE_NOT_CONNECTED,
    body: [`Enquiry from ${who}.`, asked, next, "ClickAI will not call or message them itself."]
      .filter(Boolean)
      .join(" "),
  };
}

/**
 * Queues the follow-up and notifies the workspace, once per lead. True only when the workspace's
 * notification for this lead is committed (written now, or by an earlier request on the same
 * call); false otherwise, and then the caller must not be promised a callback.
 */
export async function queueHandoffFollowUp(db: Client, f: HandoffFollowUp): Promise<boolean> {
  try {
    const { error } = await db.from("notifications").insert({
      organization_id: f.organizationId,
      kind: HANDOFF_FOLLOWUP_KIND,
      dedupe_key: followUpKey(f.leadId),
      ...followUpNotification(f),
    });
    if (!error) return true;
    // This workspace's notification for this lead already exists (and is committed).
    if (error.code === "23505") return true;
    console.error("handoff:followup_notify_failed", { code: error.code, error: error.message });
    return false;
  } catch (err) {
    console.error("handoff:followup_failed", { error: (err as Error).message });
    return false;
  }
}

/**
 * A caller who declined the handoff then asked for a callback on the same call: marks this
 * workspace's lead (only if its handoff was declined) so the Leads page shows the callback, and
 * queues the follow-up, once per lead like every other. False when the lead is not a declined
 * handoff (nothing to do) or the follow-up could not be written.
 */
export async function queueDeclinedCallback(
  db: Client,
  f: Omit<HandoffFollowUp, "transferring" | "callbackRequested">,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from("leads")
      .update({ asked_about: CALLBACK_REQUESTED })
      .eq("id", f.leadId)
      .eq("organization_id", f.organizationId)
      .eq("handoff_consent", "declined")
      .select("id");
    if (error) throw error;
    if (!data?.length) return false;
  } catch (err) {
    console.error("handoff:declined_callback_mark_failed", { error: (err as Error).message });
    return false;
  }
  return queueHandoffFollowUp(db, { ...f, transferring: false, callbackRequested: true });
}
