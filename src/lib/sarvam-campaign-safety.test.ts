import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { launchCampaignFor } from "./campaign-launch.server.ts";
import type { ReadinessDeps } from "./campaign-launch-readiness.server.ts";
import {
  applyOutcomeToCampaignContact,
  maybeCompleteCampaign,
} from "./campaign-dispatch.server.ts";
import { ADMIN_HOLD_KEY } from "./number-line-state.ts";
import { buildJobHandlers } from "./jobs/handlers.server.ts";
import { periodicJobs } from "./jobs/scheduler.server.ts";
import type { Job, QueueStore } from "./jobs/queue.server.ts";
import { memorySupabase } from "./payments/memory-supabase.test-helper.ts";
import * as assignment from "./phone-number-assignment.server.ts";
import * as mode from "./sarvam-outbound-mode.server.ts";
import { getTelephonyAdapter } from "./telephony.server.ts";
import { SarvamTelephonyAdapter } from "./telephony/sarvam-provider.server.ts";
import {
  SARVAM_CAMPAIGN_DISABLED_MESSAGE,
  updateCampaign,
  uploadCohort,
  type SarvamApiClientConfig,
} from "./telephony/sarvam-api-client.server.ts";

/**
 * Campaigns that Sarvam itself paces (created in Sarvam's console) are disabled: ClickAI
 * refuses every start and resume. Closing a customer must still stop them, and a stop counts
 * only when Sarvam confirms it. The real Sarvam client against an in-memory database and a
 * fake Sarvam: nothing is sent to a provider.
 */

type Row = Record<string, unknown>;
const ORG = "org_a";
const OTHER = "org_b";
const ENV = {
  SARVAM_API_KEY: "sk_test_key",
  SARVAM_ORG_ID: "org_1",
  SARVAM_WORKSPACE_ID: "ws_1",
  TELEPHONY_WEBHOOK_BASE_URL: "https://clickai.example",
  SARVAM_WEBHOOK_SECRET: "whsec_test_0123456789abcdef0123456789",
};

interface Hosted {
  campaign_id: string;
  app_id?: string | undefined;
  app_version?: number;
  status?: string | undefined;
  /** Another campaign's id, answered for this one. */
  answersAs?: string;
}

let sarvam: {
  campaigns: Hosted[];
  /** Every change asked for: "sv_1 paused". */
  writes: string[];
  /** How the list answer is shaped; the default is { campaigns: [...] }. */
  listAnswer?: (campaigns: Hosted[]) => unknown;
  /** Every request, before it is answered: "GET list", "GET sv_1", "PATCH sv_1". */
  before: (request: string) => unknown;
  /**
   * What a status change does: applied and answered (default), answered but ignored,
   * rejected (422), applied then the connection lost, or lost before it was applied.
   */
  patch: (id: string, status: string) => "ok" | "ignored" | "reject" | "lost_after" | "lost";
};
let saved: Record<string, string | undefined>;
let originalFetch: typeof fetch;

