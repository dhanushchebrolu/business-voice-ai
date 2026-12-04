import { normalizePhoneNumber } from "./phone-number.ts";

/**
 * The owner's typed team number as E.164, or why it is refused. Spaces, dashes, dots and brackets
 * are allowed; the + and country code are required, so a number is never guessed into the wrong
 * country. Shared by the handoff settings form and the server that saves it.
 */
export function parseTeamNumber(
  raw: string,
): { ok: true; e164: string } | { ok: false; error: string } {
  const compact = raw.trim().replace(/[\s().-]/g, "");
  if (!/^\+[1-9]\d{6,14}$/.test(compact))
    return {
      ok: false,
      error:
        "Enter the number in international format: + then the country code, e.g. +91 98765 43210.",
    };
  const parsed = normalizePhoneNumber(compact, null);
  if (!parsed.ok) return { ok: false, error: "That is not a valid phone number." };
  return { ok: true, e164: parsed.e164 };
}
