#!/usr/bin/env node
/**
 * Reads the application's source as parsed code, never as text, and refuses a release in which an
 * outbound, closed-customer, hold, admin pause, resume or Sarvam-paced campaign safeguard (or the
 * pinned tests of these and of the do-not-call rules) is not where it was reviewed. Comments
 * are ignored; dead, unused or rewritten code does not count. Part of release-preflight.mjs.
 * It proves shape, not behaviour: the safety tests the preflight runs do that.
 *
 * After an intended change to a pinned safeguard, review it, then take the new hash from:
 *   node scripts/ops/release-code.mjs hashes
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const LIB = "src/lib";
const OUTBOUND = `${LIB}/sarvam-outbound-call.server.ts`;
const CAMPAIGN = `${LIB}/campaign-dispatch.server.ts`;
const SESSIONS = `${LIB}/voice-agent/sessions.server.ts`;
const VOICE_CALL = "services/voice-agent/src/agent/call.ts";
const VOICE_WORKER = "services/voice-agent/src/worker.ts";
const HANDLERS = `${LIB}/jobs/handlers.server.ts`;
const CRON = "src/routes/api/public/cron/dispatch-campaigns.ts";
const ASSIGN = `${LIB}/phone-number-assignment.server.ts`;
const GUARD = `${LIB}/sarvam-resume-guard.server.ts`;
const ELIGIBILITY = `${LIB}/outbound-eligibility.server.ts`;
const INBOUND = `${LIB}/sarvam-inbound-deployment.server.ts`;
const REMAP = `${LIB}/sarvam-live-remap.server.ts`;
const PROVIDER = `${LIB}/telephony/sarvam-provider.server.ts`;
const API = `${LIB}/telephony/sarvam-api-client.server.ts`;
const CAMPAIGNS = `${LIB}/sarvam-outbound-mode.server.ts`;
const SARVAM_ADMIN = `${LIB}/sarvam-admin.functions.ts`;
const TELEPHONY = `${LIB}/telephony-guard.server.ts`;
const LINE_STATE = `${LIB}/number-line-state.ts`;
const PROTECTED = `${LIB}/protected-customers.ts`;

/** Safeguard functions, pinned whole: [file, name, hash of the parsed code]. */
export const DEFINITIONS = [
  [ELIGIBILITY, "authorizeOutboundDial", "0f728712c0e7ef6f8021dcdc"],
  [ELIGIBILITY, "customerClosedForCalls", "fce1fba421b50d42991a9246"],
  [ELIGIBILITY, "outboundEmergencyStopActive", "aa19b11cbccf26f1d261cf3b"],
  [GUARD, "closedCustomerReason", "1d8d07ab54a36f0e4005f1d5"],
  [GUARD, "answerBlocker", "c0ac87b15ec1e58dc8a01aa7"],
  [GUARD, "saveLineState", "85d2b091c2aec4fa02270b13"],
  [GUARD, "revokeIfNotAllowed", "3c56e1caa64d701e3c698fa5"],
  [GUARD, "resumeGuarded", "568ff0cd52422d2be31586c0"],
  [`${LIB}/voice-provisioning-job.ts`, "CLOSED_LIFECYCLES", "cdc3f8083c8a11fa14ab1300"],
  [`${LIB}/sarvam-deployment-lock.server.ts`, "withDeploymentLock", "e76ab05cd596141b05b67606"],
  [`${LIB}/number-line-state.ts`, "holdOf", "ce98fbce6b972f2d74d7bde7"],
  [`${LIB}/number-line-state.ts`, "holdRevision", "2de2bad61b24dd375bcca98f"],
  [`${LIB}/number-line-state.ts`, "alertRevision", "000bf859ccce346bc665a4e1"],
  // An admin pause stops every outbound path at the shared gate; the database checks it again.
  [TELEPHONY, "checkTelephonyAccess", "1e6e3fb1548a5d0297dc0181"],
  [LINE_STATE, "pausesOutbound", "1fc34f69f2e318964cde953b"],
  [LINE_STATE, "entry", "be5f7fa47771754052fdf063"],
  [LINE_STATE, "ADMIN_HOLD_KEY", "1096d0a46468838a56a44a9a"],
  [HANDLERS, "campaignDispatchEnabled", "bca744f5d578be9c97c85cf6"],
  [`${LIB}/feature-gate.server.ts`, "readClosedReason", "b14c7f9a7c5e50d77db8c911"],
  [`${LIB}/feature-gate.server.ts`, "checkFeatureAccess", "06c4e4545fb0643469b4c9c5"],
  [ASSIGN, "findOtherE164Holder", "bdfc3e1fdf865e705b43f28f"],
  [ASSIGN, "withOwnedNumber", "0498b1d40e6e49e98354eca6"],
  [ASSIGN, "silenceForClosure", "1c919ea8f08d098a9c89794d"],
  [ASSIGN, "closeCustomer", "9a976a853cb26bd2b375cd64"],
  [INBOUND, "recordAndCheck", "4ca69f389390de684d85a202"],
  [INBOUND, "stopLostCreation", "1065c11e75ff2dd1ce6981d3"],
  // Sarvam-paced campaigns are disabled: the admin refusal, the client's and the cohort upload's.
  [CAMPAIGNS, "checkSarvamCampaignStatusChange", "34053e25fd5c1457c325dbc5"],
  [CAMPAIGNS, "changeSarvamCampaign", "48650f945b645388725d7145"],
  [API, "SARVAM_CAMPAIGN_DISABLED_MESSAGE", "c5cb32e59995ec0ad3f893bd"],
  [API, "STOPPING_CAMPAIGN_STATUSES", "b80c354e463af971682d8396"],
  [API, "isStoppingCampaignStatus", "78d43c04c484ba165267a0c0"],
  [API, "updateCampaign", "e520eebb1f2f50387fa15191"],
  [API, "refuseCohortUpload", "571135e598e9d9c98c6ec1fd"],
  [API, "uploadCohort", "3fdbbd9ceacd4d5c8b819aeb"],
  [PROVIDER, "updateCampaign", "3669f12ea28dd1e4a75d5d31"],
  [PROVIDER, "uploadCohort", "2774e970869bf03dae9b2acd"],
  // A global stop, and a closure, reach the campaigns Sarvam paces; only a confirmed stop counts.
  [CAMPAIGNS, "stopSarvamCampaignsForGlobalStop", "177736aec8caa2cad0527a91"],
  [CAMPAIGNS, "stopCustomerSarvamCampaigns", "bfc115c2ab4c44027e374690"],
  [CAMPAIGNS, "stopSarvamCampaign", "41a033646da364fd896754fc"],
  [CAMPAIGNS, "sarvamCampaignStatus", "40a1d66dc2cbae1885769bfc"],
  [CAMPAIGNS, "AGENT_APP_COLUMNS", "e82ba9e08f9ecea373a8b0ae"],
  [CAMPAIGNS, "ENDED_CAMPAIGN_STATUSES", "f5c329db7e423a48856dab52"],
  [CAMPAIGNS, "STOPPED_CAMPAIGN_STATUSES", "a523051f4dfcefa47c5a1a05"],
  [HANDLERS, "sweep.sarvam_campaign_stop", "4a9b7fff30f2e3d222f57662"],
  [`${LIB}/jobs/scheduler.server.ts`, "periodicJobs", "00ddeeeadf5be45d210629f4"],
  [REMAP, "blockedFor", "1f70ba525364142836293de7"],
  [REMAP, "guarded", "b679eb67150ddc8a1670d39f"],
  // A protected live customer (Smile Dental) is made quieter, never changed.
  [PROTECTED, "PROTECTED_CUSTOMERS", "bed3f08ca8301232b4348b53"],
  [PROTECTED, "isProtectedCustomer", "d29f743c3737d43284a6d6f6"],
  [PROTECTED, "assertNotProtected", "17ab855fb35cb8eec3c571d4"],
];

