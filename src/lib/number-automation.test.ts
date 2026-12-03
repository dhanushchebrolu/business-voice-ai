import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runProvisioningPipeline } from "./provisioning-pipeline.server.ts";
import {
  runProvisioning,
  sweepProvisioningRetries,
  type RunProvisioningInput,
} from "./provisioning-runs.server.ts";
import { autoPrepareNumbers, type NumberAutomationDeps } from "./number-automation.server.ts";
import { startProvisioningFromPayment } from "./payment-provisioning.server.ts";
import { ORG, world, deps, num } from "./provisioning-test-world.test-helper.ts";
import type { SarvamMcp } from "./sarvam-mcp.server.ts";

/**
 * A paid customer with no number and no connection: the scheduled passes take a pool number (or
 * buy one), register the shared connection, onboard and confirm the number in Sarvam, and the
 * job carries on to the agent step with no admin action. In-memory database and Sarvam.
 */

type Admin = Parameters<typeof runProvisioning>[0];
const T0 = new Date("2026-12-03T10:00:00Z");
const USER = "00000000-0000-0000-0000-0000000000bb";
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

/** Sarvam's telephony tools for one connection: numbers onboarded, numbers in the account. */
function sarvamTelephony(opts: { onboarded?: string[]; inAccount?: string[] } = {}) {
  const onboarded = new Set(opts.onboarded ?? []);
  const inAccount = new Set(opts.inAccount ?? []);
  const calls: string[] = [];
  const mcp: SarvamMcp = {
    call: async (tool, args) => {
      const op = String(args["operation"] ?? tool);
      calls.push(op);
      const p = (args["params"] ?? {}) as { phone_numbers?: string[] };
      if (op === "check_numbers")
        return { deployable: (p.phone_numbers ?? []).filter((n) => onboarded.has(n)) };
      if (op === "list_numbers")
        return {
          items: [...inAccount].filter((n) => !onboarded.has(n)).map((n) => ({ phone_number: n })),
        };
      if (tool === "configure_endpoint") {
        for (const n of args["phone_numbers"] as string[]) {
          if (!inAccount.has(n)) throw new Error("not in the provider account");
          onboarded.add(n);
        }
        return { ok: true };
      }
      throw new Error(`unexpected ${tool} ${op}`);
    },
  } as SarvamMcp;
  return { mcp, calls, onboarded };
}

function unnumberedCustomer(
  over: Partial<NumberAutomationDeps> = {},
  telephony = sarvamTelephony(),
) {
  const db = world({ appId: null });
  db.tables["provisioning_runs"] = [];
  // No number of their own (it sits in the pool), no connection, nothing confirmed.
  Object.assign(num(db, "num_new"), {
    organization_id: null,
    status: "available",
    sarvam_number_confirmed_at: null,
    created_at: "2026-11-01T00:00:00Z",
  });
  db.tables["telephony_connections"] = db.tables["telephony_connections"]!.filter(
    (c) => c["organization_id"] !== ORG,
  );
  let clock = T0;
  const run = (a: Admin, i: RunProvisioningInput) =>
    runProvisioning(
      a,
      i,
      (x, o, h) => runProvisioningPipeline(x, o, deps(db).d, h.onStep, h),
      () => clock,
    );
  const bought: string[] = [];
  const auto: NumberAutomationDeps = {
    mode: "pool",
    sharedConnectionId: "conn-shared",
    buy: async () => {
      bought.push("+917900000099");
      return {
        e164: "+917900000099",
        providerNumberId: "vb-99",
        displayNumber: "+91 79000 00099",
        monthlyPrice: 500,
      };
    },
    // Stand-in for assignNumberToOrganization (tested on its own): the row it writes.
    assign: async (numberId, orgId) => {
      Object.assign(
        db.tables["phone_numbers"]!.find((n) => n["id"] === numberId)!,
        {
          organization_id: orgId,
          status: "provisioning",
          sarvam_number_confirmed_at: null,
        },
      );
    },
    connect: async () => ({ mcp: telephony.mcp, actor: USER }),
    ...over,
  };
  const tick = async (min: number) => {
    clock = at(min);
    await sweepProvisioningRetries(db.client, { now: clock, run });
    return autoPrepareNumbers(db.client, { deps: auto });
  };
  const job = () => db.tables["provisioning_runs"]![0]!;
  const step = () => String(job()["current_step"]);
  const mine = () => db.tables["phone_numbers"]!.filter((n) => n["organization_id"] === ORG);
  return { db, tick, job, step, mine, bought, telephony };
}

const pay = (w: ReturnType<typeof unnumberedCustomer>) =>
  startProvisioningFromPayment(w.db.client, { organizationId: ORG, paymentId: "pay-1", now: T0 });

