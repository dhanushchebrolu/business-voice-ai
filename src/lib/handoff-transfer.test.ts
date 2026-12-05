import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { providerTransferOutcome } from "./handoff-enquiry.server.ts";
import {
  reconcileHandoffTransfers,
  TRANSFER_RECONCILE_RECHECK_MS,
} from "./handoff-transfer-reconcile.server.ts";
import {
  interactionEndOf,
  type SarvamInteractionEnd,
} from "./telephony/sarvam-api-client.server.ts";
import { parseTeamNumber } from "./handoff-number.ts";
import { buildUniversalAgentConfig } from "./universal-agent-config.ts";
import { buildSarvamAgentPrompt } from "./sarvam-agent-prompt.ts";
import {
  CALL_TRANSFER_CONFIG,
  HANDOFF_ATTEMPT_VARIABLE,
  HANDOFF_TRANSFER_VARIABLE,
  SAVE_ENQUIRY_TEMPLATE,
  clickAiToolDefinitions,
} from "./sarvam-agent-tools-spec.ts";
import { snapshot } from "./provisioning-test-world.test-helper.ts";

/** Human handoff transfer: docs/handoff-enquiries.md. */

describe("the transfer result comes only from Sarvam's call record", () => {
  test("end reason and transferred-leg status map to outcomes; nothing is guessed", () => {
    assert.equal(providerTransferOutcome(null, null), null, "no record yet: still attempted");
    assert.equal(providerTransferOutcome("AGENT_ENDS", null), "not_transferred");
    assert.equal(providerTransferOutcome("USER_ENDS", "answered"), "not_transferred");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", null), "initiated");
    assert.equal(providerTransferOutcome("call_transfer", "something new"), "initiated");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "Answered"), "connected");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "busy"), "busy");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "no-answer"), "unanswered");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "NO_ANSWER"), "unanswered");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "rejected"), "rejected");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "Call-Rejected"), "rejected");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "cancelled"), "failed");
    assert.equal(providerTransferOutcome("CALL_TRANSFER", "failed"), "failed");
  });

  test("a Sarvam interactions row keeps the end and transfer fields, never caller data", () => {
    // Shape of a real row (2026-12-04, VAA-000005), plus a transfer field.
    const row = {
      interaction_id: "20261204/x",
      end_reason: "CALL_TRANSFER",
      user_contact_masked: "+91******0030",
      agent_variables: { handoff_transfer_number: "+919811111111", transfer_note: "x" },
      transfer_status: "answered",
      duration_in_seconds: 51.9,
    };
    const end = interactionEndOf(row)!;
    assert.equal(end.endReason, "CALL_TRANSFER");
    assert.equal(end.transferStatus, "answered");
    assert.equal(end.transferFields, "transfer_status=answered");
    assert.ok(!JSON.stringify(end).includes("0030"));
    assert.ok(!JSON.stringify(end).includes("9811111111"));
    const plain = interactionEndOf({ interaction_id: "20261204/y", end_reason: "AGENT_ENDS" })!;
    assert.equal(plain.transferFields, null);
    assert.equal(plain.transferStatus, null);
    assert.equal(interactionEndOf({ end_reason: "x" }), null);
  });
});

type Row = Record<string, unknown>;

/** Just the PostgREST calls the sweep makes, over in-memory tables. */
function fakeDb(tables: Record<string, Row[]>) {
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let update: Row | null = null;
    let limit = Infinity;
    const run = async () => {
      const rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      if (update) for (const r of rows) Object.assign(r, update);
      return { data: rows.slice(0, limit).map((r) => ({ ...r })), error: null };
    };
    const b = {
      select: () => b,
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
      not: (c: string) => (filters.push((r) => r[c] != null), b),
      lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), b),
      gt: (c: string, v: string) => (filters.push((r) => String(r[c]) > v), b),
      or: (expr: string) => {
        // transfer_checked_at.is.null,transfer_checked_at.lt.<iso>
        const before = expr.split(".lt.")[1]!;
        filters.push(
          (r) => r["transfer_checked_at"] == null || String(r["transfer_checked_at"]) < before,
        );
        return b;
      },
      order: () => b,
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

