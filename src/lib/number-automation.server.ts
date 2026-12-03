import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { isProtectedCustomer } from "./protected-customers.ts";
import type { SarvamMcp } from "./sarvam-mcp.server.ts";

/**
 * The scheduled number pass (inside the per-minute provisioning sweep, before the agent
 * builder). For every authorized job waiting on its number it does what a person did by hand,
 * then the sweep's next tick continues the job (it watches these rows):
 *
 * - waiting_for_connection: registers the platform's shared Sarvam connection for the customer
 *   (SARVAM_SHARED_CONNECTION_ID; unset: nothing happens).
 * - waiting_for_number: takes the oldest free Sarvam number from the pool
 *   (PROVISIONING_NUMBER_MODE=pool or purchase), or, with "purchase", buys one from the Vobiz
 *   inventory for a customer who paid the setup fee. Default "off": an admin assigns numbers.
 * - waiting_for_number_confirmation: asks Sarvam (MCP telephony check_numbers) whether the
 *   number is onboarded on the customer's connection; onboards it with configure_endpoint when
 *   the provider account holds it; records the confirmation. No Sarvam sign-in: skipped.
 *
 * Purchases are bounded: one per customer, ever, unless a person resolves a purchase that did
 * not finish (a started purchase with no number recorded blocks further buying).
 */

type Admin = SupabaseClient<Database>;
export type NumberMode = "off" | "pool" | "purchase";

export interface NumberAutomationDeps {
  mode: NumberMode;
  sharedConnectionId: string | null;
  /** Buys one number; returns what the provider recorded. Only called with mode "purchase". */
  buy: () => Promise<{
    e164: string;
    providerNumberId: string | null;
    displayNumber: string;
    monthlyPrice: number | null;
  }>;
  /** Moves a pool number to the customer under the existing assignment rules. */
  assign: (numberId: string, orgId: string) => Promise<unknown>;
  /** Sarvam on the stored sign-in, or null. */
  connect: () => Promise<{ mcp: SarvamMcp; actor: string } | null>;
}

export const AUTOMATED_NUMBER_STEPS = [
  "waiting_for_connection",
  "waiting_for_number",
  "waiting_for_number_confirmation",
] as const;

export function defaultNumberAutomationDeps(admin: Admin): NumberAutomationDeps {
  const raw = (process.env["PROVISIONING_NUMBER_MODE"] ?? "off").trim();
  const mode: NumberMode = raw === "pool" || raw === "purchase" ? raw : "off";
  return {
    mode,
    sharedConnectionId: process.env["SARVAM_SHARED_CONNECTION_ID"]?.trim() || null,
    buy: async () => {
      const { getTelephonyAdapter } = await import("./telephony.server.ts");
      const vobiz = getTelephonyAdapter("vobiz");
      if (!vobiz)
        throw new Error("Vobiz is not configured: numbers cannot be bought automatically.");
      return vobiz.provisionNumber({ country: "IN" });
    },
    assign: async (numberId, orgId) => {
      const { assignNumberToOrganization } = await import("./phone-number-assignment.server.ts");
      return assignNumberToOrganization(admin, { numberId, toOrgId: orgId, expectedOrgId: null });
    },
    connect: async () => (await import("./sarvam-mcp.server.ts")).connectedSarvam(admin),
  };
}

type Outcome = { runId: string; step: string; did: string };

async function event(
  admin: Admin,
  run: { id: string; organization_id: string },
  name: string,
  detail: Record<string, unknown>,
) {
  const { error } = await admin.from("provisioning_run_events").insert({
    run_id: run.id,
    organization_id: run.organization_id,
    step: "assigning_number",
    event: name,
    detail: { via: "number_automation", ...detail } as never,
  });
  if (error) throw error;
}

export async function autoPrepareNumbers(
  admin: Admin,
  options: { deps?: NumberAutomationDeps; max?: number } = {},
): Promise<{ done: Outcome[]; skipped: Outcome[] }> {
  const deps = options.deps ?? defaultNumberAutomationDeps(admin);
  const { data: rows, error } = await admin
    .from("provisioning_runs")
    .select("id, organization_id, current_step, trigger, diagnostics")
    .eq("status", "waiting")
    .in("current_step", [...AUTOMATED_NUMBER_STEPS])
    .order("updated_at", { ascending: true })
    .limit(20);
  if (error) throw error;
  const runs = (rows ?? []).filter(
    (r) =>
      (r.diagnostics as { authorized?: unknown } | null)?.authorized === true &&
      !isProtectedCustomer(r.organization_id),
  );
  const done: Outcome[] = [];
  const skipped: Outcome[] = [];
  let sarvam: Awaited<ReturnType<NumberAutomationDeps["connect"]>> | undefined;

  for (const run of runs.slice(0, options.max ?? 5)) {
    const step = run.current_step as (typeof AUTOMATED_NUMBER_STEPS)[number];
    const out = (did: string, ok = true) =>
      (ok ? done : skipped).push({ runId: run.id, step, did });
    try {
      if (step === "waiting_for_connection") {
        if (!deps.sharedConnectionId) {
          out("no shared Sarvam connection configured", false);
          continue;
        }
        const { registerSarvamConnectionRow } = await import("./sarvam-connection-row.server.ts");
        await registerSarvamConnectionRow(admin, {
          orgId: run.organization_id,
          providerConnectionId: deps.sharedConnectionId,
          label: "ClickAI shared connection",
        });
        await event(admin, run, "connection_registered", {
          provider_connection_id: deps.sharedConnectionId,
        });
        out("registered the shared connection");
      } else if (step === "waiting_for_number") {
        if (deps.mode === "off") {
          out("automatic numbers are off", false);
          continue;
        }
        out(await assignNumber(admin, run, deps));
      } else {
        if (sarvam === undefined) sarvam = await deps.connect();
        if (!sarvam) {
          out("Sarvam is not connected", false);
          continue;
        }
        const r = await confirmNumber(admin, run, sarvam);
        out(r.did, r.ok);
      }
    } catch (e) {
      out(`error: ${(e as Error).message}`, false);
    }
  }
  return { done, skipped };
}