/** Names a safeguard must take from its own module, never from a local stand-in. */
const IMPORTS = {
  [OUTBOUND]: {
    authorizeOutboundDial: "outbound-eligibility.server",
    customerClosedForCalls: "outbound-eligibility.server",
    outboundEmergencyStopActive: "outbound-eligibility.server",
  },
  [CAMPAIGN]: {
    authorizeOutboundDial: "outbound-eligibility.server",
    customerClosedForCalls: "outbound-eligibility.server",
    outboundEmergencyStopActive: "outbound-eligibility.server",
  },
  [SESSIONS]: {
    authorizeOutboundDial: "outbound-eligibility.server",
    outboundEmergencyStopActive: "outbound-eligibility.server",
  },
  [CRON]: { campaignDispatchEnabled: "jobs/handlers.server" },
  [TELEPHONY]: { pausesOutbound: "number-line-state" },
  [ASSIGN]: { closedCustomerReason: "sarvam-resume-guard.server" },
  [INBOUND]: { resumeGuarded: "sarvam-resume-guard.server" },
  [REMAP]: { resumeGuarded: "sarvam-resume-guard.server" },
  [`${LIB}/sarvam-webhook-rotation.server.ts`]: { resumeGuarded: "sarvam-resume-guard.server" },
  [`${LIB}/provisioning-pipeline.server.ts`]: { resumeGuarded: "sarvam-resume-guard.server" },
  [CAMPAIGNS]: {
    SARVAM_CAMPAIGN_DISABLED_MESSAGE: "sarvam-api-client.server",
    isStoppingCampaignStatus: "sarvam-api-client.server",
    outboundCallingDisabled: "outbound-eligibility.server",
    outboundEmergencyStopActive: "outbound-eligibility.server",
  },
  [PROVIDER]: { SARVAM_CAMPAIGN_DISABLED_MESSAGE: "sarvam-api-client.server" },
};

