import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runProvisioningPipeline } from "./provisioning-pipeline.server.ts";
import {
  VOICE_AGENT_LIVE_KIND,
  runProvisioning,
  sweepProvisioningRetries,
  type RunProvisioningInput,
} from "./provisioning-runs.server.ts";
import { type WorkOrderDeps } from "./operator-bridge.server.ts";
import { autoBuildAgents, buildCustomerAgent } from "./sarvam-agent-builder.server.ts";
import { startProvisioningFromPayment } from "./payment-provisioning.server.ts";
import { processRazorpayPlatformEvent } from "./payments/razorpay-platform-webhook.server.ts";
import { ORG, snapshot, world, deps, operatorAuth } from "./provisioning-test-world.test-helper.ts";
import { fakeSarvam } from "./sarvam-fake.test-helper.ts";

/**
 * Payment -> provisioning job -> scheduled sweep -> scheduled agent builder -> (console
 * credential step) -> builder registers -> deployment, verification, activation -> customer
 * notified. Real pipeline, job runner, bridge rules and builder; in-memory database, an
 * in-memory Sarvam MCP and the mocked Sarvam deployment REST API. NOT a test against Sarvam.
 */

type Admin = Parameters<typeof runProvisioning>[0];
const T0 = new Date("2026-12-03T10:00:00Z");
const USER = "00000000-0000-0000-0000-0000000000bb";
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function paidCustomer() {
  // ORG with business setup done, number confirmed and a connection; no agent yet; no job.
  const db = world({ appId: null });
  Object.assign(db.tables["agent_voice_language_settings"]![0]!, {
    status: "draft",
    applied_sarvam_app_id: null,
    applied_sarvam_app_version: null,
  });
  db.tables["agent_configs"]![0]!["sarvam_app_version"] = null;
  db.tables["provisioning_runs"] = [];
  const sarvam = fakeSarvam();
  // The deployment REST mock serves whichever agent the builder registered.
  const deployment = {
    get appId() {
      return String(db.tables["agent_configs"]![0]!["sarvam_app_id"] ?? "none");
    },
  };
  const pipe = () => deps(db, { deployment: { appId: deployment.appId } }).d;
  let clock = T0;
  const run = (a: Admin, i: RunProvisioningInput) =>
    runProvisioning(
      a,
      i,
      (x, o, h) => runProvisioningPipeline(x, o, pipe(), h.onStep, h),
      () => clock,
    );
  const bridge: WorkOrderDeps = {
    loadSnapshot: async () => snapshot(),
    baseUrl: "https://clickai.example",
    masterAgentAppId: "Master-agent",
    masterAgentVersion: 2,
    resume: (org) => run(db.client, { organizationId: org, trigger: "admin_retry", force: true }),
  };
  const sweep = (now: Date) => {
    clock = now;
    return sweepProvisioningRetries(db.client, { now, run });
  };
  const autoBuild = (now: Date) => {
    clock = now;
    return autoBuildAgents(db.client, {
      now,
      connect: async () => ({ mcp: sarvam.mcp, actor: USER }),
      deps: async () => bridge,
      build: (a, i) =>
        buildCustomerAgent(a, { ...i, bridgeAuth: async () => operatorAuth(db, i.runId) }),
    });
  };
  const job = () => db.tables["provisioning_runs"]![0]!;
  const notes = () =>
    (db.tables["notifications"] ?? []).filter((n) => n["kind"] === VOICE_AGENT_LIVE_KIND);
  return { db, sarvam, sweep, autoBuild, job, notes };
}