describe("the transfer-result sweep", () => {
  const NOW = new Date("2026-12-05T10:00:00Z");
  const AGO = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
  const world = () => ({
    agent_configs: [
      { id: "agent-a", organization_id: "org-a", sarvam_app_id: "app-a" },
      { id: "agent-b", organization_id: "org-b", sarvam_app_id: "app-b" },
    ],
    leads: [
      // Tenant A: transferred; tenant B: busy; A again: call ended without a transfer.
      lead("lead-1", "org-a", "agent-a", "20261205/a1", AGO(10)),
      lead("lead-2", "org-b", "agent-b", "20261205/b1", AGO(10)),
      lead("lead-3", "org-a", "agent-a", "20261205/a2", AGO(10)),
      // Not Sarvam's record yet; too new; already failed (the agent reported it).
      lead("lead-4", "org-a", "agent-a", "20261205/a3", AGO(10)),
      lead("lead-5", "org-a", "agent-a", "20261205/a4", AGO(1)),
      { ...lead("lead-6", "org-a", "agent-a", "20261205/a5", AGO(10)), transfer_outcome: "failed" },
      // A lead naming another tenant's agent: that agent's Sarvam app is never read.
      lead("lead-7", "org-a", "agent-b", "20261205/b2", AGO(10)),
    ],
  });
  function lead(id: string, org: string, agent: string, interaction: string, at: string): Row {
    return {
      id,
      organization_id: org,
      agent_config_id: agent,
      interaction_id: interaction,
      handoff_at: at,
      transfer_outcome: "attempted",
      transfer_checked_at: null,
      enquiry_question: `question ${id}`,
      phone: "+917900690030",
    };
  }
  const records: Record<string, SarvamInteractionEnd> = {
    "app-a 20261205/a1": end("20261205/a1", "CALL_TRANSFER", null),
    "app-b 20261205/b1": end("20261205/b1", "CALL_TRANSFER", "busy"),
    "app-a 20261205/a2": end("20261205/a2", "USER_ENDS", null),
    "app-b 20261205/b2": end("20261205/b2", "CALL_TRANSFER", "answered"),
  };
  function end(id: string, reason: string, status: string | null): SarvamInteractionEnd {
    return {
      interactionId: id,
      endReason: reason,
      transferStatus: status,
      transferFields: status ? `transfer_status=${status}` : null,
    };
  }

  test("records what the record says, per tenant; enquiries are kept; repeats change nothing", async () => {
    const tables = world();
    const asked: string[] = [];
    const deps = {
      findInteractionEnd: async (appId: string, id: string) => {
        asked.push(`${appId} ${id}`);
        return records[`${appId} ${id}`] ?? null;
      },
    };
    const summary = await reconcileHandoffTransfers(fakeDb(tables), deps, NOW);
    const by = (id: string) => tables.leads.find((l) => l["id"] === id)!;
    assert.equal(by("lead-1")["transfer_outcome"], "initiated");
    assert.equal(by("lead-1")["transfer_end_reason"], "CALL_TRANSFER");
    assert.equal(by("lead-2")["transfer_outcome"], "busy");
    assert.equal(by("lead-2")["transfer_leg_status"], "transfer_status=busy");
    assert.equal(by("lead-3")["transfer_outcome"], "not_transferred");
    assert.equal(by("lead-4")["transfer_outcome"], "attempted", "no record yet");
    assert.equal(by("lead-4")["transfer_checked_at"], NOW.toISOString());
    assert.equal(by("lead-5")["transfer_checked_at"], null, "too new to look at");
    assert.equal(by("lead-6")["transfer_outcome"], "failed", "the agent's report stays");
    assert.equal(by("lead-7")["transfer_outcome"], "attempted", "never another tenant's record");
    assert.ok(!asked.some((a) => a.startsWith("app-b 20261205/b2")));
    assert.ok(tables.leads.every((l) => l["enquiry_question"] === `question ${l["id"]}`));
    assert.equal(tables.leads.length, 7, "nothing is deleted or added");
    assert.deepEqual(summary, { candidates: 5, resolved: 3, pending: 2, errors: 0 });
    // Run again at once: only due leads, nothing re-resolved.
    const again = await reconcileHandoffTransfers(fakeDb(tables), deps, NOW);
    assert.equal(again.candidates, 0);
    const later = new Date(NOW.getTime() + TRANSFER_RECONCILE_RECHECK_MS + 1);
    const third = await reconcileHandoffTransfers(fakeDb(tables), deps, later);
    assert.equal(third.candidates, 3, "lead-4, lead-5 and lead-7 looked at again");
  });

  test("a Sarvam error on one call does not stop the others", async () => {
    const tables = world();
    const summary = await reconcileHandoffTransfers(
      fakeDb(tables),
      {
        findInteractionEnd: async (appId, id) => {
          if (id === "20261205/a1") throw new Error("Sarvam 503");
          return records[`${appId} ${id}`] ?? null;
        },
      },
      NOW,
    );
    assert.equal(summary.errors, 1);
    assert.equal(tables.leads.find((l) => l["id"] === "lead-2")!["transfer_outcome"], "busy");
    assert.equal(tables.leads.find((l) => l["id"] === "lead-1")!["transfer_outcome"], "attempted");
  });
});

