import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  HANDOFF_FOLLOWUP_KIND,
  followUpKey,
  followUpNotification,
  queueHandoffFollowUp,
  type HandoffFollowUp,
} from "./handoff-followup.server.ts";
import { HANDOFF_LINES, SAVE_ENQUIRY_TEMPLATE } from "./sarvam-agent-tools-spec.ts";

/** The failed-transfer fallback: docs/handoff-enquiries.md, "Failed-transfer fallback". */

type Row = Record<string, unknown>;

/**
 * The one PostgREST call queueHandoffFollowUp makes (an insert into notifications), with the
 * partial unique index notifications_org_dedupe_key_uidx as PostgreSQL enforces it.
 */
function fakeDb(notifications: Row[], fail?: string) {
  const from = (table: string) => ({
    insert: async (row: Row) => {
      assert.equal(table, "notifications");
      if (fail) return { error: { code: fail, message: "insert failed" } };
      if (
        notifications.some(
          (n) =>
            n["organization_id"] === row["organization_id"] &&
            n["dedupe_key"] === row["dedupe_key"],
        )
      )
        return { error: { code: "23505", message: "duplicate key value" } };
      notifications.push({ id: crypto.randomUUID(), ...row });
      return { error: null };
    },
  });
  return { from } as never;
}

const followUp = (over: Partial<HandoffFollowUp> = {}): HandoffFollowUp => ({
  leadId: "lead-a",
  organizationId: "org-a",
  phone: "+917900690030",
  name: "Dhanush",
  question: "Do you deliver to Singapore?",
  transferring: true,
  ...over,
});

describe("the team follow-up is queued once per enquiry, before the caller is told", () => {
  test("first save notifies the workspace; repeats and failure reports never notify again", async () => {
    const n: Row[] = [];
    assert.equal(await queueHandoffFollowUp(fakeDb(n), followUp()), true);
    assert.equal(await queueHandoffFollowUp(fakeDb(n), followUp()), true, "already queued");
    assert.equal(
      await queueHandoffFollowUp(fakeDb(n), followUp({ question: null })),
      true,
      "the failure report finds it queued",
    );
    assert.equal(n.length, 1);
    assert.equal(n[0]!["organization_id"], "org-a");
    assert.equal(n[0]!["kind"], HANDOFF_FOLLOWUP_KIND);
    assert.equal(n[0]!["dedupe_key"], followUpKey("lead-a"));
  });

  test("concurrent saves on the same call write one notification", async () => {
    const n: Row[] = [];
    const db = fakeDb(n);
    const r = await Promise.all([1, 2, 3].map(() => queueHandoffFollowUp(db, followUp())));
    assert.deepEqual(r, [true, true, true]);
    assert.equal(n.length, 1);
  });

  test("a failed write is never reported as queued; a later save on the call queues it", async () => {
    const n: Row[] = [];
    for (const code of ["57014", "42703", "23503"])
      assert.equal(await queueHandoffFollowUp(fakeDb(n, code), followUp()), false, code);
    assert.equal(n.length, 0);
    assert.equal(await queueHandoffFollowUp(fakeDb(n), followUp()), true);
    assert.equal(n.length, 1);
  });

  test("a thrown error (dropped connection) is not queued", async () => {
    const db = {
      from: () => ({
        insert: async () => {
          throw new Error("connection terminated");
        },
      }),
    } as never;
    assert.equal(await queueHandoffFollowUp(db, followUp()), false);
  });

  test("tenant isolation: each workspace's notification is its own, keyed per workspace", async () => {
    const n: Row[] = [];
    await queueHandoffFollowUp(fakeDb(n), followUp());
    await queueHandoffFollowUp(fakeDb(n), followUp({ leadId: "lead-b", organizationId: "org-b" }));
    assert.deepEqual(
      n.map((x) => `${x["organization_id"]} ${x["dedupe_key"]}`),
      ["org-a handoff:lead-a", "org-b handoff:lead-b"],
    );
  });

  test("the notification keeps the caller's number and question, and never claims an answer", () => {
    const n = followUpNotification(followUp());
    assert.equal(n.title, "Handoff follow-up — outcome unconfirmed");
    assert.match(n.body, /Dhanush, \+917900690030/);
    assert.match(n.body, /Do you deliver to Singapore\?/);
    assert.match(n.body, /ClickAI cannot currently tell whether your team answered/);
    // A transfer the team took is not a callback task: the team closes it in Leads.
    assert.match(
      n.body,
      /If your team already spoke with them, mark the enquiry Contacted in Leads/,
    );
    assert.doesNotMatch(n.body, /busy|unavailable|did not answer|no answer|missed/i);
    assert.doesNotMatch(n.title, /call ?back|missed/i);
    const plain = followUpNotification(followUp({ transferring: false, name: null, phone: null }));
    assert.equal(plain.title, "Handoff follow-up — not connected");
    assert.match(plain.body, /a caller with a hidden number/);
    assert.match(plain.body, /were not connected to your team/);
    assert.doesNotMatch(plain.body, /handed to your team|busy|unavailable/i);
    for (const x of [n, plain])
      assert.match(x.body, /ClickAI will not call or message them itself\./);
  });

  test("queueing the follow-up only writes one notification: no call, message or callback", async () => {
    const touched: string[] = [];
    const n: Row[] = [];
    const db = fakeDb(n) as { from: (t: string) => unknown };
    // Only `from` exists: an rpc, edge function or any other client call would throw, and the
    // follow-up would then report false.
    const spy = { from: (t: string) => (touched.push(`from:${t}`), db.from(t)) } as never;
    assert.equal(await queueHandoffFollowUp(spy, followUp()), true);
    assert.equal(await queueHandoffFollowUp(spy, followUp({ transferring: false })), true);
    assert.deepEqual(touched, ["from:notifications", "from:notifications"]);
    assert.equal(n.length, 1, "the second request, after the transfer failed, adds nothing");
  });
});