beforeEach(() => {
  saved = Object.fromEntries(
    [...Object.keys(ENV), "OUTBOUND_CALLING_DISABLED"].map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, ENV);
  delete process.env["OUTBOUND_CALLING_DISABLED"];
  originalFetch = globalThis.fetch;
  sarvam = {
    campaigns: [
      { campaign_id: "sv_1", app_id: "a-out", app_version: 3, status: "paused" },
      { campaign_id: "sv_other", app_id: "b-out", app_version: 1, status: "active" },
    ],
    writes: [],
    before: () => undefined,
    patch: () => "ok",
  };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    await new Promise((r) => setImmediate(r)); // a real call yields, so racers interleave
    if (u.pathname.includes("/deployments")) return json({ items: [] });
    const rest = u.pathname.split("/campaigns")[1]!.split("/").filter(Boolean);
    const id = rest[0] ? decodeURIComponent(rest[0]) : null;
    await sarvam.before(`${method} ${id ?? "list"}`);
    if (!id) {
      const campaigns = sarvam.campaigns.map((c) => ({ ...c }));
      return json(sarvam.listAnswer ? sarvam.listAnswer(campaigns) : { campaigns });
    }
    const c = sarvam.campaigns.find((x) => x.campaign_id === id);
    if (!c) return json({}, 404);
    if (method === "PATCH") {
      const { status } = JSON.parse(String(init!.body)) as { status: string };
      sarvam.writes.push(`${id} ${status}`);
      const how = sarvam.patch(id, status);
      if (how === "reject") return json({ detail: "not possible" }, 422);
      if (status && (how === "ok" || how === "lost_after")) c.status = status;
      if (how === "lost" || how === "lost_after") throw new Error("connection reset");
    }
    return json({ ...c, campaign_id: c.answersAs ?? c.campaign_id });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

const api = () => getTelephonyAdapter("sarvam") as SarvamTelephonyAdapter;
const hosted = (id = "sv_1") => sarvam.campaigns.find((c) => c.campaign_id === id)!;

function world(over: { campaign?: Row; agent?: Row; number?: Row } = {}) {
  const agent = (id: string, org: string, prefix: string, version: number) => ({
    id,
    organization_id: org,
    sarvam_app_id: `${prefix}-in`,
    sarvam_app_version: 1,
    sarvam_outbound_app_id: `${prefix}-out`,
    sarvam_outbound_app_version: version,
    sarvam_outbound_ready_app_id: `${prefix}-out`,
    sarvam_outbound_ready_version: version,
  });
  return memorySupabase({
    tables: {
      organizations: [
        { id: ORG, lifecycle_status: "active" },
        { id: OTHER, lifecycle_status: "active" },
      ],
      agent_configs: [
        { ...agent("agent_a", ORG, "a", 3), ...over.agent },
        agent("agent_b", OTHER, "b", 1),
      ],
      campaigns: [
        {
          id: "camp_1",
          organization_id: ORG,
          agent_config_id: "agent_a",
          phone_number_id: "num_a",
          provider_campaign_id: "sv_1",
          dispatch_mode: "sarvam_campaign",
          status: "draft",
          paused_at: null,
          ...over.campaign,
        },
      ],
      phone_numbers: [
        {
          id: "num_a",
          organization_id: ORG,
          e164: "+917900000002",
          provider: "sarvam",
          status: "active",
          inbound_enabled: false,
          outbound_enabled: true,
          provider_deployment_id: null,
          verified_deployment_id: null,
          metadata: {},
          updated_at: "2026-11-28T00:00:00Z",
          ...over.number,
        },
      ],
      organization_feature_locks: [],
      platform_settings: [],
      call_logs: [],
      campaign_contacts: [],
      audit_logs: [],
    },
  });
}
type World = ReturnType<typeof world>;
const row = (db: World, table: string, i = 0) => db.tables[table]![i]!;
const closeOrg = (db: World, to = "suspended") =>
  (row(db, "organizations")["lifecycle_status"] = to);
const emergencyStop = (db: World) =>
  db.tables["platform_settings"]!.push({
    key: "outbound.calling_paused",
    value: { enabled: true },
  });
const hold = (db: World) =>
  (row(db, "phone_numbers")["metadata"] = {
    [ADMIN_HOLD_KEY]: { source: "pause", at: "2026-11-28T00:00:00Z", rev: "r1" },
  });

const change = (db: World, status: string | undefined, id = "sv_1") =>
  mode.changeSarvamCampaign(db.client, api(), {
    providerCampaignId: id,
    status,
    name: status === undefined ? "New name" : undefined,
  });
const start = (db: World, status = "active") => change(db, status);

/** Every way of asking Sarvam to run a campaign, however it is spelled. */
const START_STATUSES = [
  "active",
  "ACTIVE",
  "  Resume ",
  "resume",
  "resumed",
  "start",
  "started",
  "running",
  "scheduled",
  "in_progress",
  "unpause",
  "paused-no",
  "draft",
  "constructor",
];

/** Refused, with nothing asked of Sarvam to change. */
async function refused(db: World, why: RegExp, status = "active") {
  const r = await start(db, status);
  assert.equal(r.outcome, "refused", `${status}: ${JSON.stringify(r)}`);
  assert.match(r.message ?? "", why);
  assert.deepEqual(sarvam.writes, []);
  assert.equal(hosted().status, "paused");
}

describe("Sarvam-paced campaigns are disabled: every start and resume is refused", () => {
  test("even when everything else is in order", async () => {
    for (const status of START_STATUSES) {
      const r = await start(world(), status);
      assert.deepEqual(r, {
        outcome: "refused",
        organizationId: ORG,
        message: SARVAM_CAMPAIGN_DISABLED_MESSAGE,
      });
    }
    assert.deepEqual([sarvam.writes, hosted().status], [[], "paused"]);
  });

  test("the message names every check that is missing", () => {
    for (const missing of [
      "outbound authorization",
      "opt-outs",
      "billing",
      "calling hours",
      "allowlist",
      "call logging",
    ])
      assert.ok(SARVAM_CAMPAIGN_DISABLED_MESSAGE.includes(missing), missing);
  });

  /** [state, how it is set up, the reason given] */
  const STATES: [string, () => World, RegExp][] = [
    ...(["suspended", "cancelled", "archived"] as const).map(
      (to): [string, () => World, RegExp] => [
        `the customer ${to}`,
        () => {
          const db = world();
          closeOrg(db, to);
          return db;
        },
        /not available for this workspace/,
      ],
    ),
    [
      "the database emergency stop",
      () => {
        const db = world();
        emergencyStop(db);
        return db;
      },
      /emergency stop/,
    ],
    [
      "the platform kill switch",
      () => ((process.env["OUTBOUND_CALLING_DISABLED"] = "true"), world()),
      /paused/,
    ],
    [
      "a locked phone service",
      () => {
        const db = world();
        db.tables["organization_feature_locks"]!.push({
          organization_id: ORG,
          feature: "phone",
          locked: true,
        });
        return db;
      },
      /phone service is locked/,
    ],
    [
      "a number on admin pause",
      () => {
        const db = world();
        hold(db);
        return db;
      },
      /admin pause/,
    ],
    [
      "a hold with no caller number chosen",
      () => {
        const db = world({ campaign: { phone_number_id: null } });
        hold(db);
        return db;
      },
      /admin pause/,
    ],
    ...[
      { status: "suspended" },
      { status: "released" },
      { outbound_enabled: false },
      { organization_id: OTHER },
    ].map((number): [string, () => World, RegExp] => [
      `an unusable caller number ${JSON.stringify(number)}`,
      () => world({ number }),
      /caller number/,
    ]),
    ["an unmapped campaign", () => world({ campaign: { provider_campaign_id: "sv_x" } }), /mapped/],
    [
      "a campaign mapped twice",
      () => {
        const db = world();
        db.tables["campaigns"]!.push({ ...row(db, "campaigns"), id: "camp_2" });
        return db;
      },
      /not mapped/,
    ],
    ["another customer's agent", () => world({ agent: { organization_id: OTHER } }), /belong/],
    [
      "another customer's campaign",
      () => world({ campaign: { organization_id: OTHER } }),
      /belong/,
    ],
    ["a cancelled campaign", () => world({ campaign: { status: "cancelled" } }), /cancelled/],
    ["a completed campaign", () => world({ campaign: { status: "completed" } }), /completed/],
    [
      "a campaign ClickAI dials",
      () => world({ campaign: { dispatch_mode: "instant_outbound_fallback" } }),
      /not a Sarvam-paced campaign/,
    ],
    [
      "an unconfirmed agent",
      () => world({ agent: { sarvam_outbound_ready_app_id: null } }),
      /confirmed for outbound/,
    ],
    ...[
      { app_id: "b-out", app_version: 1 },
      { app_id: "a-in", app_version: 3 },
      { app_id: "a-out", app_version: 2 },
      { app_id: undefined },
      { answersAs: "sv_other" },
    ].map((record): [string, () => World, RegExp] => [
      `Sarvam reporting ${JSON.stringify(record)}`,
      () => (Object.assign(hosted(), record), world()),
      /does not run this customer's confirmed outbound agent/,
    ]),
    ...[
      "campaigns",
      "agent_configs",
      "organizations",
      "platform_settings",
      "organization_feature_locks",
      "phone_numbers",
    ].map((table): [string, () => World, RegExp] => [
      `${table} unreadable`,
      () => {
        const db = world();
        db.failNext(table, "select", { message: "database unavailable" });
        return db;
      },
      /could not|emergency stop|not available/,
    ]),
    [
      "Sarvam unreachable",
      () => {
        sarvam.before = () => {
          throw new Error("timeout");
        };
        return world();
      },
      /could not be verified/,
    ],
  ];
  for (const [state, setUp, why] of STATES)
    test(`with ${state}: refused with that reason, nothing sent`, async () => {
      for (const status of ["active", "resume"]) await refused(setUp(), why, status);
    });

  test("a state that turns good while it is being checked is still refused", async () => {
    const db = world();
    closeOrg(db);
    sarvam.before = () => (row(db, "organizations")["lifecycle_status"] = "active");
    for (const status of ["active", "resume"]) {
      const r = await start(db, status);
      assert.equal(r.outcome, "refused");
    }
    assert.deepEqual(sarvam.writes, []);
  });

  test("many attempts at once: none is sent", async () => {
    const db = world();
    const all = await Promise.all(START_STATUSES.map((status) => start(db, status)));
    assert.ok(all.every((r) => r.outcome === "refused"));
    assert.deepEqual([sarvam.writes, hosted().status], [[], "paused"]);
  });

  for (const during of ["closure", "an admin stop"] as const)
    test(`attempts racing ${during}: only the stop reaches Sarvam`, async () => {
      const db = world();
      hosted().status = "active";
      const other =
        during === "closure" ? () => close(db) : () => change(db, "paused") as Promise<unknown>;
      const [first, , last] = await Promise.all([start(db), other(), start(db, "resume")]);
      assert.deepEqual([first.outcome, last.outcome], ["refused", "refused"]);
      assert.deepEqual(sarvam.writes, ["sv_1 paused"]);
      assert.equal(hosted().status, "paused");
    });

  test("the Sarvam client itself refuses to send it, whoever calls", async () => {
    sarvam.before = (r) => assert.fail(r);
    for (const status of [...START_STATUSES, "", " "]) {
      await assert.rejects(api().updateCampaign("sv_1", { status }), /disabled/, status);
      await assert.rejects(api().updateCampaign("sv_1", { name: "x", status }), /disabled/, status);
    }
    await assert.rejects(
      api().uploadCohort({
        campaignId: "sv_1",
        cohortName: "c",
        csvText: "phone_number\n+919876543210",
        transformation: {
          phoneNumberColumn: "phone_number",
          userIdentifierColumn: "phone_number",
          appVariableColumns: {},
        },
      }),
      /disabled/,
    );
    assert.deepEqual(sarvam.writes, []);
  });

  const COHORT = {
    campaignId: "sv_1",
    cohortName: "c",
    csvText: "phone_number\n+919876543210",
    transformation: {
      phoneNumberColumn: "phone_number",
      userIdentifierColumn: "phone_number",
      appVariableColumns: {},
    },
  };

  test("the raw client functions refuse a direct caller and send nothing", async () => {
    const sent: string[] = [];
    const spy = (async (url: string) => {
      sent.push(String(url));
      return new Response('{"cohort_id":"co_1","campaign_id":"sv_1"}');
    }) as unknown as typeof fetch;
    globalThis.fetch = spy;
    const config: SarvamApiClientConfig = {
      apiKey: "sk_test",
      orgId: "org_1",
      workspaceId: "ws_1",
      fetchImpl: spy,
    };
    await assert.rejects(uploadCohort(config, COHORT), /Sarvam-paced campaigns are disabled/);
    await assert.rejects(
      updateCampaign(config, "sv_1", { status: "active" }),
      /Sarvam-paced campaigns are disabled/,
    );
    assert.deepEqual(sent, []);
  });

  test("no argument, setting or environment variable turns either one on", async () => {
    const names = [
      "KLYRO_DISPATCH_MODE",
      "CAMPAIGN_DISPATCH_ENABLED",
      "SARVAM_CAMPAIGNS_ENABLED",
      "ALLOW_SARVAM_CAMPAIGN_START",
      "BYPASS_BILLING_GATES",
    ];
    const before = names.map((n) => process.env[n]);
    for (const n of names)
      process.env[n] = n === "KLYRO_DISPATCH_MODE" ? "sarvam_campaign" : "true";
    try {
      sarvam.before = (r) => assert.fail(r);
      const override = { force: true, admin: true, allowCampaignStart: true, override: true };
      const config = { apiKey: "sk", orgId: "o", workspaceId: "w", ...override };
      await assert.rejects(uploadCohort(config, { ...COHORT, ...override }), /disabled/);
      await assert.rejects(api().uploadCohort({ ...COHORT, ...override }), /disabled/);
      await assert.rejects(
        updateCampaign(config, "sv_1", { status: "resume", ...override }),
        /disabled/,
      );
      await assert.rejects(
        api().updateCampaign("sv_1", { status: "resume", ...override }),
        /disabled/,
      );
      const asked = { providerCampaignId: "sv_1", status: "resume", ...override };
      const r = await mode.changeSarvamCampaign(world().client, api(), asked);
      assert.equal(r.outcome, "refused");
      assert.deepEqual(sarvam.writes, []);
    } finally {
      names.forEach((n, i) =>
        before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i]),
      );
    }
  });

  test("the client still sends every stop and a new name", async () => {
    for (const status of ["paused", "Pause", "cancelled", "canceled", "cancel", "stopped", "stop"])
      await api().updateCampaign("sv_1", { status });
    await api().updateCampaign("sv_1", { name: "renamed" });
    assert.equal(sarvam.writes.length, 8);
  });

  test("no admin path has a way round it", () => {
    const admin = readFileSync(new URL("./sarvam-admin.functions.ts", import.meta.url), "utf8");
    // The one campaign change an admin can ask for, and it takes no override.
    assert.equal(admin.split("changeSarvamCampaign(").length, 2);
    assert.doesNotMatch(admin, /\.updateCampaign\(|\.uploadCohort\(/);
    assert.match(
      admin,
      /changeSarvamCampaign\(supabaseAdmin, adapter, \{\s+providerCampaignId: data\.campaignId,\s+name: data\.name,\s+status: data\.status,\s+\}\)/,
    );
    for (const file of [
      "./sarvam-outbound-mode.server.ts",
      "./telephony/sarvam-api-client.server.ts",
    ])
      assert.doesNotMatch(
        readFileSync(new URL(file, import.meta.url), "utf8"),
        /SARVAM_CAMPAIGNS?_ENABLED|allowCampaignStart|forceStart/,
      );
  });
});

describe("stopping stays available and is only ever reported when confirmed", () => {
  test("a stop passes every state that refuses a start", async () => {
    const db = world({ campaign: { status: "cancelled" } });
    closeOrg(db);
    emergencyStop(db);
    hold(db);
    process.env["OUTBOUND_CALLING_DISABLED"] = "true";
    hosted().status = "active";
    assert.equal((await change(db, "paused")).outcome, "updated");
    assert.equal(hosted().status, "paused");
  });

  test("a stop counts only when Sarvam shows it stopped", async () => {
    for (const how of ["ignored", "reject", "lost"] as const) {
      sarvam.writes = [];
      hosted().status = "active";
      sarvam.patch = () => how;
      const r = await change(world(), "paused");
      assert.equal(r.outcome, "stop_unconfirmed", how);
      assert.match(r.message ?? "", /could NOT confirm.*may be dialling/);
    }
    sarvam.patch = () => "lost_after";
    hosted().status = "active";
    assert.equal((await change(world(), "paused")).outcome, "updated", "lost, but it did stop");
  });

  test("a stop that cannot be read back is unconfirmed", async () => {
    hosted().status = "active";
    sarvam.before = (r) => {
      if (r === "GET sv_1" && sarvam.writes.length) throw new Error("timeout");
    };
    assert.equal((await change(world(), "paused")).outcome, "stop_unconfirmed");
  });

  test("a stop is sent even when ClickAI cannot read its own records", async () => {
    hosted().status = "active";
    const db = world();
    db.failNext("campaigns", "select", { message: "database unavailable" });
    const r = await change(db, "paused");
    assert.deepEqual([r.outcome, hosted().status], ["updated", "paused"]);
  });

  test("a stop is marked on ClickAI's record", async () => {
    const db = world();
    await change(db, "paused");
    assert.ok(row(db, "campaigns")["paused_at"]);
  });

  test("a name-only change starts nothing and needs no confirmation", async () => {
    const db = world();
    closeOrg(db);
    assert.equal((await change(db, undefined)).outcome, "updated");
    assert.equal(hosted().status, "paused");
  });
});

const close = (db: World, to = "suspended", from = "active") =>
  assignment.closeCustomer(db.client, {
    organizationId: ORG,
    from,
    patch: { lifecycle_status: to },
  });

describe("closing a customer stops the campaigns Sarvam paces", () => {
  for (const to of ["suspended", "cancelled", "archived"])
    test(`${to}: written first, then the running campaign is stopped and confirmed`, async () => {
      const db = world();
      hosted().status = "active";
      let lifecycleAtStop: unknown;
      sarvam.before = (r) => {
        if (r === "PATCH sv_1") lifecycleAtStop = row(db, "organizations")["lifecycle_status"];
      };
      assert.deepEqual((await close(db, to)).incomplete, []);
      assert.deepEqual([lifecycleAtStop, hosted().status], [to, "paused"]);
      assert.equal(hosted("sv_other").status, "active", "another customer's is untouched");
      const resumed = await start(db);
      assert.deepEqual([resumed.outcome, hosted().status], ["refused", "paused"]);
    });

  test("a campaign ClickAI never mapped is found by the agent it runs", async () => {
    const db = world({ campaign: { provider_campaign_id: null } });
    sarvam.campaigns.push(
      { campaign_id: "sv_console", app_id: "a-out", app_version: 1, status: "active" },
      { campaign_id: "sv_console_in", app_id: "a-in", status: "scheduled" },
    );
    assert.deepEqual((await close(db)).incomplete, []);
    assert.equal(hosted("sv_console").status, "paused");
    assert.equal(hosted("sv_console_in").status, "paused");
    assert.equal(hosted("sv_other").status, "active");
  });

  test("a campaign that has already ended is not written to", async () => {
    for (const status of ["completed", "cancelled", "stopped"]) {
      hosted().status = status;
      assert.deepEqual((await close(world())).incomplete, []);
      assert.deepEqual([hosted().status, sarvam.writes], [status, []]);
    }
  });

  const unconfirmed = async (db: World, why: RegExp) => {
    const result = await close(db);
    assert.equal(row(db, "organizations")["lifecycle_status"], "suspended", "closed all the same");
    assert.match(result.incomplete.join(" | "), why);
    return result;
  };

  for (const how of ["ignored", "reject", "lost"] as const)
    test(`a stop that is ${how}: reported as unconfirmed, and a retry finishes it`, async () => {
      const db = world();
      hosted().status = "active";
      sarvam.patch = () => how;
      await unconfirmed(db, /sv_1: ClickAI could not confirm that it stopped/);
      sarvam.patch = () => "ok";
      assert.deepEqual((await close(db, "suspended", "suspended")).incomplete, []);
      assert.equal(hosted().status, "paused");
    });

  test("campaigns that cannot be listed: said, and the mapped one is still stopped", async () => {
    hosted().status = "active";
    sarvam.before = (r) => {
      if (r === "GET list") throw new Error("timeout");
    };
    await unconfirmed(world(), /could not be listed/);
    assert.equal(hosted().status, "paused");
  });

  test("a list answered under another name is still read", async () => {
    hosted().status = "active";
    sarvam.campaigns.push({ campaign_id: "sv_console", app_id: "a-out", status: "active" });
    sarvam.listAnswer = (items) => ({ items });
    assert.deepEqual((await close(world())).incomplete, []);
    assert.equal(hosted("sv_console").status, "paused");
  });

  for (const [what, answer] of [
    ["is not a list", () => ({ detail: "later" })],
    ["is empty text", () => ""],
    ["has more pages", (campaigns: Hosted[]) => ({ campaigns, has_more: true })],
    ["points to a next page", (campaigns: Hosted[]) => ({ campaigns, next_page_uri: "/p2" })],
    ["counts more than it holds", (items: Hosted[]) => ({ items, total: items.length + 1 })],
  ] as const)
    test(`a list answer that ${what} is not taken as complete`, async () => {
      hosted().status = "active";
      sarvam.listAnswer = answer;
      await unconfirmed(world(), /could not be listed/);
      assert.equal(hosted().status, "paused", "the mapped campaign is still stopped");
    });

  test("a campaign that does not say which agent it runs is not assumed to be stopped", async () => {
    sarvam.campaigns.push({ campaign_id: "sv_mystery", status: "active" });
    await unconfirmed(world(), /sv_mystery.*which agent/);
    assert.equal(hosted("sv_mystery").status, "active");
  });

  test("a mapped campaign running another customer's agent is left alone and reported", async () => {
    Object.assign(hosted(), { app_id: "b-out", status: "active" });
    await unconfirmed(world(), /sv_1: .*another customer's agent/);
    assert.deepEqual([hosted().status, sarvam.writes], ["active", []]);
  });

  test("an agent another customer also uses is never grounds to stop their campaign", async () => {
    const db = world();
    row(db, "agent_configs", 1)["sarvam_app_id"] = "a-in";
    sarvam.campaigns.push({ campaign_id: "sv_shared", app_id: "a-in", status: "active" });
    await unconfirmed(db, /sv_shared: .*another customer's agent/);
    assert.equal(hosted("sv_shared").status, "active");
  });

  test("without a Sarvam connection nothing is claimed to be stopped", async () => {
    delete process.env["SARVAM_API_KEY"];
    delete process.env["SARVAM_VOICE_AGENTS_API_KEY"];
    await unconfirmed(world(), /Sarvam is not connected.*sv_1/);
    assert.deepEqual(sarvam.writes, []);
  });

  test("records that cannot be read are reported, never skipped silently", async () => {
    for (const table of ["campaigns", "agent_configs"]) {
      const db = world();
      db.failNext(table, "select", { message: "database unavailable" });
      await unconfirmed(db, /could not/i);
    }
  });

  test("a customer with no Sarvam agent or campaign costs no Sarvam request", async () => {
    const db = world({ campaign: { provider_campaign_id: null } });
    Object.assign(row(db, "agent_configs"), {
      sarvam_app_id: null,
      sarvam_outbound_app_id: null,
      sarvam_outbound_ready_app_id: null,
    });
    sarvam.before = (r) => assert.fail(r);
    assert.deepEqual((await close(db)).incomplete, []);
  });
});

describe("results arriving for a closed customer start nothing again", () => {
  test("a Sarvam campaign result carries nothing that ties it to a ClickAI call", () => {
    const event = api().normalizeWebhookEvent(
      JSON.stringify({
        interaction_id: "int_1",
        campaign_id: "sv_1",
        cohort_id: "co_1",
        completion_status: "completed",
        connectivity_status: "connected",
        user_phone_number: "+919876543210",
        agent_phone_number: "+917900000002",
      }),
    )!;
    // processTelephonyEvent drops an outbound result with no call row and no reference.
    assert.deepEqual(
      [event.direction, event.providerCampaignId, event.clientReference],
      ["outbound", "sv_1", undefined],
    );
  });

  for (const finished of ["completed", "failed"] as const)
    test(`a ${finished} call after closure updates the contact, never the campaign`, async () => {
      const db = world({
        campaign: { status: "paused", dispatch_mode: "instant_outbound_fallback" },
      });
      db.tables["campaign_contacts"]!.push({
        id: "cc_1",
        campaign_id: "camp_1",
        organization_id: ORG,
        status: "calling",
        attempts: 1,
      });
      closeOrg(db);
      await applyOutcomeToCampaignContact(
        "cc_1",
        finished,
        1,
        { max_attempts: 3, retry_after_minutes: 60, retry_statuses: ["failed"] },
        null,
        db.client,
      );
      assert.equal(await maybeCompleteCampaign("camp_1", db.client), false);
      assert.equal(row(db, "campaigns")["status"], "paused");
      assert.deepEqual(sarvam.writes, []);
    });
});

describe("a ClickAI campaign started while the customer is being closed or stopped", () => {
  const deps = (db: World, over: Partial<ReadinessDeps> = {}): ReadinessDeps => ({
    db: db.client,
    killSwitchOn: () => false,
    dispatchEnabled: () => true,
    emergencyStopActive: async () => false,
    providerReady: () => ({ ok: true }),
    isAllowlisted: () => true,
    numberGate: async () =>
      row(db, "organizations")["lifecycle_status"] === "active"
        ? { allowed: true }
        : { allowed: false, reason: "The customer is closed." },
    walletCanAfford: async () => true,
    outboundRatePerMinute: async () => 100,
    ...over,
  });
  const ready = () => {
    const db = world({
      campaign: {
        provider_campaign_id: null,
        dispatch_mode: "instant_outbound_fallback",
        status: "paused",
        context: {
          version: 1,
          objective: "Invite patients",
          audience: "",
          talkingPoints: ["Free consultation"],
          questions: [],
          servicesInScope: [],
          desiredOutcome: "",
          objectionHandling: "",
          callbackHandling: "",
          closing: "",
          tone: "",
          extraInstructions: "",
          successCriteria: "",
        },
        context_reviewed_at: "2026-11-24T00:00:00Z",
        max_attempts: 2,
        retry_after_minutes: 120,
        retry_statuses: ["failed"],
        budget_limit: null,
      },
      agent: { sarvam_outbound_max_call_seconds: 300 },
      number: { connection_id: "conn_a" },
    });
    db.tables["telephony_connections"] = [
      { id: "conn_a", provider: "sarvam", provider_connection_id: "c" },
    ];
    db.tables["contacts"] = [{ id: "p1", phone: "+919876543210", opted_out: false }];
    db.tables["campaign_contacts"] = [
      { id: "cc_1", campaign_id: "camp_1", contact_id: "p1", status: "pending" },
    ];
    return db;
  };
  /** Something happens after every check has passed, just before the start is written. */
  const during = (db: World, happen: () => void) =>
    deps(db, {
      walletCanAfford: async () => (happen(), true),
    });

  test("a Sarvam-paced campaign cannot be launched or resumed by the customer", async () => {
    for (const status of ["draft", "scheduled", "paused"]) {
      const db = ready();
      Object.assign(row(db, "campaigns"), { dispatch_mode: "sarvam_campaign", status });
      const r = await launchCampaignFor(deps(db), ORG, "user", "camp_1");
      assert.ok(!r.ok && r.blockers.some((c) => c.key === "dispatch_mode"), JSON.stringify(r));
      assert.equal(row(db, "campaigns")["status"], status);
    }
    assert.deepEqual(sarvam.writes, []);
  });

  test("an unchanged customer starts", async () => {
    const db = ready();
    const r = await launchCampaignFor(deps(db), ORG, "user", "camp_1");
    assert.deepEqual(r, { ok: true, status: "running", alreadyRunning: false });
  });

  test("closed meanwhile: left paused, never running", async () => {
    const db = ready();
    const r = await launchCampaignFor(
      during(db, () => closeOrg(db)),
      ORG,
      "user",
      "camp_1",
    );
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(row(db, "campaigns")["status"], "paused");
  });

  test("emergency stop meanwhile: left paused", async () => {
    const db = ready();
    let stopped = false;
    const r = await launchCampaignFor(
      deps(db, {
        emergencyStopActive: async () => stopped,
        walletCanAfford: async () => ((stopped = true), true),
      }),
      ORG,
      "user",
      "camp_1",
    );
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(row(db, "campaigns")["status"], "paused");
  });

  test("the state cannot be read after the start: left paused", async () => {
    const db = ready();
    let reads = 0;
    const r = await launchCampaignFor(
      deps(db, {
        numberGate: async () => {
          if (++reads > 1) throw new Error("database unavailable");
          return { allowed: true };
        },
      }),
      ORG,
      "user",
      "camp_1",
    );
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(row(db, "campaigns")["status"], "paused");
  });
});

describe("closing a customer finds campaigns by every agent it could be running", () => {
  const unmapped = () => world({ campaign: { provider_campaign_id: null } });
  const console_ = (app_id: string, status = "active") =>
    sarvam.campaigns.push({ campaign_id: "sv_console", app_id, app_version: 1, status });

  test("the confirmed outbound agent, when it differs from the one now registered", async () => {
    const db = world({
      campaign: { provider_campaign_id: null },
      agent: { sarvam_outbound_app_id: "a-out-new", sarvam_outbound_ready_app_id: "a-out" },
    });
    console_("a-out");
    assert.deepEqual((await close(db)).incomplete, []);
    assert.equal(hosted("sv_console").status, "paused");
  });

  test("an agent on no customer's record: not stopped, and never passed over silently", async () => {
    const db = unmapped();
    console_("a-replaced");
    const { incomplete } = await close(db);
    assert.match(incomplete.join(" | "), /sv_console.*a-replaced.*no customer's record/);
    assert.equal(hosted("sv_console").status, "active", "not ClickAI's to stop on a guess");
  });

  test("another customer's agent, current or confirmed, is left alone without a warning", async () => {
    const db = unmapped();
    Object.assign(row(db, "agent_configs", 1), { sarvam_outbound_ready_app_id: "b-ready" });
    console_("b-ready");
    assert.deepEqual((await close(db)).incomplete, []);
    assert.deepEqual(
      [hosted("sv_console").status, hosted("sv_other").status],
      ["active", "active"],
    );
  });

  test("an ended campaign on an unrecorded agent needs no warning", async () => {
    const db = unmapped();
    console_("a-replaced", "completed");
    assert.deepEqual((await close(db)).incomplete, []);
  });

  test("an agent another customer holds as confirmed is not stopped, and is reported", async () => {
    const db = unmapped();
    Object.assign(row(db, "agent_configs", 1), { sarvam_outbound_ready_app_id: "a-out" });
    console_("a-out");
    const { incomplete } = await close(db);
    assert.match(incomplete.join(" | "), /sv_console.*another customer/);
    assert.equal(hosted("sv_console").status, "active");
  });

  test("whose the agent is cannot be read: reported", async () => {
    const db = unmapped();
    console_("a-replaced");
    // The first agent_configs read is the customer's own agents; fail the ownership one.
    let reads = 0;
    const client = db.client as unknown as { from: (t: string) => unknown };
    const from = client.from.bind(client);
    client.from = (t) => {
      if (t === "agent_configs" && ++reads === 2)
        db.failNext("agent_configs", "select", { message: "read failed" });
      return from(t);
    };
    const { incomplete } = await close(db);
    assert.match(incomplete.join(" | "), /sv_console/);
  });
});

describe("a global stop also stops the campaigns Sarvam paces", () => {
  const sweep = (db: World) => mode.stopSarvamCampaignsForGlobalStop(db.client, api());
  const requests: string[] = [];
  const record = () => {
    requests.length = 0;
    sarvam.before = (r) => void requests.push(r);
  };
  beforeEach(() => {
    sarvam.campaigns = [
      { campaign_id: "sv_1", app_id: "a-out", status: "active" },
      { campaign_id: "sv_other", app_id: "b-out", status: "scheduled" },
      { campaign_id: "sv_console", status: "running" },
      { campaign_id: "sv_paused", status: "paused" },
      { campaign_id: "sv_done", status: "completed" },
    ];
  });
  const statuses = () => sarvam.campaigns.map((c) => c.status);
  const ALL_STOPPED = ["paused", "paused", "paused", "paused", "completed"];

  for (const [what, engage] of [
    ["the database emergency stop", (db: World) => void emergencyStop(db)],
    ["the kill switch", () => void (process.env["OUTBOUND_CALLING_DISABLED"] = "true")],
  ] as const)
    test(`${what}: every campaign that could dial is paused and confirmed`, async () => {
      const db = world();
      engage(db);
      assert.deepEqual(await sweep(db), { stopped: ["sv_1", "sv_other", "sv_console"] });
      assert.deepEqual(statuses(), ALL_STOPPED);
      assert.deepEqual(sarvam.writes.sort(), [
        "sv_1 paused",
        "sv_console paused",
        "sv_other paused",
      ]);
    });

  test("no global stop: Sarvam is not asked anything", async () => {
    record();
    assert.deepEqual(await sweep(world()), { skipped: "no_global_stop" });
    assert.deepEqual(requests, []);
  });

  test("the stop cannot be read: treated as engaged", async () => {
    const db = world();
    db.failNext("platform_settings", "select", { message: "read failed" });
    await sweep(db);
    assert.deepEqual(statuses(), ALL_STOPPED);
  });

  for (const status of ["", "resuming", "unknown_new_state", undefined])
    test(`a status ClickAI does not know (${status}) is stopped too`, async () => {
      sarvam.campaigns = [{ campaign_id: "sv_1", status }];
      const db = world();
      emergencyStop(db);
      await sweep(db);
      assert.deepEqual(statuses(), ["paused"]);
    });

  for (const [what, shape] of [
    ["an unfamiliar answer", () => ({ results: [] })],
    ["a partial list", (c: Hosted[]) => ({ campaigns: c.slice(0, 1), has_more: true })],
  ] as const)
    test(`the list is ${what}: the run fails, and says so`, async () => {
      sarvam.listAnswer = shape;
      const db = world();
      emergencyStop(db);
      await assert.rejects(sweep(db), /complete campaign list/);
      assert.deepEqual(sarvam.writes, []);
    });

  test("the list cannot be fetched: the run fails", async () => {
    sarvam.before = (r) => {
      if (r === "GET list") throw new Error("connection reset");
    };
    const db = world();
    emergencyStop(db);
    await assert.rejects(sweep(db));
  });

  for (const how of ["reject", "ignored", "lost"] as const)
    test(`one stop is ${how}: it is named, and the others are still stopped`, async () => {
      sarvam.patch = (id) => (id === "sv_other" ? how : "ok");
      const db = world();
      emergencyStop(db);
      await assert.rejects(sweep(db), /sv_other.*not confirmed stopped.*Sarvam console/);
      assert.deepEqual(statuses(), ["paused", "scheduled", "paused", "paused", "completed"]);
    });

  test("the answer to a stop is lost after it was applied: confirmed by reading it back", async () => {
    sarvam.patch = () => "lost_after";
    const db = world();
    emergencyStop(db);
    await sweep(db);
    assert.deepEqual(statuses(), ALL_STOPPED);
  });

  test("the read-back fails: not counted as stopped", async () => {
    let written = false;
    sarvam.before = (r) => {
      if (r === "PATCH sv_1") written = true;
      else if (r === "GET sv_1" && written) throw new Error("connection reset");
    };
    const db = world();
    emergencyStop(db);
    await assert.rejects(sweep(db), /sv_1.*not confirmed/);
  });

  test("two runs at once, and a closure beside them: all end stopped, none fails", async () => {
    // Every campaign says whose agent it runs, so the closure has nothing to report.
    for (const c of sarvam.campaigns) c.app_id ??= "b-out";
    const db = world();
    emergencyStop(db);
    const [a, b, closed] = await Promise.all([sweep(db), sweep(db), close(db)]);
    assert.ok(a && b);
    assert.deepEqual(closed.incomplete, []);
    assert.deepEqual(statuses(), ALL_STOPPED);
  });

  test("restarted in Sarvam while the stop is on: stopped again by the next run", async () => {
    const db = world();
    emergencyStop(db);
    await sweep(db);
    hosted().status = "active";
    assert.deepEqual(await sweep(db), { stopped: ["sv_1"] });
    assert.equal(hosted().status, "paused");
  });

  test("lifting the stop resumes nothing", async () => {
    const db = world();
    emergencyStop(db);
    await sweep(db);
    db.tables["platform_settings"]!.length = 0;
    record();
    await sweep(db);
    assert.deepEqual([requests, statuses()], [[], ALL_STOPPED]);
    assert.equal((await start(db)).outcome, "refused");
  });

  test("Sarvam not connected: a failure while stopped, nothing otherwise", async () => {
    const db = world();
    assert.deepEqual(await mode.stopSarvamCampaignsForGlobalStop(db.client, null), {
      skipped: "no_global_stop",
    });
    emergencyStop(db);
    await assert.rejects(
      mode.stopSarvamCampaignsForGlobalStop(db.client, null),
      /not connected.*Sarvam console/,
    );
  });

  test("the scheduler runs it every minute, first", () => {
    const [first] = periodicJobs(new Date("2026-11-19T05:30:30Z"));
    assert.deepEqual(first, {
      kind: "sweep.sarvam_campaign_stop",
      idempotencyKey: "sweep.sarvam_campaign_stop:2026-11-19T05:30",
    });
  });

  test("its job runs with campaign dispatch switched off", async () => {
    const prior = process.env["CAMPAIGN_DISPATCH_ENABLED"];
    delete process.env["CAMPAIGN_DISPATCH_ENABLED"];
    try {
      const db = world();
      emergencyStop(db);
      const handlers = buildJobHandlers({ supabaseAdmin: db.client, store: {} as QueueStore });
      await handlers["sweep.sarvam_campaign_stop"]!({ payload: {} } as Job);
      assert.deepEqual(statuses(), ALL_STOPPED);
    } finally {
      if (prior !== undefined) process.env["CAMPAIGN_DISPATCH_ENABLED"] = prior;
    }
  });
});
