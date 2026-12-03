import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

/**
 * Customer emails, sent through Resend's HTTP API (no SDK). Configured by RESEND_API_KEY and
 * EMAIL_FROM (a sender on a domain verified in Resend); unset: nothing is sent and the in-app
 * notification still stands. A failed send never fails provisioning.
 */

type Admin = SupabaseClient<Database>;
export type EmailMessage = { to: string; subject: string; text: string; idempotencyKey: string };
export type EmailSender = (m: EmailMessage) => Promise<void>;

export function resendSender(fetchImpl: typeof fetch = fetch): EmailSender | null {
  const key = process.env["RESEND_API_KEY"]?.trim();
  const from = process.env["EMAIL_FROM"]?.trim();
  if (!key || !from) return null;
  return async (m) => {
    const r = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        // Resend drops a repeat of the same key: a retried job never emails twice.
        "idempotency-key": m.idempotencyKey,
      },
      body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text }),
    });
    if (!r.ok) throw new Error(`the email provider answered ${r.status}`);
  };
}

/** The workspace owners' sign-in emails. */
export async function ownerEmails(admin: Admin, organizationId: string): Promise<string[]> {
  const { data, error } = await admin
    .from("organization_members")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("role", "owner");
  if (error) throw error;
  const emails: string[] = [];
  for (const m of data ?? []) {
    const { data: u } = await admin.auth.admin.getUserById(m.user_id);
    if (u?.user?.email) emails.push(u.user.email);
  }
  return emails;
}

export async function emailVoiceAgentLive(
  admin: Admin,
  organizationId: string,
  body: string,
  send: EmailSender | null = resendSender(),
): Promise<{ sent: number; skipped?: string }> {
  if (!send) return { sent: 0, skipped: "email not configured" };
  const to = await ownerEmails(admin, organizationId);
  if (!to.length) return { sent: 0, skipped: "no owner email" };
  for (const addr of to)
    await send({
      to: addr,
      subject: "Your AI receptionist is live",
      text: `${body}\n\nYou can see its calls and change its settings in your ClickAI dashboard: https://app.clickai.in`,
      idempotencyKey: `voice-agent-live/${organizationId}/${addr}`,
    });
  return { sent: to.length };
}