describe("number automation", () => {
  test("pool number, shared connection, onboarding and confirmation: no admin action", async () => {
    const tel = sarvamTelephony({ inAccount: ["+917900000002"] });
    const w = unnumberedCustomer({}, tel);
    await pay(w);
    const steps: string[] = [];
    for (let min = 1; min <= 6; min++) {
      await w.tick(min);
      steps.push(w.step());
    }
    assert.ok(steps.includes("waiting_for_number"), steps.join());
    assert.equal(w.mine().length, 1);
    assert.equal(w.mine()[0]!["e164"], "+917900000002");
    assert.ok(w.mine()[0]!["sarvam_number_confirmed_at"], "confirmed through Sarvam");
    assert.equal(w.mine()[0]!["sarvam_number_confirmed_by"], USER);
    assert.ok(tel.onboarded.has("+917900000002"), "onboarded with configure_endpoint");
    assert.ok(
      (w.db.tables["telephony_connections"] ?? []).some(
        (c) => c["organization_id"] === ORG && c["provider_connection_id"] === "conn-shared",
      ),
    );
    assert.match(w.step(), /waiting_for_(integration_credential|agent)/, steps.join());
    const events = (w.db.tables["provisioning_run_events"] ?? []).map((e) => e["event"]);
    for (const e of ["number_assigned", "connection_registered", "number_confirmed"])
      assert.ok(events.includes(e), e);
  });

  test("off by default: the job waits for an admin to assign a number", async () => {
    const w = unnumberedCustomer({ mode: "off" });
    await pay(w);
    await w.tick(1);
    const r = await w.tick(2);
    assert.equal(w.step(), "waiting_for_number");
    assert.deepEqual(r.done, []);
    assert.equal(w.mine().length, 0);
  });

  test("purchase: buys once for a paying customer when the pool is empty, never twice", async () => {
    const tel = sarvamTelephony({ inAccount: ["+917900000099"] });
    const w = unnumberedCustomer({ mode: "purchase" }, tel);
    w.db.tables["phone_numbers"] = w.db.tables["phone_numbers"]!.filter(
      (n) => n["id"] !== "num_new",
    );
    await pay(w);
    for (let min = 1; min <= 6; min++) await w.tick(min);
    assert.deepEqual(w.bought, ["+917900000099"]);
    assert.equal(w.mine()[0]!["e164"], "+917900000099");
    assert.ok(w.mine()[0]!["sarvam_number_confirmed_at"]);
  });

  test("a purchase that did not finish is never repeated", async () => {
    const w = unnumberedCustomer({
      mode: "purchase",
      buy: async () => {
        throw new Error("Vobiz timed out");
      },
    });
    w.db.tables["phone_numbers"] = w.db.tables["phone_numbers"]!.filter(
      (n) => n["id"] !== "num_new",
    );
    await pay(w);
    // The sweep reaches the number step and the pass tries to buy in the same minute.
    const first = await w.tick(1);
    assert.match(first.skipped[0]!.did, /Vobiz timed out/);
    const second = await w.tick(2);
    assert.match(second.skipped[0]!.did, /earlier purchase did not finish/);
    const started = (w.db.tables["provisioning_run_events"] ?? []).filter(
      (e) => e["event"] === "number_purchase_started",
    );
    assert.equal(started.length, 1);
  });

  test("a job not started by a payment never buys", async () => {
    const w = unnumberedCustomer({ mode: "purchase" });
    w.db.tables["phone_numbers"] = w.db.tables["phone_numbers"]!.filter(
      (n) => n["id"] !== "num_new",
    );
    w.db.tables["provisioning_runs"]!.push({
      id: "run-1",
      organization_id: ORG,
      status: "waiting",
      current_step: "waiting_for_number",
      trigger: "customer_activate",
      attempts: 1,
      diagnostics: { authorized: true },
    });
    const r = await autoPrepareNumbers(w.db.client, {
      deps: {
        mode: "purchase",
        sharedConnectionId: null,
        buy: async () => assert.fail("bought"),
        assign: async () => assert.fail("assigned"),
        connect: async () => null,
      },
    });
    assert.match(r.done[0]?.did ?? "", /not started by a payment/);
  });

  test("a number Sarvam does not know is left for a person, with the reason", async () => {
    const w = unnumberedCustomer({}, sarvamTelephony({ inAccount: [] }));
    await pay(w);
    let last: Awaited<ReturnType<typeof w.tick>> | null = null;
    for (let min = 1; min <= 5; min++) last = await w.tick(min);
    assert.equal(w.step(), "waiting_for_number_confirmation");
    assert.match(last!.skipped[0]!.did, /neither onboarded nor in the provider account/);
    assert.equal(w.mine()[0]!["sarvam_number_confirmed_at"], null);
  });

  test("protected customers and unauthorized jobs are never touched", async () => {
    const w = unnumberedCustomer();
    w.db.tables["provisioning_runs"]!.push({
      id: "run-held",
      organization_id: ORG,
      status: "waiting",
      current_step: "waiting_for_number",
      trigger: "admin_retry",
      attempts: 1,
      diagnostics: {},
    });
    const r = await autoPrepareNumbers(w.db.client, {
      deps: {
        mode: "pool",
        sharedConnectionId: "conn-shared",
        buy: async () => assert.fail("bought"),
        assign: async () => assert.fail("assigned"),
        connect: async () => null,
      },
    });
    assert.deepEqual(r, { done: [], skipped: [] });
  });
});
