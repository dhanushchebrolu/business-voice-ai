import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { isProtectedCustomer } from "./protected-customers.ts";
import { ACTIVE_RUN_STATUSES } from "./provisioning-runs.server.ts";

/**
 * A verified setup-fee payment starts the customer's provisioning job. Called by the platform
 * Razorpay webhook after the signature was checked and record_razorpay_capture matched the
 * payment to ClickAI's own order (amount, currency, organization).
 *
 * It only QUEUES the job (one database write, idempotent); it never runs the pipeline inside
 * the webhook. The job is created authorized and due now, so the next scheduled sweep (every
 * minute) runs it, and the sweep's agent-builder pass builds the Sarvam agent when the job
 * reaches the agent step. Duplicate webhooks, payment.captured + order.paid for the same
 * payment, and redeliveries after a failure all land on the same single active job (one active
 * job per customer is a unique index) or on the job this payment already started.
 */

type Admin = SupabaseClient<Database>;

export type PaymentProvisioningOutcome =
  | { queued: true; runId: string; created: boolean }
  | {
      queued: false;
      reason: "protected_customer" | "already_started_by_this_payment" | "job_running";
    };

export async function startProvisioningFromPayment(
  admin: Admin,
  input: { organizationId: string; paymentId: string; now?: Date },
): Promise<PaymentProvisioningOutcome> {
  const now = (input.now ?? new Date()).toISOString();
  // A live customer the release protects is never touched automatically.
  if (isProtectedCustomer(input.organizationId))
    return { queued: false, reason: "protected_customer" };

  // This payment already started a job (any status): a redelivery changes nothing.
  const { data: mine, error: mineError } = await admin
    .from("provisioning_runs")
    .select("id")
    .eq("organization_id", input.organizationId)
    .eq("source_payment_id", input.paymentId)
    .limit(1);
  if (mineError) throw mineError;
  if (mine?.length) return { queued: false, reason: "already_started_by_this_payment" };

  const authorize = (diagnostics: unknown) =>
    ({
      ...((diagnostics as Record<string, unknown> | null) ?? {}),
      authorized: true,
      authorizedBy: "setup_fee_payment",
    }) as unknown as Json;

  for (let attempt = 0; attempt < 2; attempt++) {
    const { data: active, error } = await admin
      .from("provisioning_runs")
      .select("id, status, diagnostics")
      .eq("organization_id", input.organizationId)
      .in("status", [...ACTIVE_RUN_STATUSES])
      .maybeSingle();
    if (error) throw error;
    if (active) {
      // An attempt in progress continues by itself; never interfere with it.
      if (active.status === "running") return { queued: false, reason: "job_running" };
      // Waiting or pending: authorize it and make it due now (the sweep runs it next minute).
      const { data: updated, error: upErr } = await admin
        .from("provisioning_runs")
        .update({
          status: "pending",
          next_attempt_at: now,
          diagnostics: authorize(active.diagnostics),
        })
        .eq("id", active.id)
        .eq("status", active.status)
        .select("id");
      if (upErr) throw upErr;
      if (updated?.length) return { queued: true, runId: active.id, created: false };
      continue; // it changed under us (claimed by an attempt): look again
    }
    const { data: created, error: insErr } = await admin
      .from("provisioning_runs")
      .insert({
        organization_id: input.organizationId,
        trigger: "setup_fee",
        source_payment_id: input.paymentId,
        idempotency_key: `setup_fee:${input.organizationId}`,
        status: "pending",
        attempts: 0,
        next_attempt_at: now,
        diagnostics: authorize(null),
      })
      .select("id")
      .single();
    if (!insErr) return { queued: true, runId: created.id, created: true };
    // Another delivery created it at the same moment: authorize that one instead.
    if ((insErr as { code?: string }).code !== "23505") throw insErr;
  }
  return { queued: false, reason: "job_running" };
}
