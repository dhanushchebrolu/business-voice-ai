/**
 * The human handoff's transfer result, from Sarvam's own call record (docs/handoff-enquiries.md).
 *
 * save_enquiry marks an accepted handoff "attempted" when it tells the agent to transfer. Nothing
 * reports back during the call, so after it ends this sweep reads the call's record in Sarvam's
 * analytics and moves the lead on:
 *   - end_reason CALL_TRANSFER: the platform transferred the live call: "initiated", or
 *     connected / busy / unanswered / rejected / failed when the record carries the transferred leg's status;
 *   - any other end_reason: the call ended without a transfer: "not_transferred";
 *   - no record yet: unchanged, looked at again on a later run until it is a week old.
 * The enquiry itself is never touched or removed, whatever the result. A lead the agent already
 * reported as failed is not "attempted" any more, so it is left alone, and every write is
 * conditional on the lead still being "attempted".
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { SarvamInteractionEnd } from "./telephony/sarvam-api-client.server.ts";
import { providerTransferOutcome } from "./handoff-enquiry.server.ts";

type Client = SupabaseClient<Database>;

/** A call is looked at once it has had time to end and reach Sarvam's analytics. */
export const TRANSFER_RECONCILE_MIN_AGE_MS = 3 * 60_000;
/** Then at most every 10 minutes, for a week. */
export const TRANSFER_RECONCILE_RECHECK_MS = 10 * 60_000;
export const TRANSFER_RECONCILE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const TRANSFER_RECONCILE_LIMIT = 50;
/** The window searched around the handoff for the call's record. */
const WINDOW_BEFORE_MS = 2 * 60 * 60_000;
const WINDOW_AFTER_MS = 2 * 60 * 60_000;

export interface TransferReconcileDeps {
  findInteractionEnd: (
    appId: string,
    interactionId: string,
    since: Date,
    until: Date,
  ) => Promise<SarvamInteractionEnd | null>;
}

export interface TransferReconcileSummary {
  candidates: number;
  resolved: number;
  pending: number;
  errors: number;
}

export async function reconcileHandoffTransfers(
  admin: Client,
  deps: TransferReconcileDeps,
  now: Date,
  limit = TRANSFER_RECONCILE_LIMIT,
): Promise<TransferReconcileSummary> {
  const summary: TransferReconcileSummary = { candidates: 0, resolved: 0, pending: 0, errors: 0 };
  const { data: leads, error } = await admin
    .from("leads")
    .select("id, organization_id, agent_config_id, interaction_id, handoff_at")
    .eq("transfer_outcome", "attempted")
    .not("interaction_id", "is", null)
    .not("agent_config_id", "is", null)
    .lt("handoff_at", new Date(now.getTime() - TRANSFER_RECONCILE_MIN_AGE_MS).toISOString())
    .gt("handoff_at", new Date(now.getTime() - TRANSFER_RECONCILE_MAX_AGE_MS).toISOString())
    .or(
      `transfer_checked_at.is.null,transfer_checked_at.lt.${new Date(
        now.getTime() - TRANSFER_RECONCILE_RECHECK_MS,
      ).toISOString()}`,
    )
    .order("handoff_at", { ascending: true })
    .limit(limit);
  if (error) throw error;
  const appIds = new Map<string, string | null>();
  for (const lead of leads ?? []) {
    summary.candidates++;
    try {
      const agentId = lead.agent_config_id!;
      // Cached per workspace and agent: the ownership check below is per lead's workspace.
      const key = `${lead.organization_id}:${agentId}`;
      if (!appIds.has(key)) {
        const { data: agent, error: agentError } = await admin
          .from("agent_configs")
          .select("organization_id, sarvam_app_id")
          .eq("id", agentId)
          .maybeSingle();
        if (agentError) throw agentError;
        // Only the lead's own workspace's agent: never another tenant's Sarvam app.
        appIds.set(
          key,
          agent && agent.organization_id === lead.organization_id ? agent.sarvam_app_id : null,
        );
      }
      const appId = appIds.get(key);
      const at = new Date(lead.handoff_at!);
      const record = appId
        ? await deps.findInteractionEnd(
            appId,
            lead.interaction_id!,
            new Date(at.getTime() - WINDOW_BEFORE_MS),
            new Date(at.getTime() + WINDOW_AFTER_MS),
          )
        : null;
      const outcome = record
        ? providerTransferOutcome(record.endReason, record.transferStatus)
        : null;
      const { error: updateError } = await admin
        .from("leads")
        .update({
          transfer_checked_at: now.toISOString(),
          ...(outcome
            ? {
                transfer_outcome: outcome,
                transfer_end_reason: record!.endReason!.slice(0, 100),
                transfer_leg_status: record!.transferFields,
              }
            : {}),
        })
        .eq("id", lead.id)
        .eq("organization_id", lead.organization_id)
        .eq("transfer_outcome", "attempted");
      if (updateError) throw updateError;
      if (outcome) summary.resolved++;
      else summary.pending++;
    } catch (err) {
      summary.errors++;
      console.error("handoff_transfer_reconcile:failed", lead.id, (err as Error).message);
    }
  }
  return summary;
}
