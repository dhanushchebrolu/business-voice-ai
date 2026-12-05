import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { destinationSha } from "./handoff-enquiry.server.ts";
import {
  HANDOFF_ROLE_MESSAGE,
  TEST_TRANSFER_MAX_AGE_MS,
  readHandoffSettings,
  verifyHandoffNumber,
  writeHandoffSettings,
  type HandoffSettingsDeps,
} from "./handoff-settings.server.ts";
import type { SarvamInteractionEnd } from "./telephony/sarvam-api-client.server.ts";

/**
 * The owner's human handoff settings and number verification (handoff-settings.server.ts), over
 * an in-memory database with two tenants. The signed-in user's client sees only their own
 * memberships and their workspaces' businesses, as RLS does.
 */

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>, visible: (table: string, r: Row) => boolean) {
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [(r) => visible(table, r)];
    let update: Row | null = null;
    let limit = Infinity;
    const field = (r: Row, col: string) => {
      const [base, key] = col.split("->>");
      const v = r[base!];
      if (key === undefined) return v;
      // `->>` reads a JSON key as text, as PostgREST does.
      const x = v && typeof v === "object" ? (v as Row)[key] : undefined;
      return x === undefined || x === null ? x : String(x);
    };
    const run = async () => {
      const rows = (tables[table] ??= []).filter((r) => filters.every((f) => f(r)));
      if (update) for (const r of rows) Object.assign(r, update);
      return { data: rows.slice(0, limit).map((r) => ({ ...r })), error: null };
    };
    const b = {
      select: () => b,
      eq: (c: string, v: unknown) => (filters.push((r) => field(r, c) === v), b),
      in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), b),
      gt: (c: string, v: string) => (filters.push((r) => String(r[c]) > v), b),
      order: (c: string, o?: { ascending?: boolean }) => {
        const asc = o?.ascending !== false;
        const sort = (rows: Row[]) =>
          rows.sort((x, y) => (String(x[c]) < String(y[c]) ? -1 : 1) * (asc ? 1 : -1));
        sort(tables[table] ?? []);
        return b;
      },
      limit: (n: number) => ((limit = n), b),
      update: (p: Row) => ((update = p), b),
      maybeSingle: async () => {
        const { data } = await run();
        return { data: data[0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => void, bad: (e: unknown) => void) => run().then(ok, bad),
    };
    return b;
  };
  return { from } as never;
}

const NOW = new Date("2026-12-05T10:00:00Z");
const ORG = "org-a";
const OTHER_ORG = "org-b";
const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
const TEAM = "+919811111111";
const NEW_TEAM = "+919833333333";
const ROLES = ["owner", "admin", "manager", "staff", "viewer"] as const;

let tables: Record<string, Row[]>;
let records: Record<string, SarvamInteractionEnd | null>;
let lookups: string[];

function world() {
  tables = {
    organization_members: [
      ...ROLES.map((role) => ({ user_id: `user-${role}`, organization_id: ORG, role })),
      { user_id: "user-other-owner", organization_id: OTHER_ORG, role: "owner" },
    ],
    businesses: [
      { id: BIZ, organization_id: ORG, country: "IN" },
      { id: OTHER_BIZ, organization_id: OTHER_ORG, country: "IN" },
    ],
    agent_configs: [
      {
        id: "agent-a",
        organization_id: ORG,
        business_id: BIZ,
        capabilities: { capture_lead: true, transfer_to_human: true, call_transfer: true },
        transfer_number: TEAM,
        transfer_verified_number: null,
        transfer_verified_at: null,
        transfer_verification_interaction_id: null,
        sarvam_app_id: "app-a",
      },
      {
        id: "agent-b",
        organization_id: OTHER_ORG,
        business_id: OTHER_BIZ,
        capabilities: {},
        transfer_number: null,
        transfer_verified_number: null,
        sarvam_app_id: "app-b",
      },
    ],
    // ClickAI's own agent numbers, of every tenant.
    phone_numbers: [{ id: "pn-b", organization_id: OTHER_ORG, e164: "+917965000001" }],
    sarvam_agent_integrations: [
      {
        id: "int-a",
        organization_id: ORG,
        agent_config_id: "agent-a",
        test_caller_numbers: ["+917900690030"],
      },
      {
        id: "int-b",
        organization_id: OTHER_ORG,
        agent_config_id: "agent-b",
        test_caller_numbers: [],
      },
    ],
    sarvam_agent_events: [],
  };
  records = {};
  lookups = [];
}