/**
 * Tests that prove a safeguard, pinned whole: a weakened, skipped or removed test is refused
 * even though the file still runs and still counts as many tests. [file, hash of the parsed code]
 */
export const PINNED_TESTS = [
  // The startup check's own proof that it refuses a Worker that does not start.
  ["scripts/ops/worker-startup-smoke.test.mjs", "54b275846179b0f15d32d254"],
  [`${LIB}/sarvam-campaign-safety.test.ts`, "70f93f765d0ce74812977c5a"],
  // The admin pause and do-not-call rules. The database suite needs PostgreSQL, so the preflight
  // does not run it; it must still be the reviewed one.
  ["src/lib/outbound-pause-optout.server.test.ts", "148cdbf606e5189fedad4035"],
  ["supabase/migrations/closed_customer_outbound_guards.pg.test.ts", "8480ffff21570765e7591531"],
  // Every place a protected customer is refused, and what stays allowed.
  [`${LIB}/protected-customers.test.ts`, "836dc183db5b1b334b28f4c9"],
];

/**
 * The release's own checks, pinned whole: the preflight that decides what runs, and the startup
 * smoke test it runs. [file, hash of the parsed code]
 */
export const PINNED_FILES = [
  ["scripts/ops/release-preflight.mjs", "80a305e1d1ca22057a066889"],
  ["scripts/ops/worker-startup-smoke.mjs", "e06dbf6eac1627f41f67147b"],
];

/**
 * Safeguards at the place they act: `code` must stand, as written, in function `fn`, under
 * exactly the conditions in `under`, with nothing returning or throwing before it. `then` is
 * what it protects: every such call in `fn` must come after it, in the same block (`except` is
 * a reviewed statement that may call it earlier). `counts` fixes how often an expression occurs.
 */