/**
 * Renders SAVE_ENQUIRY_TEMPLATE as Sarvam does (Jinja): only the forms it uses —
 * if / elif / else / endif, `and`, `not`, `==` with a string, and bare names.
 */
function render(template: string, vars: Record<string, unknown>): string {
  const truthy = (expr: string): boolean =>
    expr.split(" and ").every((part) => {
      const p = part.trim();
      if (p.startsWith("not ")) return !truthy(p.slice(4));
      const eq = p.match(/^(\w+) == "(.*)"$/);
      if (eq) return vars[eq[1]!] === eq[2];
      return Boolean(vars[p]);
    });
  const tokens = template.split(/({%.*?%})/);
  const out: string[] = [];
  // Per open `if`: [this branch taken, some branch already taken, parent emitting].
  const stack: [boolean, boolean, boolean][] = [];
  const emitting = () => stack.every((s) => s[0]);
  for (const tok of tokens) {
    const tag = tok.match(/^{% (if|elif|else|endif)\s*(.*?) %}$/);
    if (!tag) {
      if (emitting()) out.push(tok);
      continue;
    }
    const [, kw, cond] = tag;
    if (kw === "if") {
      const parent = emitting();
      const take = truthy(cond!);
      stack.push([take, take, parent]);
    } else if (kw === "endif") stack.pop();
    else {
      const top = stack.at(-1)!;
      const take = !top[1] && (kw === "else" || truthy(cond!));
      top[0] = take;
      top[1] ||= take;
    }
  }
  return out.join("");
}