const agentA = () => tables["agent_configs"]!.find((a) => a["id"] === "agent-a")!;

/** A test-call handoff event that started a transfer to `number`, `ageMs` before NOW. */
async function testTransfer(number: string, ageMs: number, over: Row = {}) {
  const interactionId = `20261205/t-${tables["sarvam_agent_events"]!.length + 1}`;
  tables["sarvam_agent_events"]!.push({
    organization_id: ORG,
    integration_id: "int-a",
    kind: "handoff",
    interaction_id: interactionId,
    created_at: new Date(NOW.getTime() - ageMs).toISOString(),
    detail: {
      test_call: true,
      caller: "phone",
      transfer: "start",
      destination_sha: await destinationSha(number),
      destination_verified: false,
    },
    ...over,
  });
  return interactionId;
}

function depsFor(userId: string, opts: { noCallRecords?: boolean } = {}): HandoffSettingsDeps {
  const memberOrgs = () =>
    tables["organization_members"]!.filter((m) => m["user_id"] === userId).map(
      (m) => m["organization_id"],
    );
  // The user's own client: RLS shows their memberships and their workspaces' businesses.
  const supabase = fakeDb(tables, (table, r) =>
    table === "organization_members"
      ? r["user_id"] === userId
      : table === "businesses"
        ? memberOrgs().includes(r["organization_id"])
        : false,
  );
  return {
    supabase,
    supabaseAdmin: fakeDb(tables, () => true),
    userId,
    now: NOW,
    findInteractionEnd: opts.noCallRecords
      ? null
      : async (appId, interactionId) => {
          lookups.push(`${appId} ${interactionId}`);
          return records[interactionId] ?? null;
        },
  };
}

const callTransfer = (interactionId: string, endReason = "CALL_TRANSFER") =>
  (records[interactionId] = {
    interactionId,
    endReason,
    transferFields: null,
    transferStatus: null,
  });

const save = (user: string, enabled: boolean, number: string) =>
  writeHandoffSettings(depsFor(user), { businessId: BIZ, enabled, number });

beforeEach(world);

describe("who may change the human handoff", () => {
  for (const role of ["owner", "admin"] as const)
    test(`${role}: may change the number and the switch, and verify it`, async () => {
      const off = await save(`user-${role}`, false, "");
      assert.equal(off.enabled, false);
      assert.equal(off.canManage, true);
      assert.equal(agentA()["transfer_number"], null);
      assert.equal((agentA()["capabilities"] as Row)["transfer_to_human"], false);
      assert.equal((agentA()["capabilities"] as Row)["capture_lead"], true, "other caps kept");
      const on = await save(`user-${role}`, true, "+91 98111 11111");
      assert.equal(on.mode, "test_callers_only");
      assert.equal(agentA()["transfer_number"], TEAM);
      callTransfer(await testTransfer(TEAM, 60_000));
      const verified = await verifyHandoffNumber(depsFor(`user-${role}`), BIZ);
      assert.equal(verified.verified, true);
      assert.equal(verified.mode, "transfer");
    });

  for (const role of ["manager", "staff", "viewer"] as const)
    test(`${role}: may read, but never change, disable or verify`, async () => {
      const before = structuredClone(agentA());
      const read = await readHandoffSettings(depsFor(`user-${role}`), BIZ);
      assert.equal(read.number, TEAM);
      assert.equal(read.canManage, false);
      for (const [enabled, number] of [
        [true, NEW_TEAM],
        [false, ""],
        [false, TEAM],
      ] as const)
        await assert.rejects(save(`user-${role}`, enabled, number), {
          message: HANDOFF_ROLE_MESSAGE,
        });
      callTransfer(await testTransfer(TEAM, 60_000));
      await assert.rejects(verifyHandoffNumber(depsFor(`user-${role}`), BIZ), {
        message: HANDOFF_ROLE_MESSAGE,
      });
      assert.deepEqual(agentA(), before, "the agent row is unchanged");
      assert.deepEqual(lookups, [], "Sarvam is never asked");
    });

  test("a user of another workspace, or none, sees nothing and changes nothing", async () => {
    const before = structuredClone(agentA());
    for (const user of ["user-other-owner", "user-nobody"]) {
      await assert.rejects(readHandoffSettings(depsFor(user), BIZ), /not found/i);
      await assert.rejects(save(user, true, NEW_TEAM), /not found/i);
      await assert.rejects(verifyHandoffNumber(depsFor(user), BIZ), /not found/i);
    }
    assert.deepEqual(agentA(), before);
  });

  test("a membership row naming another workspace's business does not grant it", async () => {
    // An owner of B asks about A's business id: the business is not visible to them.
    tables["organization_members"]!.push({
      user_id: "user-owner",
      organization_id: OTHER_ORG,
      role: "viewer",
    });
    const other = await readHandoffSettings(depsFor("user-owner"), OTHER_BIZ);
    assert.equal(other.canManage, false, "the role of B's membership, not A's");
    await assert.rejects(
      writeHandoffSettings(depsFor("user-owner"), {
        businessId: OTHER_BIZ,
        enabled: true,
        number: NEW_TEAM,
      }),
      { message: HANDOFF_ROLE_MESSAGE },
    );
  });
});