export const PLACED = [
  // Every start and resume of a Sarvam-paced campaign ends in a refusal: only a stop is ok.
  {
    file: CAMPAIGNS,
    fn: "checkSarvamCampaignStatusChange",
    counts: { "ok: true": 1 },
    code: `return refuse(SARVAM_CAMPAIGN_DISABLED_MESSAGE);`,
  },
  {
    file: API,
    fn: "updateCampaign",
    then: "sarvamRequest",
    code: `
      if (input.status !== undefined && !isStoppingCampaignStatus(input.status))
        throw new TelephonyAdapterError(SARVAM_CAMPAIGN_DISABLED_MESSAGE, 403);`,
  },
  { file: API, fn: "uploadCohort", then: "fetchImpl", code: `refuseCohortUpload();` },
  {
    file: PROVIDER,
    fn: "uploadCohort",
    code: `throw new TelephonyAdapterError(SARVAM_CAMPAIGN_DISABLED_MESSAGE, 403);`,
  },
  {
    file: OUTBOUND,
    fn: "sendSarvamInstantOutboundCall",
    then: "createInstantOutbound",
    code: `
      const closedNow = await customerClosedForCalls(supabaseAdmin, phoneNumber.organization_id);
      const stopped = (await outboundEmergencyStopActive(supabaseAdmin))
        ? { reason: "emergency_stop", message: OUTBOUND_EMERGENCY_STOP_MESSAGE }
        : closedNow || !(await authorizeOutboundDial(supabaseAdmin, call.id))
          ? { reason: "customer_closed", message: OUTBOUND_CUSTOMER_CLOSED_MESSAGE }
          : null;
      if (stopped) {
        if (
          (await recordSarvamStartFailure(supabaseAdmin, call.id, new Error(stopped.reason))) ===
          "failed"
        )
          await finalizeTerminalCallSafely(supabaseAdmin, call.id);
        throw new Error(stopped.message);
      }`,
  },
  {
    file: CAMPAIGN,
    fn: "dispatchOneCampaign",
    under: ["loop"],
    then: "createInstantOutbound",
    code: `
      if (await customerClosedForCalls(supabaseAdmin, campaign.organization_id)) {
        console.warn("campaign_dispatch:customer_closed_before_dial", campaign.id, call.id);
        await stopBeforeDial("customer_closed: stopped before dialling");
        skipped++;
        break;
      }
      if (await outboundEmergencyStopActive(supabaseAdmin)) {
        console.warn("campaign_dispatch:emergency_stop_before_dial", campaign.id, call.id);
        await stopBeforeDial("emergency_stop: stopped before dialling");
        skipped++;
        emergencyStop = true;
        break;
      }
      if (!(await authorizeOutboundDial(supabaseAdmin, call.id))) {
        console.warn("campaign_dispatch:dial_not_authorized", campaign.id, call.id);
        await stopBeforeDial("not_authorized: stopped before dialling");
        skipped++;
        break;
      }`,
  },
  {
    file: SESSIONS,
    fn: "claimOutboundCall",
    then: "ok",
    except: `if (call.status === "ringing" && claim?.job_id === p.jobId) return ok();`,
    counts: { "ok: true": 1, "ok()": 3 },
    code: `
      const gate = await deps.checkAccess(call.organization_id, call.phone_number_id, "outbound");
      if (!gate.allowed) {
        await deps.db
          .from("call_logs")
          .update({
            status: "failed",
            failure_reason: "not_entitled_at_dial",
            ended_at: new Date(nowMs).toISOString(),
          })
          .eq("id", call.id)
          .eq("status", "initiated");
        return { ok: false, reason: "not_entitled" };
      }
      if (await outboundEmergencyStopActive(deps.db)) {
        await deps.db
          .from("call_logs")
          .update({
            status: "failed",
            failure_reason: "emergency_stop_at_dial",
            ended_at: new Date(nowMs).toISOString(),
          })
          .eq("id", call.id)
          .eq("status", "initiated");
        return { ok: false, reason: "outbound_paused" };
      }
      if (!(await authorizeOutboundDial(deps.db as never, call.id))) {
        await deps.db
          .from("call_logs")
          .update({
            status: "failed",
            failure_reason: "not_authorized_at_dial",
            ended_at: new Date(nowMs).toISOString(),
          })
          .eq("id", call.id)
          .eq("status", "initiated");
        return { ok: false, reason: "not_entitled" };
      }`,
  },
  {
    file: SESSIONS,
    fn: "claimOutboundCall",
    code: `
      if (call.status === "ringing" && claim?.job_id === p.jobId) return ok();
      if (call.status !== "initiated")
        return { ok: false, reason: TERMINAL.includes(call.status) ? "call_ended" : "already_claimed" };`,
  },
  {
    file: VOICE_CALL,
    fn: "dialOutbound",
    then: "dial",
    code: `
      let claimed: OutboundClaim;
      try {
        claimed = await p.claim({ callId, roomName: p.roomName, jobId: p.jobId });
        if (!E164_RE.test(claimed.toNumber) || !E164_RE.test(claimed.fromNumber))
          throw new Error("claim_returned_invalid_numbers");
      } catch (err) {
        const reason = \`claim_refused:\${String((err as { code?: unknown }).code ?? "error")
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, "_")
          .slice(0, 40)}\`;
        p.telemetry.emit("call.claim_refused", { reason });
        return { ok: false, reason, owned: false };
      }`,
  },
  {
    file: VOICE_WORKER,
    under: ["dispatch"],
    code: `
      const dialed = await dialOutbound({
        dispatch,
        jobId: ctx.job.id,
        trunkId: c.SIP_OUTBOUND_TRUNK_ID,
        roomName: ctx.room.name ?? "",
        maxCallSeconds: c.MAX_CALL_SECONDS,
        claim: (q) => claimOutbound(client, q),
        dial: (trunk, to, room, opts) => sip.createSipParticipant(trunk, to, room, opts),
        deleteRoom: () => ctx.deleteRoom(),
        client,
        telemetry: new CallTelemetry({
          callId: dispatch.outboundCallLogId,
          sipCallId: null,
          room: ctx.room.name ?? "",
        }),
      });`,
  },
  {
    file: HANDLERS,
    fn: "campaign.dispatch",
    then: "dispatchDueCampaigns",
    code: `if (!campaignDispatchEnabled()) return { skipped: "disabled" };`,
  },
  {
    file: CRON,
    fn: "POST",
    then: "dispatchDueCampaigns",
    code: `
      const { campaignDispatchEnabled } = await import("@/lib/jobs/handlers.server");
      if (!campaignDispatchEnabled()) {
        return new Response(JSON.stringify({ skipped: "disabled" }), {
          headers: { "content-type": "application/json" },
        });
      }`,
  },
  {
    file: ASSIGN,
    fn: "reassignLocked",
    code: `
      const closed = await closedCustomerReason(supabaseAdmin, params.toOrgId);
      if (closed) throw new Error(\`The number was not assigned: \${closed}.\`);
      if (await findOtherE164Holder(supabaseAdmin, before.e164, before.id))
        throw new Error(NUMBER_HELD_MESSAGE);`,
  },
  {
    file: ASSIGN,
    fn: "reassignLocked",
    code: `
      if (before.status === "suspended")
        throw new Error(
          "A suspended number cannot be reassigned. Activate it first, or release it and import it again.",
        );
      if (holdOf(before.metadata)) throw new Error(NUMBER_ON_HOLD_MESSAGE);`,
  },
  {
    file: ASSIGN,
    fn: "reassignLocked",
    code: `
      const closedNow = await closedCustomerReason(supabaseAdmin, params.toOrgId);
      if (closedNow) throw new Error(\`The number was not assigned: \${closedNow}.\`);`,
  },
  {
    file: ASSIGN,
    fn: "checkActivation",
    code: `
      const closed = await closedCustomerReason(supabaseAdmin, organizationId);
      if (closed) throw new Error(\`The number was not activated: \${closed}.\`);
      if (await findOtherE164Holder(supabaseAdmin, number.e164, number.id))
        throw new Error(
          \`\${number.e164} is on record more than once, so who it belongs to is not certain and it was not activated. Release the extra record first.\`,
        );`,
  },
  {
    file: ASSIGN,
    fn: "setAssignedNumberDirection",
    under: ["params.enabled"],
    code: `
      const closed = await closedCustomerReason(supabaseAdmin, organizationId);
      if (closed) throw new Error(\`Calling was not switched on: \${closed}.\`);
      if (await findOtherE164Holder(supabaseAdmin, before.e164, before.id))
        throw new Error(
          "Calling was not switched on: the number is on record more than once. Release the extra record first.",
        );`,
  },
  {
    file: ASSIGN,
    fn: "removeAdminHold",
    under: ["before.organization_id"],
    code: `
      const closed = await closedCustomerReason(supabaseAdmin, before.organization_id);
      if (closed) throw new Error(\`The hold was not removed: \${closed}.\`);`,
  },
  // A deployment just adopted or created is checked like a resumed one, even if creating failed.
  {
    file: INBOUND,
    fn: "createUnderLock",
    under: ["existing.length > 0"],
    code: `
      await lock.confirm();
      await recordAndCheck(made(match!.deploymentId, "adopted"));`,
  },
  {
    file: INBOUND,
    fn: "createUnderLock",
    under: [],
    code: `
      try {
        created = await adapter.createInboundDeployment({
          name,
          appId: agentConfig.sarvam_app_id,
          appVersion: agentConfig.sarvam_app_version,
          connectionId: connection.provider_connection_id,
          phoneNumbers,
          webhookConfig: { url: webhook.url, metadata: { organization_id: organizationId } },
        });
      } catch (err) {
        await stopLostCreation(err);
        throw err;
      }
      await recordAndCheck(made(created.deploymentId, "created"));`,
  },
  {
    file: REMAP,
    fn: "setVersion",
    code: `
      const edit = () => deps.setDeploymentAppVersion(number.deploymentId, version);
      if (found && found.status !== "active") return edit();
      await guarded(found?.phoneNumbers ?? [number.e164], edit);`,
  },
];

