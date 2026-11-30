import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { memorySupabase } from "./payments/memory-supabase.test-helper.ts";

/**
 * The application side of the admin pause and do-not-call checks: the shared gate every
 * outbound path asks first, and how the database's own refusals reach the dispatcher and the
 * lead screen. The database checks themselves run against PostgreSQL in
 * supabase/migrations/closed_customer_outbound_guards.pg.test.ts.
 */

const CLIENT_SPECIFIER = "@/integrations/supabase/client.server";
const FAKE_CLIENT_MODULE = `
export const supabaseAdmin = new Proxy({}, {
  get(_, prop) { return globalThis.__pauseTestAdmin[prop]; },
});
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === CLIENT_SPECIFIER)
      return {
        url: `data:text/javascript,${encodeURIComponent(FAKE_CLIENT_MODULE)}`,
        shortCircuit: true,
      };
    return nextResolve(specifier, context);
  },
});

const { checkTelephonyAccess } = await import("./telephony-guard.server.ts");
const { admitCampaignCall } = await import("./campaign-dispatch.server.ts");

type Row = Record<string, unknown>;
const ORG = "org_1";
const number = (id: string, over: Row = {}): Row => ({
  id,
  organization_id: ORG,
  status: "active",
  inbound_enabled: true,
  outbound_enabled: true,
  metadata: {},
  ...over,
});

/** The gate for number "num_1", with a second number of the customer beside it. */
function use(others: Row[], opts: { failPauseRead?: boolean; own?: Row } = {}) {
  const db = memorySupabase({
    tables: { phone_numbers: [number("num_1", opts.own), ...others] },
    rpc: { feature_locked: () => false },
  });
  let reads = 0;
  const client = db.client as unknown as {
    from: (table: string) => unknown;
    rpc: (fn: string, args: unknown) => unknown;
  };
  (globalThis as { __pauseTestAdmin?: unknown }).__pauseTestAdmin = {
    rpc: client.rpc.bind(client),
    from: (table: string) => {
      // The gate reads the number first, then every number of the customer for a pause.
      if (table === "phone_numbers" && ++reads === 2 && opts.failPauseRead) {
        const failed = Promise.resolve({ data: null, error: { message: "read failed" } });
        const chain: Record<string, unknown> = {
          then: failed.then.bind(failed),
        };
        chain["select"] = chain["eq"] = () => chain;
        return chain;
      }
      return client.from(table);
    },
  };
}
const gate = (direction: "inbound" | "outbound" = "outbound") =>
  checkTelephonyAccess(ORG, "num_1", direction);
const held = (source: unknown) => ({ metadata: { admin_hold: source } });

describe("the shared outbound gate honours an admin pause", () => {
  test("a pause on any number of the customer refuses outbound calls", async () => {
    use([number("num_2", held({ source: "pause", at: "x", rev: "r" }))]);
    const result = await gate();
    assert.equal(result.allowed, false);
    assert.match(String(result.reason), /paused/i);
  });

  test("a hold that cannot be read counts as a pause", async () => {
    for (const hold of [{}, null, "pause", [], { source: null }]) {
      use([number("num_2", held(hold))]);
      assert.equal((await gate()).allowed, false, JSON.stringify(hold));
    }
  });

  test("the paused number itself, while still marked active, places no call", async () => {
    use([], { own: held({ source: "pause" }) });
    assert.equal((await gate()).allowed, false);
  });

  test("inbound-off, suspended and released numbers and other customers do not pause", async () => {
    use([
      number("num_2", held({ source: "inbound_off" })),
      number("num_3", { ...held({ source: "pause" }), status: "suspended" }),
      number("num_4", { ...held({ source: "pause" }), status: "released" }),
      number("num_5", { ...held({ source: "pause" }), organization_id: "org_2" }),
    ]);
    assert.equal((await gate()).allowed, true);
  });

  test("an unknown pause state refuses: the read fails", async () => {
    use([], { failPauseRead: true });
    assert.equal((await gate()).allowed, false);
  });

  test("an outbound pause does not change how inbound calls are gated", async () => {
    use([number("num_2", held({ source: "pause" }))]);
    assert.equal((await gate("inbound")).allowed, true);
  });
});

describe("campaign admission — the database's pause and do-not-call refusals", () => {
  const request = {
    campaignId: "camp",
    campaignContactId: "cc",
    callId: "call",
    destination: "+919876543210",
    retryAttempt: 0,
    maxInFlight: 1,
    contextReviewedAt: "2026-11-16T09:00:00Z",
    sentObjective: "",
    sentInstructions: "",
  };
  const refusing = (message: string) =>
    ({ rpc: async () => ({ data: null, error: { message } }) }) as never;

  for (const reason of ["opted_out", "admin_paused"])
    test(`${reason} is a refusal with that reason`, async () => {
      assert.deepEqual(
        await admitCampaignCall(refusing(`CUSTOMER_NOT_ELIGIBLE: ${reason}`), request),
        { result: "refused", reason },
      );
    });

  test("any other database error still throws", async () => {
    await assert.rejects(
      admitCampaignCall(refusing("CUSTOMER_NOT_ELIGIBLE: customer_closed"), request),
      /customer_closed/,
    );
  });
});

describe("the lead screen cannot silently clear a do-not-contact lead", () => {
  const source = readFileSync(new URL("../routes/app.leads.tsx", import.meta.url), "utf8");

  test("clearing goes through the audited reversal, with a reason", () => {
    assert.match(source, /"reverse_lead_opt_out"/);
    assert.match(source, /window\.prompt\(/);
    assert.match(source, /"do_not_contact"/);
  });
});