describe("payment to activation (simulated Sarvam)", () => {
  test("a verified setup-fee payment provisions the customer with no admin click; only the console credential step is manual", async () => {
    const w = paidCustomer();
    const queued = await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: T0,
    });
    assert.deepEqual(
      { queued: queued.queued, created: queued.queued && queued.created },
      { queued: true, created: true },
    );
    assert.equal(w.job()["trigger"], "setup_fee");
    assert.equal((w.job()["diagnostics"] as { authorized: boolean }).authorized, true);

    // Next minute: the sweep runs the job up to the agent step.
    await w.sweep(at(1));
    assert.equal(w.job()["status"], "waiting");
    assert.match(String(w.job()["current_step"]), /waiting_for_(integration_credential|agent)/);

    // Same tick: the scheduled builder builds the agent and stops for the console step.
    const first = await w.autoBuild(at(1));
    assert.deepEqual(
      first.built.map((b) => b.outcome),
      ["waiting_for_console_credentials"],
    );
    assert.equal(w.job()["current_step"], "waiting_for_tool_authentication");
    assert.equal(w.sarvam.agents.length, 1);

    // It does not hammer Sarvam while it waits.
    assert.deepEqual((await w.autoBuild(at(2))).built, []);

    // A person selects the credential on the six tools in the Sarvam console.
    w.sarvam.selectInConsole(w.sarvam.agents[0]!.app_id, w.sarvam.secrets[0]!.id);

    // The next due pass commits, verifies, registers; the job deploys, verifies and activates.
    const second = await w.autoBuild(at(7));
    assert.deepEqual(
      second.built.map((b) => b.outcome),
      ["registered"],
    );
    assert.equal(w.job()["status"], "succeeded", JSON.stringify(w.job()["diagnostics"]));
    const number = w.db.tables["phone_numbers"]!.find(
      (n) => n["organization_id"] === ORG && n["provider"] === "sarvam",
    )!;
    assert.equal(number["status"], "active");
    assert.equal(w.notes().length, 1, "customer notified once");
    assert.match(String(w.notes()[0]!["body"]), /\+91/);
    assert.equal(w.sarvam.agents.length, 1, "one agent, never duplicated");

    // Razorpay redelivers the same webhook after activation: nothing changes.
    const redelivered = await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: at(30),
    });
    assert.deepEqual(redelivered, { queued: false, reason: "already_started_by_this_payment" });
    await w.sweep(at(31));
    assert.deepEqual((await w.autoBuild(at(31))).built, []);
    assert.equal(w.job()["status"], "succeeded");
    assert.equal(w.notes().length, 1, "still notified once");
  });

  test("no number and no connection yet: pool number, shared connection, agent, activation, in-app notice and email", async () => {
    const w = paidCustomer();
    // The customer has neither: the number waits in the pool, no connection is registered.
    Object.assign(
      w.db.tables["phone_numbers"]!.find(
        (n) => n["organization_id"] === ORG && n["provider"] === "sarvam",
      )!,
      { organization_id: null, status: "available", sarvam_number_confirmed_at: null },
    );
    w.db.tables["telephony_connections"] = w.db.tables["telephony_connections"]!.filter(
      (c) => c["organization_id"] !== ORG,
    );
    // Sarvam telephony: the number is in the provider account behind the shared connection.
    const onboarded = new Set<string>();
    const telephony = {
      call: async (tool: string, args: Record<string, unknown>) => {
        const p = (args["params"] ?? {}) as { phone_numbers?: string[] };
        if (args["operation"] === "check_numbers")
          return { deployable: (p.phone_numbers ?? []).filter((n) => onboarded.has(n)) };
        if (args["operation"] === "list_numbers")
          return {
            items: w.db.tables["phone_numbers"]!.map((n) => ({ phone_number: n["e164"] })),
          };
        if (tool === "configure_endpoint") {
          for (const n of args["phone_numbers"] as string[]) onboarded.add(n);
          return { ok: true };
        }
        throw new Error(`unexpected ${tool}`);
      },
    } as never;
    // The owner, and the email provider (Resend) behind a stubbed fetch.
    w.db.tables["organization_members"] = [
      { id: "m1", organization_id: ORG, user_id: USER, role: "owner" },
    ];
    (w.db.client as { auth?: unknown }).auth = {
      admin: {
        getUserById: async (id: string) => ({
          data: { user: id === USER ? { email: "owner@example.test" } : null },
        }),
      },
    };
    const emails: { to: string[]; subject: string; key: string | null }[] = [];
    const realFetch = globalThis.fetch;
    const env = { key: process.env["RESEND_API_KEY"], from: process.env["EMAIL_FROM"] };
    process.env["RESEND_API_KEY"] = "test-key";
    process.env["EMAIL_FROM"] = "ClickAI <hello@example.test>";
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      assert.equal(url, "https://api.resend.com/emails");
      const b = JSON.parse(String(init.body));
      const h = new Headers(init.headers);
      emails.push({ to: b.to, subject: b.subject, key: h.get("idempotency-key") });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const { autoPrepareNumbers } = await import("./number-automation.server.ts");
      const numbers = () =>
        autoPrepareNumbers(w.db.client, {
          deps: {
            mode: "pool",
            sharedConnectionId: "conn-shared",
            buy: async () => assert.fail("the pool has a number"),
            assign: async (numberId, orgId) => {
              Object.assign(
                w.db.tables["phone_numbers"]!.find((n) => n["id"] === numberId)!,
                {
                  organization_id: orgId,
                  status: "provisioning",
                },
              );
            },
            connect: async () => ({ mcp: telephony, actor: USER }),
          },
        });
      // What the per-minute job does: sweep, then numbers, then the agent builder.
      const tick = async (min: number) => {
        await w.sweep(at(min));
        await numbers();
        return w.autoBuild(at(min));
      };
      await startProvisioningFromPayment(w.db.client, {
        organizationId: ORG,
        paymentId: "pay-1",
        now: T0,
      });
      let built = false;
      for (let min = 1; min <= 12 && !built; min++)
        built = (await tick(min)).built.some(
          (b) => b.outcome === "waiting_for_console_credentials",
        );
      assert.ok(built, `reached the console step (job at ${String(w.job()["current_step"])})`);
      assert.equal(emails.length, 0, "no email before the agent is live");

      // The one manual step: the credential is selected in the Sarvam console.
      w.sarvam.selectInConsole(w.sarvam.agents[0]!.app_id, w.sarvam.secrets[0]!.id);
      for (let min = 20; min <= 40 && w.job()["status"] !== "succeeded"; min += 6) await tick(min);
      assert.equal(w.job()["status"], "succeeded", JSON.stringify(w.job()["diagnostics"]));
      const mine = w.db.tables["phone_numbers"]!.find((n) => n["organization_id"] === ORG)!;
      assert.equal(mine["status"], "active");
      assert.ok(onboarded.has(String(mine["e164"])), "onboarded in Sarvam");
      assert.equal(w.notes().length, 1);
      assert.deepEqual(emails, [
        {
          to: ["owner@example.test"],
          subject: "Your AI receptionist is live",
          key: `voice-agent-live/${ORG}/owner@example.test`,
        },
      ]);
      // A later pass never emails again.
      await tick(60);
      assert.equal(emails.length, 1);
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of [
        ["RESEND_API_KEY", env.key],
        ["EMAIL_FROM", env.from],
      ] as const)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });

  test("duplicate webhooks for one payment, and a second payment, share one job", async () => {
    const w = paidCustomer();
    const a = await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: T0,
    });
    const b = await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: T0,
    });
    const c = await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-2",
      now: T0,
    });
    assert.equal(a.queued, true);
    assert.deepEqual(b, { queued: false, reason: "already_started_by_this_payment" });
    assert.equal(c.queued && c.created, false, "a second payment reuses the open job");
    assert.equal(w.db.tables["provisioning_runs"]!.length, 1);
  });

  test("a job already running is not disturbed by the payment", async () => {
    const w = paidCustomer();
    w.db.tables["provisioning_runs"]!.push({
      id: "run-busy",
      organization_id: ORG,
      status: "running",
      trigger: "customer_activate",
      attempts: 1,
      diagnostics: { authorized: true },
    });
    const r = await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: T0,
    });
    assert.deepEqual(r, { queued: false, reason: "job_running" });
    assert.equal(w.job()["status"], "running");
  });

  test("a partial failure (Sarvam unreachable mid-build) is retried later and finishes without duplicates", async () => {
    const w = paidCustomer();
    await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: T0,
    });
    await w.sweep(at(1));
    let calls = 0;
    const real = w.sarvam.mcp.call.bind(w.sarvam.mcp);
    w.sarvam.mcp.call = async (tool, args) => {
      // Sarvam goes away after the clone and two tools.
      if (tool === "configure_app_tool" && ++calls > 2) throw new Error("socket hang up");
      return real(tool, args);
    };
    const broken = await w.autoBuild(at(1));
    assert.deepEqual(
      broken.built.map((b) => b.outcome),
      ["failed"],
    );
    assert.equal(w.job()["status"], "waiting", "the job is parked, not failed");
    w.sarvam.mcp.call = real;
    assert.deepEqual((await w.autoBuild(at(5))).built, [], "backs off after a failure");
    const again = await w.autoBuild(at(17));
    assert.deepEqual(
      again.built.map((b) => b.outcome),
      ["waiting_for_console_credentials"],
    );
    assert.equal(w.sarvam.agents.length, 1);
    assert.equal(
      w.sarvam.agents[0]!.tools.length,
      6,
      "the two tools made before the failure were reused",
    );
  });

  test("without a Sarvam connection nothing is attempted and the job keeps waiting", async () => {
    const w = paidCustomer();
    await startProvisioningFromPayment(w.db.client, {
      organizationId: ORG,
      paymentId: "pay-1",
      now: T0,
    });
    await w.sweep(at(1));
    const r = await autoBuildAgents(w.db.client, { now: at(1), connect: async () => null });
    assert.equal(r.skipped, "sarvam_not_connected");
    assert.equal(w.sarvam.calls.length, 0);
  });

  test("the webhook queues the job only for a matched setup-fee capture", async () => {
    const queuedFor: string[] = [];
    const admin = (capture: Record<string, unknown>) =>
      ({
        rpc: async () => ({ data: capture, error: null }),
        from: () => {
          const q = {
            select: () => q,
            eq: () => q,
            in: () => q,
            limit: async () => ({ data: [], error: null }),
            maybeSingle: async () => ({ data: null, error: null }),
            insert: (row: { organization_id: string }) => {
              queuedFor.push(row.organization_id);
              return {
                select: () => ({ single: async () => ({ data: { id: "run-1" }, error: null }) }),
              };
            },
          };
          return q;
        },
      }) as never;
    const event = (id: string) => ({
      event: "payment.captured",
      payload: { payment: { entity: { id, order_id: "order_1", amount: 100, currency: "INR" } } },
    });
    const base = {
      found: true,
      organization_id: "org_paid",
      payment_id: "11111111-1111-1111-1111-111111111111",
    };
    await processRazorpayPlatformEvent(admin({ ...base, purpose: "setup_fee" }), event("p1"));
    await processRazorpayPlatformEvent(admin({ ...base, purpose: "monthly_plan" }), event("p2"));
    await processRazorpayPlatformEvent(
      admin({ ...base, purpose: "setup_fee", mismatch: true }),
      event("p3"),
    );
    await processRazorpayPlatformEvent(admin({ found: false }), event("p4"));
    // A failed payment and a refund never start provisioning.
    for (const name of ["payment.failed", "refund.processed", "refund.failed"])
      await processRazorpayPlatformEvent(admin({ ...base, purpose: "setup_fee" }), {
        ...event("p5"),
        event: name,
      }).catch(() => undefined);
    assert.deepEqual(queuedFor, ["org_paid"]);
  });
});