describe("what the caller hears: a callback is promised only when it is queued", () => {
  const promise = /get back to you/;
  const base = { ok: true, saved: true, consent: "accepted", followup_queued: true };

  test("successful transfer: the caller hears the fallback before the blind transfer", () => {
    const r = render(SAVE_ENQUIRY_TEMPLATE, {
      ...base,
      transfer: "start",
      transfer_outcome: "attempted",
    });
    assert.match(r, /^CONNECT NOW/);
    assert.ok(r.includes(HANDOFF_LINES.connecting));
    assert.match(r, /call tool:call_transfer/);
  });

  test("transfer starting but the follow-up is not queued: connect, promise nothing", () => {
    for (const v of [
      { ...base, followup_queued: false },
      { ...base, saved: false, followup_queued: false },
    ]) {
      const r = render(SAVE_ENQUIRY_TEMPLATE, {
        ...v,
        transfer: "start",
        transfer_outcome: "attempted",
      });
      assert.match(r, /^CONNECT NOW/);
      assert.match(r, /call tool:call_transfer/);
      assert.doesNotMatch(r, /say exactly/);
      assert.ok(!r.includes(HANDOFF_LINES.connecting));
    }
  });

  test("the transfer came back failed: unavailable line and the saved enquiry", () => {
    const r = render(SAVE_ENQUIRY_TEMPLATE, {
      ...base,
      transfer: "none",
      transfer_outcome: "failed",
    });
    assert.match(r, /^SAVED, TRANSFER FAILED/);
    assert.ok(r.includes(HANDOFF_LINES.unable));
    assert.doesNotMatch(r, /call_transfer/, "no repeated transfer from the reply");
  });

  test("not connected (off, unverified, refused duplicate) and declined", () => {
    const none = render(SAVE_ENQUIRY_TEMPLATE, {
      ...base,
      transfer: "none",
      transfer_outcome: "not_attempted",
    });
    assert.match(none, /^SAVED, NOT CONNECTED/);
    assert.match(none, promise);
    const declined = render(SAVE_ENQUIRY_TEMPLATE, {
      ...base,
      consent: "declined",
      transfer: "none",
      transfer_outcome: "not_attempted",
    });
    assert.ok(declined.includes(HANDOFF_LINES.declined));
  });

  test("declined: saved, never a callback promise, whatever followup_queued says", () => {
    for (const followup_queued of [false, true]) {
      const r = render(SAVE_ENQUIRY_TEMPLATE, {
        ...base,
        followup_queued,
        consent: "declined",
        transfer: "none",
        transfer_outcome: "not_attempted",
      });
      assert.match(
        r,
        /^SAVED, DECLINED: say exactly: No problem\. I've saved your enquiry for the team\./,
      );
      assert.doesNotMatch(HANDOFF_LINES.declined, /get back|call (you|them)|will contact/i);
      assert.match(r, /Do not say anyone will call them or get back to them/);
      assert.match(r, /If they ask to be called back, follow "Callback request"/);
    }
  });

  test("saved but not queued, or not saved: never a callback promise", () => {
    for (const outcome of ["failed", "not_attempted"]) {
      const r = render(SAVE_ENQUIRY_TEMPLATE, {
        ...base,
        followup_queued: false,
        transfer: "none",
        transfer_outcome: outcome,
      });
      assert.match(r, /^SAVED, NO FOLLOW-UP/);
      assert.ok(r.includes(HANDOFF_LINES.savedOnly));
      assert.doesNotMatch(r.replace("Do not say anyone will get back to them", ""), promise);
    }
    const lost = render(SAVE_ENQUIRY_TEMPLATE, {
      ok: true,
      saved: false,
      followup_queued: false,
      transfer: "none",
    });
    assert.match(lost, /^NOT SAVED/);
  });

  test("the fixed lines and the template never claim a status the provider does not report", () => {
    // Sarvam reports no answered / busy / no-answer status for the team's leg.
    const claims =
      /connected you|is now connected|will answer|busy|unavailable|not available|did not answer|didn't answer|no one answered|nobody answered/i;
    for (const line of Object.values(HANDOFF_LINES)) assert.doesNotMatch(line, claims);
    assert.doesNotMatch(SAVE_ENQUIRY_TEMPLATE, claims);
  });
});
