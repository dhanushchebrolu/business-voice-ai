import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PermanentJobError, type EnqueueInput, type Job, type QueueStore } from "./queue.server.ts";
import { runDueJobs } from "./runner.server.ts";
import { periodicJobs, runScheduledTick } from "./scheduler.server.ts";
import { buildJobHandlers, CAMPAIGN_DISPATCH_CLAIM_WINDOW_MS } from "./handlers.server.ts";

/** In-memory queue with the SQL functions' semantics (idempotency, fencing, dead-letter). */
class FakeStore implements QueueStore {
  jobs = new Map<string, Job & { done?: string }>();
  failures: { id: string; retryable: boolean }[] = [];
  completeReturns = true;
  private seq = 0;
  async enqueue(input: EnqueueInput) {
    for (const j of this.jobs.values())
      if (j.idempotency_key === input.idempotencyKey) return { id: j.id, created: false };
    const id = `job-${++this.seq}`;
    this.jobs.set(id, {
      id,
      kind: input.kind,
      payload: (input.payload ?? {}) as never,
      idempotency_key: input.idempotencyKey,
      organization_id: input.organizationId ?? null,
      status: "queued",
      attempts: 0,
      max_attempts: input.maxAttempts ?? 5,
    } as unknown as Job);
    return { id, created: true };
  }
  async claim(worker: string, limit: number) {
    const due = [...this.jobs.values()].filter((j) => j.status === "queued").slice(0, limit);
    for (const j of due)
      Object.assign(j, { status: "running", locked_by: worker, attempts: j.attempts + 1 });
    return due.map((j) => ({ ...j }));
  }
  async complete(id: string, worker: string) {
    const j = this.jobs.get(id)!;
    if (!this.completeReturns || j.locked_by !== worker) return false;
    j.status = "succeeded";
    return true;
  }
  async fail(id: string, worker: string, _error: string, retryable: boolean) {
    const j = this.jobs.get(id)!;
    this.failures.push({ id, retryable });
    if (j.locked_by !== worker) return "not_owner";
    j.status = retryable && j.attempts < j.max_attempts ? "parked" : "dead"; // parked: not re-claimed in this run
    return j.status === "dead" ? "dead" : "queued";
  }
}

describe("runDueJobs", () => {
  test("completes, retries, dead-letters permanent errors and unknown kinds", async () => {
    const store = new FakeStore();
    await store.enqueue({ kind: "ok", idempotencyKey: "a" });
    await store.enqueue({ kind: "flaky", idempotencyKey: "b" });
    await store.enqueue({ kind: "bad", idempotencyKey: "c" });
    await store.enqueue({ kind: "nobody.handles.this", idempotencyKey: "d" });
    const summary = await runDueJobs(store, {
      worker: "w1",
      budgetMs: 5_000,
      handlers: {
        ok: async () => ({ fine: true }),
        flaky: async () => {
          throw new Error("temporary");
        },
        bad: async () => {
          throw new PermanentJobError("invalid payload");
        },
      },
    });
    assert.equal(summary.succeeded, 1);
    assert.equal(summary.retried, 1);
    assert.equal(summary.dead, 2);
    assert.deepEqual(
      store.failures.map((f) => f.retryable),
      [true, false, false],
    );
  });

  test("a job that outlives its timeout fails and is retried, not left running", async () => {
    const store = new FakeStore();
    await store.enqueue({ kind: "slow", idempotencyKey: "s" });
    const summary = await runDueJobs(store, {
      worker: "w1",
      budgetMs: 5_000,
      jobTimeoutMs: 20,
      handlers: { slow: () => new Promise((r) => setTimeout(r, 500)) },
    });
    assert.equal(summary.retried, 1);
    assert.equal(store.jobs.get("job-1")!.status, "parked");
  });

  test("a lost lease is reported, never counted as success", async () => {
    const store = new FakeStore();
    store.completeReturns = false;
    await store.enqueue({ kind: "ok", idempotencyKey: "x" });
    const summary = await runDueJobs(store, {
      worker: "w1",
      budgetMs: 5_000,
      handlers: { ok: async () => {} },
    });
    assert.equal(summary.succeeded, 0);
    assert.equal(summary.lostLease, 1);
  });

  test("stops claiming once the time budget is spent", async () => {
    const store = new FakeStore();
    for (let i = 0; i < 30; i++) await store.enqueue({ kind: "ok", idempotencyKey: `k${i}` });
    let t = 0;
    const summary = await runDueJobs(store, {
      worker: "w1",
      budgetMs: 100,
      batchSize: 10,
      now: () => (t += 60),
      handlers: { ok: async () => {} },
    });
    assert.equal(summary.claimed, 10);
  });

  test("a kind with its own timeout gets it, its deadline and the request budget; the lease covers it", async () => {
    const leases: number[] = [];
    const store = new (class extends FakeStore {
      override async claim(worker: string, limit: number, leaseSeconds?: number) {
        leases.push(leaseSeconds!);
        return super.claim(worker, limit);
      }
    })();
    await store.enqueue({ kind: "long", idempotencyKey: "l" });
    await store.enqueue({ kind: "short", idempotencyKey: "s" });
    const seen: Record<string, { deadline: number; left: number }> = {};
    const handler =
      (kind: string) =>
      async (_j: Job, ctx?: { deadline: number; subrequestsLeft: () => number }) => {
        seen[kind] = { deadline: ctx!.deadline, left: ctx!.subrequestsLeft() };
      };
    await runDueJobs(store, {
      worker: "w1",
      budgetMs: 5_000,
      jobTimeoutMs: 20_000,
      jobTimeoutsMs: { long: 45_000 },
      now: () => 1_000,
      subrequestsLeft: () => 7,
      handlers: { long: handler("long"), short: handler("short") },
    });
    assert.deepEqual(seen, {
      long: { deadline: 46_000, left: 7 },
      short: { deadline: 21_000, left: 7 },
    });
    assert.equal(leases[0], 75, "the lease outlives the longest timeout");
  });
});