/**
 * Everything that can place a call, start the dispatcher or create or re-version a deployment:
 * where each name may appear, and how often (types aside). A new use fails until reviewed.
 */
export const SINKS = {
  createInstantOutbound: { [CAMPAIGN]: 1, [OUTBOUND]: 1, [API]: 1, [PROVIDER]: 2 },
  apiCreateInstantOutbound: { [PROVIDER]: 2 },
  createSipParticipant: { [VOICE_WORKER]: 1 },
  dispatchDueCampaigns: { [CAMPAIGN]: 1, [HANDLERS]: 2, [CRON]: 2 },
  createInboundDeployment: { [INBOUND]: 1, [PROVIDER]: 1 },
  apiCreateDeployment: { [PROVIDER]: 2 },
  apiSetDeploymentStatus: { [PROVIDER]: 2 },
  setDeploymentAppVersion: { [INBOUND]: 1, [REMAP]: 4 },
  updateCampaign: { [CAMPAIGNS]: 2, [API]: 1, [PROVIDER]: 2 },
  apiUpdateCampaign: { [PROVIDER]: 2 },
  uploadCohort: { [API]: 1, [PROVIDER]: 1 },
  apiUploadCohort: {},
  changeSarvamCampaign: { [SARVAM_ADMIN]: 2, [CAMPAIGNS]: 1 },
};
/** The raw provider requests: only the adapter may take them from the API client. */
const RAW =
  /^(createInstantOutbound|createDeployment|updateDeployment|setDeploymentStatus|updateCampaign|uploadCohort)$/;

