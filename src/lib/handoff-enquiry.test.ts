import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildSarvamAgentPrompt, HEALTHCARE_BUSINESS_TYPES } from "./sarvam-agent-prompt.ts";
import { HANDOFF_LINES, SAVE_ENQUIRY_TEMPLATE } from "./sarvam-agent-tools-spec.ts";
import { buildUniversalAgentConfig } from "./universal-agent-config.ts";
import { handoffDecision, parseConsent } from "./handoff-enquiry.server.ts";
import { handoffSummary } from "./handoff-summary.ts";
import { snapshot } from "./provisioning-test-world.test-helper.ts";

/** The handoff is the platform's, not a customer's: docs/handoff-enquiries.md. */
describe("one handoff for every category and template", () => {
  const CATEGORIES = ["dental_clinic", "medical_clinic", "salon", "restaurant", "ecommerce", "gym"];
  const CAPS = [
    { capture_lead: true },
    { calendar_book: true },
    { calendar_book: true, capture_lead: true, transfer_to_human: true },
    {},
  ];
  const promptFor = (type: string, caps: Record<string, boolean>) => {
    const s = snapshot(caps);
    s.business.business_type = type;
    if (caps["transfer_to_human"]) s.agent.transfer_number = "+919811111111";
    const cfg = buildUniversalAgentConfig(s);
    return {
      cfg,
      text: buildSarvamAgentPrompt({
        role: "inbound",
        tools: cfg.tools.enable,
        healthcare: HEALTHCARE_BUSINESS_TYPES.includes(type),
      }),
    };
  };
  const handoffOf = (p: string) => /## Handoff\n\n([\s\S]*?)(\n\n##|$)/.exec(p)?.[1] ?? "";

  test("every category and capability set gets save_enquiry and the same Handoff section", () => {
    const seen = new Map<boolean, string>();
    for (const type of CATEGORIES)
      for (const caps of CAPS) {
        const { cfg, text } = promptFor(type, caps);
        assert.ok(cfg.tools.enable.includes("save_enquiry"), `${type} ${JSON.stringify(caps)}`);
        const h = handoffOf(text);
        assert.match(h, /call tool:save_enquiry/);
        assert.ok(h.includes(HANDOFF_LINES.ask), "the fixed connect question");
        const transfer = cfg.tools.enable.includes("call_transfer");
        // Identical text for every tenant with the same transfer setting: nothing per customer.
        if (seen.has(transfer)) assert.equal(h, seen.get(transfer), `${type}`);
        else seen.set(transfer, h);
        assert.equal(/tool:call_transfer/.test(text), transfer);
      }
    assert.equal(seen.size, 2, "with and without human transfer");
  });

  test("no tenant data, agent name or number is written into the handoff", () => {
    const { text } = promptFor("salon", CAPS[2]!);
    const h = handoffOf(text);
    assert.doesNotMatch(h, /\+?\d{8,}|Aria|New Clinic|salon/i);
  });

  test("missing facts, payment questions, existing appointments and 'a person' all lead to it", () => {
    const { text } = promptFor("dental_clinic", { calendar_book: true, capture_lead: true });
    assert.match(text, /If it is still missing, follow "Handoff"/);
    assert.match(text, /insurance and payment options for you," then follow "Handoff"/);
    assert.match(text, /Then follow "Handoff". If they also want a new appointment/);
    assert.match(text, /Someone asks for a person: follow "Handoff"/);
  });

  test("outbound agents keep their own flow: no handoff, no transfer", () => {
    const p = buildSarvamAgentPrompt({
      role: "outbound",
      tools: ["get_business_info", "save_enquiry", "call_transfer"],
      healthcare: false,
    });
    assert.doesNotMatch(p, /Handoff|save_enquiry|tool:call_transfer/);
  });
});

describe("what the agent says comes from ClickAI's reply", () => {
  test("the reply template carries the three fixed lines, and transfer only on CONNECT NOW", () => {
    assert.ok(SAVE_ENQUIRY_TEMPLATE.includes(HANDOFF_LINES.declined));
    assert.ok(SAVE_ENQUIRY_TEMPLATE.includes(HANDOFF_LINES.unable));
    assert.equal(SAVE_ENQUIRY_TEMPLATE.match(/tool:call_transfer/g)?.length, 1);
    assert.match(SAVE_ENQUIRY_TEMPLATE, /transfer == "start" %}CONNECT NOW/);
    assert.match(SAVE_ENQUIRY_TEMPLATE, /NOT SAVED: [^{]*Do not say it is saved/);
    assert.equal(HANDOFF_LINES.ask, "Would you like me to connect you with a member of our team?");
  });

  test("decision table", () => {
    const d = (o: Partial<Parameters<typeof handoffDecision>[0]>) =>
      handoffDecision({
        consent: "accepted",
        transferFailed: false,
        transferReady: true,
        destination: { number: "+919811111111", verified: true },
        testCall: false,
        ...o,
      });
    assert.deepEqual(d({}), { transfer: "start", outcome: "attempted" });
    // An unverified number: only a test caller is transferred (that is how it gets verified).
    const unverified = { number: "+919811111111", verified: false };
    assert.deepEqual(d({ destination: unverified }), {
      transfer: "none",
      outcome: "not_attempted",
    });
    assert.deepEqual(d({ destination: unverified, testCall: true }), {
      transfer: "start",
      outcome: "attempted",
    });
    assert.deepEqual(d({ consent: "declined" }), { transfer: "none", outcome: "not_attempted" });
    assert.deepEqual(d({ transferFailed: true }), { transfer: "none", outcome: "failed" });
    assert.deepEqual(d({ destination: { number: null, verified: false }, testCall: true }), {
      transfer: "none",
      outcome: "not_attempted",
    });
    assert.deepEqual(d({ transferReady: false }), { transfer: "none", outcome: "not_attempted" });
    assert.equal(parseConsent("YES"), "accepted");
    assert.equal(parseConsent("declined"), "declined");
    assert.equal(parseConsent("maybe"), null);
  });

  test("the leads page names what to follow up, without claiming a connection", () => {
    assert.equal(handoffSummary({}), null);
    assert.equal(
      handoffSummary({ handoff_at: "x", handoff_consent: "declined" }),
      "Unanswered question · caller declined a transfer",
    );
    assert.equal(
      handoffSummary({
        handoff_at: "x",
        handoff_consent: "accepted",
        transfer_outcome: "attempted",
      }),
      "Handoff follow-up — outcome unconfirmed · ClickAI cannot tell whether your team answered · mark Contacted if your team spoke with them",
    );
    assert.match(
      handoffSummary({ handoff_at: "x", handoff_consent: "accepted", transfer_outcome: "failed" })!,
      /transfer failed · follow up$/,
    );
  });

  test("an unconfirmed transfer is never shown as a missed call, and the team can close it", () => {
    const transferred = {
      handoff_at: "x",
      handoff_consent: "accepted",
      transfer_outcome: "initiated",
    };
    const open = handoffSummary({ ...transferred, status: "new" })!;
    assert.match(open, /^Handoff follow-up — outcome unconfirmed/);
    assert.match(open, /cannot tell whether your team answered/);
    assert.doesNotMatch(open, /busy|unavailable|not answered|missed|failed/i);
    // Marked Contacted (or any later status) by the team: no follow-up prompt left.
    for (const status of ["contacted", "qualified", "won", "lost"])
      assert.equal(
        handoffSummary({ ...transferred, status }),
        "Handoff follow-up — outcome unconfirmed · ClickAI cannot tell whether your team answered",
      );
    assert.equal(
      handoffSummary({ handoff_at: "x", handoff_consent: "declined", status: "contacted" }),
      "Unanswered question · caller declined a transfer",
    );
    // Declined, then asked for a callback themselves: a callback task until the team closes it.
    const asked = {
      handoff_at: "x",
      handoff_consent: "declined",
      asked_about: "callback_requested",
    };
    assert.equal(
      handoffSummary({ ...asked, status: "new" }),
      "Unanswered question · declined a transfer, asked for a callback · call back",
    );
    assert.equal(
      handoffSummary({ ...asked, status: "contacted" }),
      "Unanswered question · declined a transfer, asked for a callback",
    );
    // Sarvam reported the team answered: nothing to follow up.
    assert.equal(
      handoffSummary({ ...transferred, transfer_outcome: "connected", status: "new" }),
      "Asked for the team · connected to the team",
    );
  });
});