async function assignNumber(
  admin: Admin,
  run: { id: string; organization_id: string; trigger: string },
  deps: NumberAutomationDeps,
): Promise<string> {
  const free = async () => {
    const { data, error } = await admin
      .from("phone_numbers")
      .select("id, e164")
      .is("organization_id", null)
      .eq("provider", "sarvam")
      .eq("status", "available")
      .order("created_at", { ascending: true })
      .limit(1);
    if (error) throw error;
    return data?.[0] ?? null;
  };
  let pick = await free();
  if (!pick) {
    if (deps.mode !== "purchase") return "the pool has no free Sarvam number";
    // Only for a customer who paid; one purchase per customer, and never twice after a crash.
    if (run.trigger !== "setup_fee") return "not bought: the job was not started by a payment";
    const { data: earlier, error } = await admin
      .from("provisioning_run_events")
      .select("event")
      .eq("organization_id", run.organization_id)
      .in("event", ["number_purchase_started", "number_purchase_recorded"]);
    if (error) throw error;
    if (earlier?.some((e) => e.event === "number_purchase_started"))
      throw new Error(
        earlier.some((e) => e.event === "number_purchase_recorded")
          ? "a number was already bought for this customer; assign it by hand"
          : "an earlier purchase did not finish: check the Vobiz account and import the number by hand",
      );
    await event(admin, run, "number_purchase_started", {});
    const bought = await deps.buy();
    const { data: row, error: insErr } = await admin
      .from("phone_numbers")
      .insert({
        organization_id: null,
        e164: bought.e164,
        display_number: bought.displayNumber,
        country: "IN",
        provider: "sarvam",
        provider_number_id: bought.providerNumberId,
        status: "available",
        inbound_enabled: false,
        outbound_enabled: false,
        monthly_price: bought.monthlyPrice,
        purchased_at: new Date().toISOString(),
      })
      .select("id, e164")
      .single();
    if (insErr) throw insErr;
    await event(admin, run, "number_purchase_recorded", { e164: bought.e164 });
    pick = row;
  }
  await deps.assign(pick.id, run.organization_id);
  await event(admin, run, "number_assigned", { e164: pick.e164 });
  return `assigned ${pick.e164}`;
}

async function confirmNumber(
  admin: Admin,
  run: { id: string; organization_id: string },
  sarvam: { mcp: SarvamMcp; actor: string },
): Promise<{ ok: boolean; did: string }> {
  const [{ data: number, error: nErr }, { data: conn, error: cErr }] = await Promise.all([
    admin
      .from("phone_numbers")
      .select("id, e164, provider_deployment_id, sarvam_number_confirmed_at")
      .eq("organization_id", run.organization_id)
      .eq("provider", "sarvam")
      .neq("status", "released")
      .maybeSingle(),
    admin
      .from("telephony_connections")
      .select("provider_connection_id")
      .eq("organization_id", run.organization_id)
      .eq("provider", "sarvam")
      .maybeSingle(),
  ]);
  if (nErr) throw nErr;
  if (cErr) throw cErr;
  if (!number || !conn?.provider_connection_id)
    return { ok: false, did: "no number or connection" };
  if (number.provider_deployment_id || number.sarvam_number_confirmed_at)
    return { ok: false, did: "already confirmed" };
  const connectionId = conn.provider_connection_id;
  const deployable = async () => {
    const r = (await sarvam.mcp.call("telephony", {
      operation: "check_numbers",
      id: connectionId,
      params: { phone_numbers: [number.e164] },
    })) as { deployable?: string[] };
    return (r.deployable ?? []).includes(number.e164);
  };
  let onboarded = false;
  if (!(await deployable())) {
    const free = (await sarvam.mcp.call("telephony", {
      operation: "list_numbers",
      id: connectionId,
      params: { free_only: true },
      fetch_all: true,
    })) as { items?: { phone_number?: string; e164?: string }[] };
    const inAccount = (free.items ?? []).some((i) => (i.phone_number ?? i.e164) === number.e164);
    if (!inAccount)
      return {
        ok: false,
        did: `${number.e164} is neither onboarded nor in the provider account of connection ${connectionId}`,
      };
    await sarvam.mcp.call("configure_endpoint", {
      connection_id: connectionId,
      phone_numbers: [number.e164],
    });
    onboarded = true;
    if (!(await deployable()))
      return { ok: false, did: `${number.e164} was onboarded but Sarvam does not list it yet` };
  }
  const { data: updated, error } = await admin
    .from("phone_numbers")
    .update({
      sarvam_number_confirmed_at: new Date().toISOString(),
      sarvam_number_confirmed_by: sarvam.actor,
    })
    .eq("id", number.id)
    .eq("organization_id", run.organization_id)
    .is("provider_deployment_id", null)
    .is("sarvam_number_confirmed_at", null)
    .select("id");
  if (error) throw error;
  if (!updated?.length) return { ok: false, did: "the number changed meanwhile" };
  await event(admin, run, "number_confirmed", {
    e164: number.e164,
    onboarded,
    checked_with: "check_numbers",
  });
  return { ok: true, did: `${onboarded ? "onboarded and " : ""}confirmed ${number.e164}` };
}