const SOURCE = /^(src|server|services\/voice-agent\/src)\/.*\.(m|c)?[jt]sx?$/;
const TEST = /\.(test|spec|test-helper)(\.(m|c)?[jt]sx?)?$/;

const squash = (text) =>
  text
    .replace(/\s+/g, " ")
    .replace(/ ?([()[\]{},;]) ?/g, "$1")
    .replace(/,([)\]}])/g, "$1")
    .trim();
const printer = ts.createPrinter({ removeComments: true });
const printed = (node) =>
  squash(printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()));
const parse = (path, text) =>
  ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    /x$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
const nameOf = (node) =>
  node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
const callee = (call) =>
  ts.isPropertyAccessExpression(call.expression)
    ? call.expression.name.text
    : nameOf(call.expression);

/** Functions, variables, methods and function-valued properties called `name`. */
function declarations(sf, name) {
  const found = [];
  walk(sf, (n) => {
    if (
      (ts.isFunctionDeclaration(n) ||
        ts.isVariableDeclaration(n) ||
        ts.isMethodDeclaration(n) ||
        (ts.isPropertyAssignment(n) &&
          (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)))) &&
      nameOf(n.name) === name
    )
      found.push(n);
  });
  return found;
}
/** A variable is pinned with its whole statement, so `const` and `export` count. */
const pinned = (node) => (ts.isVariableDeclaration(node) ? node.parent.parent : node);
export const definitionHash = (node) =>
  createHash("sha256")
    .update(printed(pinned(node)))
    .digest("hex")
    .slice(0, 24);

function definitionProblems(file) {
  const problems = [];
  for (const [path, name, hash] of DEFINITIONS) {
    const sf = file(path);
    if (!sf) {
      problems.push(`${path} is missing (${name})`);
      continue;
    }
    const found = declarations(sf, name);
    let reassigned = false;
    walk(sf, (n) => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        nameOf(n.left) === name
      )
        reassigned = true;
    });
    if (found.length !== 1 || reassigned)
      problems.push(`${path}: ${name} must be defined exactly once and never replaced`);
    else if (definitionHash(found[0]) !== hash)
      problems.push(`${path}: the safeguard ${name} is not the reviewed one`);
  }
  return problems;
}

function importProblems(file) {
  const problems = [];
  for (const [path, names] of Object.entries(IMPORTS)) {
    const sf = file(path);
    if (!sf) {
      problems.push(`${path} is missing`);
      continue;
    }
    for (const [name, from] of Object.entries(names)) {
      let good = 0;
      let other = 0;
      walk(sf, (n) => {
        if (
          !(
            ts.isImportSpecifier(n) ||
            ts.isImportClause(n) ||
            ts.isNamespaceImport(n) ||
            ts.isBindingElement(n) ||
            ts.isVariableDeclaration(n) ||
            ts.isParameter(n) ||
            ts.isFunctionDeclaration(n) ||
            ts.isClassDeclaration(n)
          ) ||
          nameOf(n.name) !== name
        )
          return;
        let source;
        if (ts.isImportSpecifier(n) && !n.propertyName)
          source = n.parent.parent.parent.moduleSpecifier.text;
        if (ts.isBindingElement(n) && !n.propertyName) {
          const value = n.parent.parent.initializer;
          const call = value && ts.isAwaitExpression(value) ? value.expression : undefined;
          if (
            call &&
            ts.isCallExpression(call) &&
            call.expression.kind === ts.SyntaxKind.ImportKeyword
          )
            source = nameOf(call.arguments[0]);
        }
        if (source?.replace(/\.ts$/, "").endsWith(from)) good += 1;
        else other += 1;
      });
      if (!good || other) problems.push(`${path}: ${name} must come from ${from} and nowhere else`);
    }
  }
  return problems;
}

/** The conditions a block runs under inside `fn`, and whether something leaves before it. */
function reach(block, index, fn) {
  const under = [];
  let early = false;
  const exits = (statements) =>
    statements.some(
      (s) =>
        ts.isReturnStatement(s) ||
        ts.isThrowStatement(s) ||
        ts.isBreakStatement(s) ||
        ts.isContinueStatement(s),
    );
  if (exits(block.statements.slice(0, index))) early = true;
  for (let node = block; node !== fn && node.parent; node = node.parent) {
    const parent = node.parent;
    if (ts.isIfStatement(parent) && node !== parent.expression)
      under.unshift(`${node === parent.elseStatement ? "else " : ""}${printed(parent.expression)}`);
    else if (ts.isIterationStatement(parent, false)) under.unshift("loop");
    else if (ts.isCatchClause(parent)) under.unshift("catch");
    else if (ts.isCaseOrDefaultClause(parent)) under.unshift("case");
    else if (ts.isConditionalExpression(parent)) under.unshift("?:");
    else if (ts.isBinaryExpression(parent) && /&&|\|\||\?\?/.test(parent.operatorToken.getText()))
      under.unshift("&&");
    if (ts.isBlock(parent) && exits(parent.statements.slice(0, parent.statements.indexOf(node))))
      early = true;
  }
  return { under, early };
}