describe("per-invocation request budget", () => {
  test("counts every fetch after the counter is installed once, per budget", async () => {
    const { installSubrequestCounter, startSubrequestBudget } =
      await import("./invocation-budget.ts");
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("ok")) as typeof fetch;
    try {
      installSubrequestCounter();
      installSubrequestCounter(); // idempotent: a second install does not count twice
      const budget = startSubrequestBudget(50);
      await fetch("https://example.test/a");
      await fetch("https://example.test/b");
      assert.equal(budget.left(), 48);
      const next = startSubrequestBudget(50);
      await fetch("https://example.test/c");
      assert.equal(next.left(), 49, "a new invocation starts from its own count");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("scheduled tick", () => {
  test("periodic job keys are stable within their bucket, so overlapping ticks enqueue once", () => {
    const a = periodicJobs(new Date("2026-11-11T10:02:05Z"));
    const b = periodicJobs(new Date("2026-11-11T10:04:59Z"));
    const c = periodicJobs(new Date("2026-11-11T10:05:00Z"));
    const key = (jobs: typeof a, kind: string) => jobs.find((j) => j.kind === kind)!.idempotencyKey;
    assert.equal(key(a, "sweep.sarvam_reconcile"), key(b, "sweep.sarvam_reconcile"));
    assert.notEqual(key(b, "sweep.sarvam_reconcile"), key(c, "sweep.sarvam_reconcile"));
    assert.notEqual(key(a, "sweep.call_finalization"), key(b, "sweep.call_finalization"));
    assert.equal(key(a, "jobs.prune"), "jobs.prune:2026-11-11");
    assert.notEqual(key(a, "campaign.dispatch"), key(b, "campaign.dispatch"), "once a minute");
    assert.equal(key(a, "campaign.dispatch"), "campaign.dispatch:2026-11-11T10:02");
    assert.ok(!a.some((j) => /payment/.test(j.kind)), "no payment work is scheduled");
  });

  test("a tick enqueues sweeps once, runs them and raises an alert for dead letters", async () => {
    const store = new FakeStore();
    const statsRows = [{ kind: "x", status: "dead", jobs: 1, oldest_due_seconds: null }];
    const supabaseAdmin = { rpc: async () => ({ data: statsRows, error: null }) } as never;
    const ran: string[] = [];
    const handlers = Object.fromEntries(
      [
        "sweep.sarvam_campaign_stop",
        "sweep.call_finalization",
        "campaign.dispatch",
        "sweep.provisioning_retry",
        "sweep.sarvam_reconcile",
        "sweep.call_outcome_reconcile",
        "sweep.handoff_transfer_reconcile",
        "sweep.call_analysis",
        "sweep.call_variable_retention",
        "jobs.prune",
      ].map((k) => [
        k,
        async () => {
          ran.push(k);
        },
      ]),
    );
    const now = new Date("2026-11-11T10:00:30Z");
    const first = await runScheduledTick({ supabaseAdmin, store, handlers, now });
    const second = await runScheduledTick({ supabaseAdmin, store, handlers, now });
    assert.equal(first.enqueued.length, 10);
    assert.equal(second.enqueued.length, 0, "same bucket: nothing new");
    assert.deepEqual(ran.sort(), [
      "campaign.dispatch",
      "jobs.prune",
      "sweep.call_analysis",
      "sweep.call_finalization",
      "sweep.call_outcome_reconcile",
      "sweep.call_variable_retention",
      "sweep.handoff_transfer_reconcile",
      "sweep.provisioning_retry",
      "sweep.sarvam_campaign_stop",
      "sweep.sarvam_reconcile",
    ]);
    assert.equal(first.health.alert, true);
  });
});

describe("handlers", () => {
  test("only the expected kinds exist: campaign dispatch, no payment expiry", () => {
    const handlers = buildJobHandlers({ supabaseAdmin: {} as never, store: new FakeStore() });
    assert.deepEqual(Object.keys(handlers).sort(), [
      "call.finalize",
      "campaign.dispatch",
      "jobs.prune",
      "sarvam.reconcile_call",
      "sweep.call_analysis",
      "sweep.call_finalization",
      "sweep.call_outcome_reconcile",
      "sweep.call_variable_retention",
      "sweep.handoff_transfer_reconcile",
      "sweep.provisioning_retry",
      "sweep.sarvam_campaign_stop",
      "sweep.sarvam_reconcile",
    ]);
  });

  test("the analysis sweep runs every minute and reports what it did", async () => {
    const a = periodicJobs(new Date("2026-11-25T10:00:10Z"));
    const b = periodicJobs(new Date("2026-11-25T10:01:10Z"));
    const key = (jobs: ReturnType<typeof periodicJobs>) =>
      jobs.find((j) => j.kind === "sweep.call_analysis")!.idempotencyKey;
    assert.notEqual(key(a), key(b), "a new job each minute");
    let at: Date | null = null;
    const handlers = buildJobHandlers({
      supabaseAdmin: {} as never,
      store: new FakeStore(),
      now: () => new Date("2026-11-25T10:00:00Z"),
      analyzeCalls: async (now) => {
        at = now;
        return { considered: 2, analyzed: 2 };
      },
    });
    assert.deepEqual(await handlers["sweep.call_analysis"]!({ payload: {} } as Job), {
      considered: 2,
      analyzed: 2,
    });
    assert.equal(at!.toISOString(), "2026-11-25T10:00:00.000Z");
  });

  test("the variable retention sweep runs hourly and reports what it cleared", async () => {
    const a = periodicJobs(new Date("2026-11-18T10:05:00Z"));
    const b = periodicJobs(new Date("2026-11-18T10:55:00Z"));
    const c = periodicJobs(new Date("2026-11-18T11:00:00Z"));
    const key = (jobs: typeof a) =>
      jobs.find((j) => j.kind === "sweep.call_variable_retention")!.idempotencyKey;
    assert.equal(key(a), key(b), "once an hour");
    assert.notEqual(key(b), key(c));
    const handlers = buildJobHandlers({
      supabaseAdmin: {} as never,
      store: new FakeStore(),
      now: () => new Date("2026-11-18T10:00:00Z"),
      expireVariables: async () => ({ inboundCleared: 2, outboundCleared: 1 }),
    });
    assert.deepEqual(await handlers["sweep.call_variable_retention"]!({ payload: {} } as Job), {
      inboundCleared: 2,
      outboundCleared: 1,
    });
  });

  test("the outcome reconcile sweep runs the recovery and reports its summary", async () => {
    let at: Date | null = null;
    const handlers = buildJobHandlers({
      supabaseAdmin: {} as never,
      store: new FakeStore(),
      now: () => new Date("2026-11-18T10:00:00Z"),
      reconcileOutcomes: async (now) => {
        at = now;
        return { candidates: 1, recorded: 1 };
      },
    });
    assert.deepEqual(await handlers["sweep.call_outcome_reconcile"]!({ payload: {} } as Job), {
      candidates: 1,
      recorded: 1,
    });
    assert.equal(at!.toISOString(), "2026-11-18T10:00:00.000Z");
  });

  test("a reconcile or finalize job without a call id is a permanent error", async () => {
    const handlers = buildJobHandlers({ supabaseAdmin: {} as never, store: new FakeStore() });
    for (const kind of ["sarvam.reconcile_call", "call.finalize"])
      await assert.rejects(handlers[kind]!({ payload: {} } as Job), PermanentJobError);
  });

  test("the reconcile sweep enqueues each unresolved call at most once per hour", async () => {
    const store = new FakeStore();
    const rows = [
      { id: "c1", organization_id: "o1" },
      { id: "c2", organization_id: "o2" },
    ];
    const query = {
      select: () => query,
      eq: () => query,
      in: () => query,
      or: () => query,
      not: () => query,
      lt: () => query,
      gt: () => query,
      order: () => query,
      limit: async () => ({ data: rows, error: null }),
    };
    // flagStartsWithoutAttempt's conditional update: one stuck start found.
    const updates: Record<string, unknown>[] = [];
    const update = {
      eq: () => update,
      is: () => update,
      lt: () => update,
      select: async () => ({ data: [{ id: "stuck" }], error: null }),
    };
    // releaseOrphanedCampaignClaims: no abandoned claims here.
    const noClaims = {
      select: () => noClaims,
      eq: () => noClaims,
      lt: () => noClaims,
      limit: async () => ({ data: [], error: null }),
    };
    // staleWebhookClaims: one event past its lease, none at the attempt cap.
    const events = (count: number) => {
      const q: Record<string, unknown> = {};
      Object.assign(q, {
        select: () => q,
        eq: () => q,
        is: () => q,
        or: async () => ({ count, error: null }),
        gte: async () => ({ count: 0, error: null }),
      });
      return q;
    };
    const handlers = buildJobHandlers({
      supabaseAdmin: {
        from: (table: string) =>
          table === "campaign_contacts"
            ? noClaims
            : table === "webhook_events"
              ? events(1)
              : {
                  ...query,
                  update: (patch: Record<string, unknown>) => (updates.push(patch), update),
                },
      } as never,
      store,
      now: () => new Date("2026-11-11T10:20:00Z"),
    });
    const first = await handlers["sweep.sarvam_reconcile"]!({} as Job);
    const again = await handlers["sweep.sarvam_reconcile"]!({} as Job);
    const webhookClaims = { stale: 1, exhausted: 0 };
    assert.deepEqual(first, {
      candidates: 2,
      enqueued: 2,
      unconfirmed: 1,
      releasedClaims: 0,
      webhookClaims,
    });
    assert.deepEqual(again, {
      candidates: 2,
      enqueued: 0,
      unconfirmed: 1,
      releasedClaims: 0,
      webhookClaims,
    });
    assert.equal(updates[0]!["status"], "outcome_unknown");
    const job = [...store.jobs.values()].find((j) => j.idempotency_key.includes("c1"))!;
    assert.equal(job.idempotency_key, "sarvam.reconcile_call:c1:2026-11-11T10");
    assert.equal(job.organization_id, "o1");
  });
});

describe("crash after the effect, before the acknowledgement", () => {
  test("a reconcile job re-run after a crash sees the call final and resolves nothing", async () => {
    const call = {
      id: "call-1",
      organization_id: "org-1",
      provider: "sarvam",
      direction: "outbound",
      status: "initiated",
      provider_call_id: "att-1",
      phone_number_id: "num-1",
      started_at: "2026-11-11T10:00:00Z",
    };
    const rows: Record<string, unknown> = {
      call_logs: call,
      phone_numbers: { organization_id: "org-1", agent_config_id: "agent-1" },
      agent_configs: { organization_id: "org-1", sarvam_app_id: "app-x" },
    };
    const supabaseAdmin = {
      from(table: string) {
        const q = {
          select: () => q,
          eq: () => q,
          maybeSingle: async () => ({ data: rows[table] ?? null, error: null }),
        };
        return q;
      },
    } as never;
    let resolutions = 0;
    const store = new FakeStore();
    const handlers = buildJobHandlers({
      supabaseAdmin,
      store,
      reconcile: {
        findAttempt: async () => ({
          attemptId: "att-1",
          interactionId: "20261111/x",
          connectivityStatus: "connected",
          durationSeconds: 30,
          nextActionStatus: "UNKNOWN",
          failureReason: null,
          appVersion: 2,
          attemptedAt: null,
        }),
        verifyDuration: async () => undefined,
        resolve: async () => {
          resolutions++;
          call.status = "completed"; // the effect commits
        },
        now: () => new Date("2026-11-11T11:00:00Z"),
      },
    });
    const { id } = await store.enqueue({
      kind: "sarvam.reconcile_call",
      idempotencyKey: "r1",
      payload: { callId: "call-1" },
    });

    // Run 1: claim and execute, then the runner dies before complete_job.
    const [claimed] = await store.claim("runner-1", 10);
    const first = await handlers["sarvam.reconcile_call"]!(claimed!);
    assert.equal((first as { state: string }).state, "resolved");
    // Lease expiry makes it claimable again (the SQL does this; the fake models it).
    store.jobs.get(id)!.status = "queued";

    // Run 2 by another runner.
    const summary = await runDueJobs(store, { worker: "runner-2", budgetMs: 5_000, handlers });
    assert.equal(summary.succeeded, 1);
    assert.equal(resolutions, 1, "resolved exactly once across the crash");
    assert.equal(store.jobs.get(id)!.status, "succeeded");
  });
});

describe("campaign.dispatch job", () => {
  async function runWithSetting(value: string | undefined) {
    const now = new Date("2026-11-17T10:00:00Z");
    const seen: { deadline: number }[] = [];
    const handlers = buildJobHandlers({
      supabaseAdmin: {} as never,
      store: new FakeStore(),
      now: () => now,
      dispatchCampaigns: async (options) => {
        seen.push(options);
        return { contactsDialed: 0 };
      },
    });
    const prior = process.env["CAMPAIGN_DISPATCH_ENABLED"];
    if (value === undefined) delete process.env["CAMPAIGN_DISPATCH_ENABLED"];
    else process.env["CAMPAIGN_DISPATCH_ENABLED"] = value;
    try {
      const result = await handlers["campaign.dispatch"]!({ payload: {} } as Job);
      return { result, seen, now };
    } finally {
      if (prior === undefined) delete process.env["CAMPAIGN_DISPATCH_ENABLED"];
      else process.env["CAMPAIGN_DISPATCH_ENABLED"] = prior;
    }
  }

  for (const value of [undefined, "", "  ", "false", "FALSE", "0", "yes", "1", "enabled"])
    test(`dispatch stays off when CAMPAIGN_DISPATCH_ENABLED is ${JSON.stringify(value) ?? "unset"}`, async () => {
      const { result, seen } = await runWithSetting(value);
      assert.deepEqual(result, { skipped: "disabled" });
      assert.equal(seen.length, 0, "the dispatcher is never called");
    });

  for (const value of ["true", "TRUE", " true "])
    test(`dispatch runs when CAMPAIGN_DISPATCH_ENABLED is ${JSON.stringify(value)}, with a claim deadline`, async () => {
      const { result, seen, now } = await runWithSetting(value);
      assert.deepEqual(result, { contactsDialed: 0 });
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.deadline, now.getTime() + CAMPAIGN_DISPATCH_CLAIM_WINDOW_MS);
    });

  test("the outbound kill switch stops dispatch even when it is enabled", async () => {
    const prior = process.env["OUTBOUND_CALLING_DISABLED"];
    process.env["OUTBOUND_CALLING_DISABLED"] = "true";
    try {
      const { result, seen } = await runWithSetting("true");
      assert.deepEqual(result, { skipped: "outbound_disabled" });
      assert.equal(seen.length, 0, "the dispatcher is never called");
    } finally {
      if (prior === undefined) delete process.env["OUTBOUND_CALLING_DISABLED"];
      else process.env["OUTBOUND_CALLING_DISABLED"] = prior;
    }
  });

  test("the claim window leaves room for one Sarvam request inside the job timeout", () => {
    assert.ok(CAMPAIGN_DISPATCH_CLAIM_WINDOW_MS + 15_000 < 20_000);
  });

  test("overlapping ticks in the same minute enqueue one dispatch job", async () => {
    const store = new FakeStore();
    const supabaseAdmin = { rpc: async () => ({ data: [], error: null }) } as never;
    let runs = 0;
    const handlers = {
      "campaign.dispatch": async () => {
        runs++;
      },
      "sweep.call_finalization": async () => {},
      "sweep.sarvam_reconcile": async () => {},
      "jobs.prune": async () => {},
    };
    await Promise.all([
      runScheduledTick({ supabaseAdmin, store, handlers, now: new Date("2026-11-17T10:00:05Z") }),
      runScheduledTick({ supabaseAdmin, store, handlers, now: new Date("2026-11-17T10:00:40Z") }),
    ]);
    assert.equal(runs, 1);
    await runScheduledTick({
      supabaseAdmin,
      store,
      handlers,
      now: new Date("2026-11-17T10:01:05Z"),
    });
    assert.equal(runs, 2, "the next minute dispatches again");
  });
});