describe("the team number", () => {
  test("a ClickAI agent number (any tenant's) is refused, with nothing saved", async () => {
    const before = structuredClone(agentA());
    await assert.rejects(save("user-owner", true, "+91 79650 00001"), /ClickAI agent number/);
    assert.deepEqual(agentA(), before);
  });

  test("invalid or missing destinations are refused; switching off with no number is allowed", async () => {
    const before = structuredClone(agentA());
    for (const bad of ["98111 11111", "098111 11111", "+0 98111 11111", "+91 98", "+91 abc 11111"])
      await assert.rejects(save("user-owner", true, bad), /international format|not a valid/, bad);
    await assert.rejects(save("user-owner", true, ""), /Enter your team's number/);
    await assert.rejects(save("user-owner", true, "   "), /Enter your team's number/);
    assert.deepEqual(agentA(), before, "nothing saved by a refused request");
    const off = await save("user-owner", false, "");
    assert.equal(off.mode, "enquiry_only");
    assert.equal(off.number, null);
  });

  test("a stored number that is not E.164 reads as none, and cannot be verified", async () => {
    agentA()["transfer_number"] = "9811111111";
    const read = await readHandoffSettings(depsFor("user-owner"), BIZ);
    assert.equal(read.number, null);
    assert.equal(read.mode, "enquiry_only");
    await assert.rejects(
      verifyHandoffNumber(depsFor("user-owner"), BIZ),
      /Save your team's number first/,
    );
  });
});

describe("verifying the number", () => {
  test("needs a test transfer to it within 24 hours", async () => {
    callTransfer(await testTransfer(TEAM, TEST_TRANSFER_MAX_AGE_MS + 60_000));
    await assert.rejects(verifyHandoffNumber(depsFor("user-owner"), BIZ), /No test transfer/);
    assert.equal(agentA()["transfer_verified_number"], null);
    assert.deepEqual(lookups, [], "an old test is never looked up");
    const recent = await testTransfer(TEAM, TEST_TRANSFER_MAX_AGE_MS - 60_000);
    callTransfer(recent);
    const ok = await verifyHandoffNumber(depsFor("user-owner"), BIZ);
    assert.equal(ok.verified, true);
    assert.equal(agentA()["transfer_verified_number"], TEAM);
    assert.equal(agentA()["transfer_verification_interaction_id"], recent);
    assert.equal(agentA()["transfer_verified_at"], NOW.toISOString());
  });

  test("needs Sarvam's record to show CALL_TRANSFER", async () => {
    const id = await testTransfer(TEAM, 60_000);
    // No record yet.
    await assert.rejects(verifyHandoffNumber(depsFor("user-owner"), BIZ), /not available yet/);
    // The call ended without a transfer.
    callTransfer(id, "AGENT_ENDS");
    await assert.rejects(verifyHandoffNumber(depsFor("user-owner"), BIZ), /was not transferred/);
    // Sarvam's call records are not available on this server.
    callTransfer(id);
    await assert.rejects(
      verifyHandoffNumber(depsFor("user-owner", { noCallRecords: true }), BIZ),
      /not available right now/,
    );
    assert.equal(agentA()["transfer_verified_number"], null);
    assert.deepEqual(lookups, [`app-a ${id}`, `app-a ${id}`], "only this agent's Sarvam app");
    const ok = await verifyHandoffNumber(depsFor("user-owner"), BIZ);
    assert.equal(ok.verified, true);
  });

  test("a test to another number, from a real caller, or from another tenant does not count", async () => {
    callTransfer(await testTransfer(NEW_TEAM, 60_000));
    callTransfer(
      await testTransfer(TEAM, 60_000, {
        detail: {
          test_call: false,
          transfer: "start",
          destination_sha: await destinationSha(TEAM),
        },
      }),
    );
    callTransfer(
      await testTransfer(TEAM, 60_000, { organization_id: OTHER_ORG, integration_id: "int-b" }),
    );
    await assert.rejects(verifyHandoffNumber(depsFor("user-owner"), BIZ), /No test transfer/);
    assert.equal(agentA()["transfer_verified_number"], null);
  });

  test("a chat/eval test, or an event without the phone marker, is not evidence", async () => {
    const detail = async (caller?: string) => ({
      detail: {
        test_call: true,
        ...(caller ? { caller } : {}),
        transfer: "start",
        destination_sha: await destinationSha(TEAM),
        destination_verified: false,
      },
    });
    const phone = await testTransfer(TEAM, 120_000);
    // Newer chat and legacy (pre-marker) events must not mask the older phone test.
    callTransfer(await testTransfer(TEAM, 60_000, await detail("chat")));
    callTransfer(await testTransfer(TEAM, 30_000, await detail()));
    const read = await readHandoffSettings(depsFor("user-owner"), BIZ);
    assert.equal(read.pendingTest?.interactionId, phone, "the card shows only the phone test");
    callTransfer(phone);
    const ok = await verifyHandoffNumber(depsFor("user-owner"), BIZ);
    assert.equal(ok.verified, true);
    assert.equal(agentA()["transfer_verification_interaction_id"], phone);
  });

  test("with only chat/eval tests the number cannot be verified", async () => {
    callTransfer(
      await testTransfer(TEAM, 60_000, {
        detail: {
          test_call: true,
          caller: "chat",
          transfer: "start",
          destination_sha: await destinationSha(TEAM),
        },
      }),
    );
    assert.equal((await readHandoffSettings(depsFor("user-owner"), BIZ)).pendingTest, null);
    await assert.rejects(verifyHandoffNumber(depsFor("user-owner"), BIZ), /No test transfer/);
    assert.equal(agentA()["transfer_verified_number"], null);
  });

  test("verifies only the exact number tested; a changed number is unverified again", async () => {
    callTransfer(await testTransfer(TEAM, 60_000));
    await verifyHandoffNumber(depsFor("user-owner"), BIZ);
    assert.equal(agentA()["transfer_verified_number"], TEAM);
    const changed = await save("user-owner", true, NEW_TEAM);
    assert.equal(changed.verified, false, "the new number is not verified by the old test");
    assert.equal(changed.mode, "test_callers_only");
    assert.equal(changed.pendingTest, null);
    await assert.rejects(verifyHandoffNumber(depsFor("user-owner"), BIZ), /No test transfer/);
    // Back to the tested number: it is the verified one again, with no new test.
    const back = await save("user-owner", true, TEAM);
    assert.equal(back.verified, true);
  });

  test("a number changed while Sarvam's record is read is not verified by that test", async () => {
    const id = await testTransfer(TEAM, 60_000);
    callTransfer(id);
    const deps = depsFor("user-owner");
    const find = deps.findInteractionEnd!;
    deps.findInteractionEnd = async (...args) => {
      agentA()["transfer_number"] = NEW_TEAM; // an admin saves another number meanwhile
      return find(...args);
    };
    const result = await verifyHandoffNumber(deps, BIZ);
    assert.equal(agentA()["transfer_verified_number"], null);
    assert.equal(result.verified, false);
    assert.equal(result.number, NEW_TEAM);
  });

  test("an already verified number needs no new test", async () => {
    agentA()["transfer_verified_number"] = TEAM;
    const r = await verifyHandoffNumber(depsFor("user-admin"), BIZ);
    assert.equal(r.verified, true);
    assert.deepEqual(lookups, []);
  });
});
