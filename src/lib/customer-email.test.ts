import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { emailVoiceAgentLive, resendSender } from "./customer-email.server.ts";
import { notifyVoiceAgentLive } from "./provisioning-runs.server.ts";
import { memorySupabase } from "./payments/memory-supabase.test-helper.ts";

const ORG = "org-1";
function db(owners: { user_id: string; email: string | null }[]) {
  const m = memorySupabase({
    tables: {
      organization_members: owners.map((o, i) => ({
        id: `m${i}`,
        organization_id: ORG,
        user_id: o.user_id,
        role: "owner",
      })),
      notifications: [],
      phone_numbers: [],
    },
  });
  (m.client as { auth?: unknown }).auth = {
    admin: {
      getUserById: async (id: string) => ({
        data: { user: { email: owners.find((o) => o.user_id === id)?.email ?? null } },
      }),
    },
  };
  return m;
}

describe("customer email", () => {
  test("not configured: nothing is sent", async () => {
    const prev = process.env["RESEND_API_KEY"];
    delete process.env["RESEND_API_KEY"];
    assert.equal(resendSender(), null);
    if (prev !== undefined) process.env["RESEND_API_KEY"] = prev;
    const r = await emailVoiceAgentLive(db([]).client, ORG, "b", null);
    assert.deepEqual(r, { sent: 0, skipped: "email not configured" });
  });

  test("every owner with an email gets one; owners without one are skipped", async () => {
    const sent: string[] = [];
    const r = await emailVoiceAgentLive(
      db([
        { user_id: "u1", email: "a@example.test" },
        { user_id: "u2", email: null },
      ]).client,
      ORG,
      "Calls to +91 are answered.",
      async (m) => {
        sent.push(m.to);
      },
    );
    assert.deepEqual(r, { sent: 1 });
    assert.deepEqual(sent, ["a@example.test"]);
  });

  test("a provider error reaches the caller as an error, with the status only", async () => {
    process.env["RESEND_API_KEY"] = "k";
    process.env["EMAIL_FROM"] = "x@example.test";
    try {
      const send = resendSender((async () => new Response("no", { status: 422 })) as never)!;
      await assert.rejects(
        send({ to: "a@example.test", subject: "s", text: "t", idempotencyKey: "i" }),
        /answered 422/,
      );
    } finally {
      delete process.env["RESEND_API_KEY"];
      delete process.env["EMAIL_FROM"];
    }
  });

  test("a failed email never blocks the in-app notification", async () => {
    process.env["RESEND_API_KEY"] = "k";
    process.env["EMAIL_FROM"] = "x@example.test";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as never;
    try {
      const d = db([{ user_id: "u1", email: "a@example.test" }]);
      assert.equal(await notifyVoiceAgentLive(d.client, ORG, null), true);
      assert.equal(d.tables["notifications"]!.length, 1);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env["RESEND_API_KEY"];
      delete process.env["EMAIL_FROM"];
    }
  });
});