function placedProblems(file) {
  const problems = [];
  for (const spec of PLACED) {
    const { file: path, fn, code, then, except, counts, under = [] } = spec;
    const sf = file(path);
    const what = `${path}${fn ? `, ${fn}` : ""}`;
    const first = squash(code).slice(0, 70);
    if (!sf) {
      problems.push(`${path} is missing`);
      continue;
    }
    const scopes = fn ? declarations(sf, fn) : [sf];
    if (scopes.length !== 1) {
      problems.push(`${what}: it must be defined exactly once`);
      continue;
    }
    const scope = scopes[0];
    const expected = parse("expected.ts", `async function _() {${code}\n}`).statements[0].body
      .statements;
    const want = expected.map(printed);
    const matches = [];
    walk(scope, (n) => {
      if (!ts.isBlock(n)) return;
      const have = n.statements.map(printed);
      have.forEach((_, i) => {
        if (want.every((w, j) => have[i + j] === w)) matches.push({ block: n, index: i });
      });
    });
    if (matches.length !== 1) {
      problems.push(`${what}: the safeguard is missing or changed: ${first}`);
      continue;
    }
    const { block, index } = matches[0];
    const at = reach(block, index, scope);
    if (at.under.join(" | ") !== under.map(squash).join(" | ") || at.early)
      problems.push(`${what}: the safeguard can be skipped: ${first}`);
    if (then) {
      const after = block.statements[index + want.length - 1].end;
      const allowed = except ? squash(printed(parse("e.ts", except).statements[0])) : undefined;
      let protectedCalls = 0;
      walk(scope, (n) => {
        if (!ts.isCallExpression(n) || callee(n) !== then) return;
        if (n.pos >= after && n.end <= block.end) protectedCalls += 1;
        else {
          let excused = false;
          for (let p = n; allowed && p !== scope; p = p.parent)
            if (ts.isStatement(p) && printed(p) === allowed) excused = true;
          if (!excused) problems.push(`${what}: ${then} is reached without the safeguard`);
        }
      });
      if (!protectedCalls) problems.push(`${what}: ${then} no longer follows the safeguard`);
    }
    for (const [expression, times] of Object.entries(counts ?? {})) {
      let n = 0;
      walk(scope, (node) => {
        if (
          (ts.isCallExpression(node) || ts.isPropertyAssignment(node)) &&
          printed(node) === expression
        )
          n += 1;
      });
      if (n !== times)
        problems.push(`${what}: "${expression}" occurs ${n} times, reviewed ${times}`);
    }
  }
  return problems;
}

/** How often each sink name appears in each source file (types and comments aside). */
export function sinkUses(sources) {
  const uses = Object.fromEntries(Object.keys(SINKS).map((name) => [name, {}]));
  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
      const name = nameOf(n);
      if (name !== undefined && Object.hasOwn(uses, name))
        uses[name][sf.fileName] = (uses[name][sf.fileName] ?? 0) + 1;
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return uses;
}

function sinkProblems(sources) {
  const uses = sinkUses(sources);
  const problems = [];
  for (const [name, reviewed] of Object.entries(SINKS))
    for (const path of new Set([...Object.keys(reviewed), ...Object.keys(uses[name])]))
      if (reviewed[path] !== uses[name][path])
        problems.push(
          `${path}: ${name} appears ${uses[name][path] ?? 0} times, reviewed ${reviewed[path] ?? 0}`,
        );
  return problems;
}