describe("owner team number", () => {
  test("E.164 with country code is required; separators are fine", () => {
    assert.deepEqual(parseTeamNumber("+91 98765-43210"), { ok: true, e164: "+919876543210" });
    assert.deepEqual(parseTeamNumber("+1 (415) 555-0134"), { ok: true, e164: "+14155550134" });
    for (const bad of ["98765 43210", "09876543210", "+0 123", "+91 98x65", "", "+12"])
      assert.equal(parseTeamNumber(bad).ok, false, bad);
  });
});

describe("every agent and template gets the same transfer, with no number in it", () => {
  const TEAMS = ["+919811111111", "+919822222222", null];
  test("new agents of every category: the dynamic variable, never a fixed number", () => {
    for (const type of ["dental_clinic", "salon", "restaurant", "ecommerce", "gym"])
      for (const team of TEAMS) {
        const s = snapshot({ transfer_to_human: true, capture_lead: true });
        s.business.business_type = type;
        s.agent.transfer_number = team;
        const cfg = buildUniversalAgentConfig(s);
        assert.equal(cfg.callTransfer, true);
        const tools = clickAiToolDefinitions("https://x.test", "inbound:agent-1", {
          transfer: cfg.callTransfer,
        });
        const save = tools.find((t) => t.name === "save_enquiry")!;
        const body = save.connectorConfig["body"] as Row[];
        assert.equal(body.find((b) => b["name"] === "transfer_ready")!["value"], "true");
        assert.deepEqual(save.connectorConfig["save_to_variables"], [
          { response_path: "transfer_number", variable_name: HANDOFF_TRANSFER_VARIABLE },
          { response_path: "transfer_attempt", variable_name: HANDOFF_ATTEMPT_VARIABLE },
        ]);
        // The attempt count goes back to ClickAI from the agent variable, never from the model.
        assert.deepEqual(
          body.find((b) => b["name"] === "transfer_attempt"),
          {
            name: "transfer_attempt",
            type: "agent_variable",
            value: { variable_name: HANDOFF_ATTEMPT_VARIABLE },
          },
        );
        const all = JSON.stringify({ tools, CALL_TRANSFER_CONFIG });
        for (const t of TEAMS) if (t) assert.ok(!all.includes(t.slice(3)), `${type}: no number`);
        const prompt = buildSarvamAgentPrompt({
          role: "inbound",
          tools: cfg.tools.enable,
          healthcare: false,
        });
        assert.match(prompt, /tool:call_transfer/);
      }
    assert.deepEqual(CALL_TRANSFER_CONFIG, {
      type: "blind",
      destination: {
        type: "dynamic",
        value: { type: "dynamic", value: HANDOFF_TRANSFER_VARIABLE },
      },
    });
  });

  test("transfer off: no transfer tool, no transfer_ready, no call_transfer in the prompt", () => {
    const cfg = buildUniversalAgentConfig(snapshot({ capture_lead: true }));
    assert.equal(cfg.callTransfer, false);
    const save = clickAiToolDefinitions("https://x.test", "inbound:a", {
      transfer: cfg.callTransfer,
    }).find((t) => t.name === "save_enquiry")!;
    const body = save.connectorConfig["body"] as Row[];
    assert.equal(body.find((b) => b["name"] === "transfer_ready")!["value"], "false");
    assert.doesNotMatch(
      buildSarvamAgentPrompt({ role: "inbound", tools: cfg.tools.enable, healthcare: false }),
      /tool:call_transfer/,
    );
  });

  test("the spoken lines are fixed English, voiced in the caller's language by the platform", () => {
    // One template for every language: the agent never writes its own success line.
    assert.match(SAVE_ENQUIRY_TEMPLATE, /CONNECT NOW/);
    assert.match(SAVE_ENQUIRY_TEMPLATE, /No problem\. I've saved your enquiry/);
    assert.match(SAVE_ENQUIRY_TEMPLATE, /I'm unable to connect you right now/);
    assert.doesNotMatch(SAVE_ENQUIRY_TEMPLATE, /connected you|transfer (was|is) successful/i);
  });
});
