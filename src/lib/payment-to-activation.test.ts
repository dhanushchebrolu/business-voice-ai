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
    assert.deepEqual(queuedFor, ["org_paid"]);
  });
});