/** Every resume is checked; every other change of a deployment's status is a literal pause. */
function resumeProblems(sources) {
  const problems = [];
  for (const sf of sources) {
    walk(sf, (n) => {
      const bad = (why) => problems.push(`${sf.fileName}: ${why}`);
      if (
        ts.isPropertyAccessExpression(n) &&
        n.name.text === "setDeploymentStatus" &&
        !(ts.isCallExpression(n.parent) && n.parent.expression === n) &&
        !(ts.isPropertyAssignment(n.parent) && nameOf(n.parent.name) === "setDeploymentStatus")
      )
        bad("setDeploymentStatus is passed around instead of being called");
      if (ts.isElementAccessExpression(n) && nameOf(n.argumentExpression) === "setDeploymentStatus")
        bad("setDeploymentStatus is reached by name");
      if (!ts.isCallExpression(n) || callee(n) !== "setDeploymentStatus") return;
      const action = n.arguments[1];
      if (action && ts.isStringLiteral(action) && action.text === "pause") return;
      if (action && ts.isStringLiteral(action) && action.text === "resume") {
        for (let p = n; p.parent; p = p.parent) {
          const up = p.parent;
          if (ts.isCallExpression(up) && ts.isArrowFunction(p)) {
            const by = nameOf(up.expression);
            if (by === "resumeGuarded" && up.arguments.indexOf(p) === 3) return;
            if (by === "guarded" && sf.fileName === REMAP && up.arguments.indexOf(p) === 1) return;
          }
          // Reached only through the version move, which is itself guarded (PLACED, SINKS).
          if (
            ts.isFunctionDeclaration(up) &&
            up.name?.text === "setDeploymentAppVersion" &&
            sf.fileName === INBOUND
          )
            return;
        }
        bad("a deployment is resumed outside resumeGuarded");
        return;
      }
      // An adapter that only hands its caller's action on: the caller is checked by this rule.
      const arrow = n.parent;
      if (
        ts.isArrowFunction(arrow) &&
        ts.isPropertyAssignment(arrow.parent) &&
        nameOf(arrow.parent.name) === "setDeploymentStatus" &&
        n.arguments.every((a, i) => nameOf(a) === nameOf(arrow.parameters[i]?.name))
      )
        return;
      bad("a deployment's status is changed with an action that cannot be checked");
    });
    for (const n of sf.statements) {
      if (!ts.isImportDeclaration(n) || !/sarvam-api-client/.test(nameOf(n.moduleSpecifier) ?? ""))
        continue;
      const bound = n.importClause?.namedBindings;
      if (sf.fileName === PROVIDER || !bound || n.importClause.isTypeOnly) continue;
      if (
        ts.isNamespaceImport(bound) ||
        bound.elements.some((e) => !e.isTypeOnly && RAW.test((e.propertyName ?? e.name).text))
      )
        problems.push(`${sf.fileName}: provider requests are made only through the adapter`);
    }
    walk(sf, (n) => {
      const spec =
        ts.isImportDeclaration(n) || ts.isExportDeclaration(n)
          ? nameOf(n.moduleSpecifier)
          : ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword
            ? nameOf(n.arguments[0])
            : undefined;
      if (spec && TEST.test(spec)) problems.push(`${sf.fileName}: production code imports ${spec}`);
    });
  }
  return problems;
}

export const testHash = (path, text) =>
  createHash("sha256")
    .update(squash(printer.printFile(parse(path, text))))
    .digest("hex")
    .slice(0, 24);

function testProblems(repo) {
  const check = (pins, missing, changed) =>
    pins.flatMap(([path, hash]) => {
      const text = repo.text(path);
      if (text === null) return [missing(path)];
      return testHash(path, text) === hash ? [] : [changed(path)];
    });
  return [
    ...check(
      PINNED_TESTS,
      (path) => `the safety tests ${path} are missing`,
      (path) => `${path}: these safety tests are not the reviewed ones`,
    ),
    ...check(
      PINNED_FILES,
      (path) => `the release check ${path} is missing`,
      (path) => `${path}: this release check is not the reviewed one`,
    ),
  ];
}

const parsed = new Map();
function reader(repo) {
  return (path) => {
    const text = repo.text(path);
    if (text === null) return null;
    const key = `${path}\0${text}`;
    if (!parsed.has(key)) parsed.set(key, parse(path, text));
    return parsed.get(key);
  };
}

/** `repo` is { files, text(path) }. Reads only. */
export function codeProblems(repo) {
  const file = reader(repo);
  const sources = repo.files
    .filter((f) => SOURCE.test(f) && !TEST.test(f))
    .map(file)
    .filter(Boolean);
  return [
    ...definitionProblems(file),
    ...importProblems(file),
    ...placedProblems(file),
    ...sinkProblems(sources),
    ...resumeProblems(sources),
    ...testProblems(repo),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "hashes") {
    console.error("usage: release-code.mjs hashes");
    process.exit(2);
  }
  for (const [path, name] of DEFINITIONS)
    for (const node of declarations(parse(path, readFileSync(path, "utf8")), name))
      console.log(`${definitionHash(node)} ${path} ${name}`);
  for (const [path] of [...PINNED_TESTS, ...PINNED_FILES])
    console.log(`${testHash(path, readFileSync(path, "utf8"))} ${path} (whole file)`);
}
