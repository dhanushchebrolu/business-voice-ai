/**
 * The dashboard's human handoff settings (docs/handoff-enquiries.md, "Owner settings"). The rules,
 * including who may change them (an owner or admin), are in handoff-settings.server.ts.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { HandoffSettings, HandoffSettingsDeps } from "./handoff-settings.server.ts";

export type { HandoffSettings } from "./handoff-settings.server.ts";

async function depsFor(
  context: { supabase: HandoffSettingsDeps["supabase"]; userId: string },
  withCallRecords = false,
): Promise<HandoffSettingsDeps> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  let findInteractionEnd: HandoffSettingsDeps["findInteractionEnd"] = null;
  if (withCallRecords) {
    const { getTelephonyAdapter } = await import("@/lib/telephony.server");
    const { SarvamTelephonyAdapter } = await import("@/lib/telephony/sarvam-provider.server");
    const adapter = getTelephonyAdapter("sarvam");
    if (adapter instanceof SarvamTelephonyAdapter)
      findInteractionEnd = (appId, interactionId, since, until) =>
        adapter.findInteractionEnd(appId, interactionId, since, until);
  }
  return {
    supabase: context.supabase,
    supabaseAdmin,
    userId: context.userId,
    now: new Date(),
    findInteractionEnd,
  };
}

const businessInput = z.object({ businessId: z.string().uuid() });

export const getHandoffSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => businessInput.parse(d))
  .handler(async ({ data, context }): Promise<HandoffSettings> => {
    const { readHandoffSettings } = await import("./handoff-settings.server.ts");
    return readHandoffSettings(await depsFor(context), data.businessId);
  });

const saveInput = z.object({
  businessId: z.string().uuid(),
  enabled: z.boolean(),
  number: z.string().trim().max(30),
});

export const saveHandoffSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => saveInput.parse(d))
  .handler(async ({ data, context }): Promise<HandoffSettings> => {
    const { writeHandoffSettings } = await import("./handoff-settings.server.ts");
    return writeHandoffSettings(await depsFor(context), data);
  });

const verifyInput = z.object({
  businessId: z.string().uuid(),
  /** The owner confirms the team phone rang and was answered: Sarvam reports no leg status. */
  answered: z.literal(true),
});

export const confirmTestTransfer = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => verifyInput.parse(d))
  .handler(async ({ data, context }): Promise<HandoffSettings> => {
    const { verifyHandoffNumber } = await import("./handoff-settings.server.ts");
    return verifyHandoffNumber(await depsFor(context, true), data.businessId);
  });
