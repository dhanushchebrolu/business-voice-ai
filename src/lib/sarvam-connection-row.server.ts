import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

/**
 * The customer's Sarvam connection row (one per customer and provider), and their Sarvam numbers
 * linked to it. Shared by the admin "Register connection" action and the scheduled number
 * automation (number-automation.server.ts). Callers own authorization and auditing.
 */
export async function registerSarvamConnectionRow(
  supabaseAdmin: SupabaseClient<Database>,
  input: { orgId: string; providerConnectionId: string; label: string | null },
): Promise<{
  connectionRowId: string;
  oldValue: { provider_connection_id: string | null; label: string | null } | null;
}> {
  // One row per (org, provider) — an admin re-running this for an org
  // that already has a sarvam connection updates it in place rather than
  // accumulating duplicate rows.
  const { data: existing } = await supabaseAdmin
    .from("telephony_connections")
    .select("id, provider_connection_id, label")
    .eq("organization_id", input.orgId)
    .eq("provider", "sarvam")
    .maybeSingle();

  let connectionRowId: string;
  let oldValue: { provider_connection_id: string | null; label: string | null } | null = null;

  if (existing) {
    oldValue = { provider_connection_id: existing.provider_connection_id, label: existing.label };
    const { error } = await supabaseAdmin
      .from("telephony_connections")
      .update({
        provider_connection_id: input.providerConnectionId,
        label: input.label ?? existing.label,
        status: "connected",
      })
      .eq("id", existing.id);
    if (error) {
      if ((error as { code?: string }).code === "23505")
        throw new Error("This Sarvam connection ID is already registered for this customer.");
      throw error;
    }
    connectionRowId = existing.id;
  } else {
    const { data: row, error } = await supabaseAdmin
      .from("telephony_connections")
      .insert({
        organization_id: input.orgId,
        provider: "sarvam",
        provider_connection_id: input.providerConnectionId,
        label: input.label ?? null,
        status: "connected",
      })
      .select("id")
      .single();
    if (error) {
      if ((error as { code?: string }).code === "23505")
        throw new Error("This Sarvam connection ID is already registered for this customer.");
      throw error;
    }
    connectionRowId = row.id;
  }

  // Sarvam numbers assigned before the connection existed get it now (same org only).
  const { error: linkError } = await supabaseAdmin
    .from("phone_numbers")
    .update({ connection_id: connectionRowId })
    .eq("organization_id", input.orgId)
    .eq("provider", "sarvam")
    .is("connection_id", null)
    .neq("status", "released");
  if (linkError) throw linkError;

  return { connectionRowId, oldValue };
}
