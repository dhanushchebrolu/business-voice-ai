import { TelephonyAdapterError } from "./adapter.ts";

/**
 * Centralized HTTP client for Sarvam's Voice Agents *management* APIs
 * (deployments, campaigns, instant outbound) — distinct from the
 * `api-subscription-key`-authenticated chat/STT/TTS surface in
 * sarvam.server.ts and from the webhook-processing path in
 * sarvam-provider.server.ts, which never calls out to Sarvam at all.
 *
 * VERIFICATION STATUS: the four endpoint paths below (and the `X-API-Key`
 * auth header) were supplied directly in this conversation as
 * already-verified/documented API contracts — this session has never
 * independently fetched Sarvam's docs (network egress to
 * docs.sarvam.ai/apps.sarvam.ai is blocked at the proxy level) and has never
 * had a live SARVAM_API_KEY to exercise a real request. The inbound-
 * deployment and instant-outbound request bodies were later supplied
 * verbatim as ground-truth examples (connection_configs as an array of
 * {connection_id, phone_numbers} for deployments; the nested
 * app_config/user_config/webhook_config shape for instant outbound — see
 * toDeploymentRequestBody/toInstantOutboundBody) and this file was aligned
 * to match exactly. Anything NOT covered by one of those confirmed examples
 * (campaign list/get/update paths and bodies) remains this session's
 * best-effort construction, cross-checked only against the independently-
 * verified webhook payload field names (app_id, app_version, deployment_id,
 * campaign_id, interaction_id) where they overlap, and is flagged at its
 * point of use below. If a real request ever comes back 400, check field
 * names here first.
 *
 * Every function here is a pure request/response boundary: it builds one
 * request, sends it, and normalizes the response or error. No tenant
 * validation, entitlement checks, or database access happen in this file —
 * that is the callers' job (sarvam-provider.server.ts's adapter methods,
 * and ultimately sarvam-admin.functions.ts / the outbound server function).
 * `fetchImpl` is always injectable so tests can exercise every branch here
 * (success, 400/401/403/429/500/503, timeout) without a real network call.
 *
 * SARVAM_API_KEY is read once by the caller and passed in as `apiKey` — it
 * is placed only in the `X-API-Key` request header, never logged, never
 * included in a thrown error message, and never echoed back in any return
 * value.
 */

export interface SarvamApiClientConfig {
  apiKey: string;
  orgId: string;
  workspaceId: string;
  /** Defaults to global fetch — injectable so tests never hit a real network. */
  fetchImpl?: typeof fetch | undefined;
  /** Defaults to 15000ms. */
  timeoutMs?: number | undefined;
}

const SARVAM_APPS_BASE_URL = "https://apps.sarvam.ai";
const DEFAULT_TIMEOUT_MS = 15_000;

function scopedPath(config: SarvamApiClientConfig, apiFamily: string, resource: string): string {
  return `/api/${apiFamily}/v1/orgs/${encodeURIComponent(config.orgId)}/workspaces/${encodeURIComponent(config.workspaceId)}/${resource}`;
}

function asPlainObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function extractSafeErrorMessage(parsed: unknown): string | undefined {
  const obj = asPlainObject(parsed);
  if (!obj) return undefined;
  for (const key of ["message", "error", "detail", "error_description"]) {
    const v = obj[key];
    if (typeof v === "string" && v) return v.slice(0, 300);
    // Sarvam's documented shape: { error: { code, message } }.
    const nested = asPlainObject(v);
    if (nested) {
      const text = [nested["code"], nested["message"]].filter((x) => typeof x === "string" && x);
      if (text.length) return text.join(": ").slice(0, 300);
    }
    // FastAPI validation shape: { detail: [{ loc, msg }] }.
    if (Array.isArray(v) && v.length) {
      const text = v
        .map((d) => {
          const item = asPlainObject(d);
          const loc = Array.isArray(item?.["loc"]) ? (item["loc"] as unknown[]).join(".") : "";
          return [loc, item?.["msg"]].filter((x) => typeof x === "string" && x).join(": ");
        })
        .filter(Boolean)
        .join("; ");
      if (text) return text.slice(0, 300);
    }
  }
  return undefined;
}

// Values that must never reach a log line: our webhook verify_token and any key-like field.
const redactSecrets = (s: string): string =>
  s
    .replace(/(verify_token=)[^&"'\s]+/gi, "$1[redacted]")
    .replace(/("(?:api[_-]?key|token|secret|authorization)"\s*:\s*")[^"]*/gi, "$1[redacted]");

const DIAGNOSTIC_HEADERS = [
  "content-type",
  "content-length",
  "x-request-id",
  "x-correlation-id",
  "x-trace-id",
  "x-amzn-requestid",
  "x-amzn-errortype",
  "cf-ray",
  "server",
  "via",
];

/** Sanitized facts about a failed Sarvam call: enough to diagnose it or quote to Sarvam support. */
function logSarvamFailure(
  apiKey: string,
  method: string,
  path: string,
  res: Response,
  rawText: string,
  body?: Record<string, unknown>,
): string | undefined {
  const headers: Record<string, string> = {};
  for (const name of DIAGNOSTIC_HEADERS) {
    const v = res.headers.get(name);
    if (v) headers[name] = v.slice(0, 120);
  }
  const requestId =
    headers["x-request-id"] ??
    headers["x-correlation-id"] ??
    headers["x-trace-id"] ??
    headers["x-amzn-requestid"] ??
    headers["cf-ray"];
  console.error("sarvam_api:error", {
    // Shape only, never the value: tells a malformed pasted key from a rejected one.
    keyShape: {
      length: apiKey.length,
      whitespace: /\s/.test(apiKey),
      quotes: /["'`]/.test(apiKey),
      safeCharsOnly: /^[A-Za-z0-9_.-]+$/.test(apiKey),
      // Lengths of the whitespace/quote-separated parts and which punctuation appears: structure, no content.
      parts: apiKey
        .split(/[\s"'`]+/)
        .filter(Boolean)
        .map((p) => p.length),
      // Segment lengths between underscores, and whether each is letters-only: compares the key's
      // layout with Sarvam's `xx_xxxxxxx_…` keys without revealing a character.
      segments: apiKey.split("_").map((s) => `${s.length}${/^[A-Za-z]*$/.test(s) ? "a" : "x"}`),
      punctuation: [...new Set(apiKey.replace(/[A-Za-z0-9]/g, ""))].map((c) =>
        c.charCodeAt(0) < 32 ? `0x${c.charCodeAt(0).toString(16)}` : c,
      ),
    },
    method,
    path: redactSecrets(path),
    status: res.status,
    headers,
    body: redactSecrets(rawText.slice(0, 800)),
    request: body ? redactSecrets(JSON.stringify(body)).slice(0, 1500) : undefined,
  });
  return requestId;
}

/**
 * Normalizes any non-2xx Sarvam response into a TelephonyAdapterError whose
 * status mirrors Sarvam's own, per the required 400/401/403/429/500/503
 * handling. Never includes request headers (so the API key can never leak
 * through an error message) — only a best-effort safe snippet of the
 * response body.
 */
function mapErrorResponse(status: number, parsed: unknown, rawText: string): TelephonyAdapterError {
  const safeDetail = extractSafeErrorMessage(parsed) ?? rawText.slice(0, 200);
  const suffix = safeDetail ? ` ${safeDetail}` : "";
  switch (status) {
    case 400:
      return new TelephonyAdapterError(`Sarvam rejected the request as invalid.${suffix}`, 400);
    case 401:
      return new TelephonyAdapterError("Sarvam rejected the API key as invalid or expired.", 401);
    case 402:
      return new TelephonyAdapterError(
        `Sarvam refused the request: the Sarvam account is out of credits. Top up Sarvam credits, then try again.${suffix}`,
        402,
      );
    case 403:
      return new TelephonyAdapterError("Sarvam denied access to this org/workspace/resource.", 403);
    case 429:
      return new TelephonyAdapterError(
        "Sarvam rate-limited this request. Please retry shortly.",
        429,
      );
    case 500:
    case 502:
    case 503:
    case 504:
      return new TelephonyAdapterError("Sarvam is temporarily unavailable. Please retry.", 503);
    default:
      return new TelephonyAdapterError(
        `Sarvam returned an unexpected error (${status}).${suffix}`,
        status,
      );
  }
}

async function sarvamRequest<T>(
  config: SarvamApiClientConfig,
  method: "GET" | "POST" | "PATCH" | "PUT",
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetchImpl(`${SARVAM_APPS_BASE_URL}${path}`, {
      method,
      headers: {
        "X-API-Key": config.apiKey,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    // The request may have reached Sarvam before the timeout or connection
    // failure, so whatever it asked for may have happened.
    if (err instanceof Error && err.name === "AbortError") {
      throw new TelephonyAdapterError("Sarvam did not respond in time. Please retry.", 503, true);
    }
    throw new TelephonyAdapterError("Could not reach Sarvam. Please retry.", 503, true);
  } finally {
    clearTimeout(timer);
  }

  const rawText = await res.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!res.ok) {
    const requestId = logSarvamFailure(config.apiKey, method, path, res, rawText, body);
    const error = mapErrorResponse(res.status, parsed, rawText);
    if (requestId) error.message += ` (Sarvam request ${requestId})`;
    error.outcomeUnknown = !DEFINITE_REJECTION_STATUSES.has(res.status);
    const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    if (retryAfter !== undefined) {
      error.retryAfterSeconds = retryAfter;
      error.message += ` Sarvam asked to wait ${retryAfter}s.`;
    }
    throw error;
  }
  return parsed as T;
}

/**
 * Responses that prove Sarvam rejected the request without acting on it:
 * malformed input, authentication/authorization, insufficient account
 * credits (402: no call is placed), unknown resource, validation. Everything else — 5xx, 408, 409, and 429 (Sarvam doesn't
 * document that a rate-limited outbound request was never placed) — leaves
 * the outcome unknown.
 */
const DEFINITE_REJECTION_STATUSES = new Set([400, 401, 402, 403, 404, 422]);

/** Retry-After as delay-seconds or an HTTP date; undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Math.min(Number(v), 86_400);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.min(Math.ceil((at - now) / 1000), 86_400));
}

/* ------------------------------------------------------------------ */
/* 1 & 2. Inbound deployment create / update                            */
/*    POST   /api/app-authoring/v1/orgs/{org}/workspaces/{ws}/deployments */
/*    PATCH  .../deployments/{deployment_id}                            */
/* ------------------------------------------------------------------ */

/** Where Sarvam sends call-completion events for a deployment (documented `webhook_config`). */
export interface DeploymentWebhookConfig {
  url: string;
  metadata?: Record<string, string> | undefined;
}

export interface DeploymentRequestShape {
  webhookConfig?: DeploymentWebhookConfig | undefined;
  name: string;
  description?: string | undefined;
  appId: string;
  appVersion: number;
  connectionId: string;
  phoneNumbers: string[];
  inboundConfig?:
    { startTime: string; endTime: string; allowedDays: string[]; timezone: string } | undefined;
}

export interface DeploymentResult {
  deploymentId: string;
  raw: Record<string, unknown>;
}

/**
 * Field names confirmed directly by the requester as a ground-truth example
 * body (connection_configs as an array of {connection_id, phone_numbers},
 * not flat top-level fields — the flat shape this function used before was
 * this session's own unverified reconstruction and never matched a
 * confirmed example). inbound_config.{start_time,end_time,allowed_days,
 * timezone} was likewise supplied verbatim.
 */
function toDeploymentRequestBody(input: DeploymentRequestShape): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: input.name,
    app_id: input.appId,
    app_version: input.appVersion,
    connection_configs: [{ connection_id: input.connectionId, phone_numbers: input.phoneNumbers }],
  };
  if (input.description !== undefined) body["description"] = input.description;
  if (input.inboundConfig) {
    body["inbound_config"] = {
      start_time: input.inboundConfig.startTime,
      end_time: input.inboundConfig.endTime,
      allowed_days: input.inboundConfig.allowedDays,
      timezone: input.inboundConfig.timezone,
    };
  }
  if (input.webhookConfig) body["webhook_config"] = toWebhookConfig(input.webhookConfig);
  return body;
}

function toWebhookConfig(w: DeploymentWebhookConfig): Record<string, unknown> {
  return { url: w.url, ...(w.metadata ? { metadata: w.metadata } : {}) };
}

function parseDeploymentResponse(parsed: unknown): DeploymentResult {
  const obj = asPlainObject(parsed);
  const deploymentId = obj?.["deployment_id"];
  if (typeof deploymentId !== "string" || !deploymentId) {
    throw new TelephonyAdapterError(
      "Sarvam accepted the deployment request but the response did not include a deployment_id.",
      502,
    );
  }
  return { deploymentId, raw: obj ?? {} };
}

export async function createDeployment(
  config: SarvamApiClientConfig,
  input: DeploymentRequestShape,
): Promise<DeploymentResult> {
  const parsed = await sarvamRequest<unknown>(
    config,
    "POST",
    scopedPath(config, "app-authoring", "deployments"),
    toDeploymentRequestBody(input),
  );
  return parseDeploymentResponse(parsed);
}

export interface UpdateDeploymentInput {
  name?: string | undefined;
  description?: string | undefined;
  /** A newly committed version of the same agent (documented as updatable; app_id is not). */
  appVersion?: number | undefined;
  webhookConfig?: DeploymentWebhookConfig | undefined;
  phoneNumbers?: string[] | undefined;
  inboundConfig?:
    { startTime: string; endTime: string; allowedDays: string[]; timezone: string } | undefined;
}

export async function updateDeployment(
  config: SarvamApiClientConfig,
  deploymentId: string,
  input: UpdateDeploymentInput,
): Promise<DeploymentResult> {
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) body["name"] = input.name;
  if (input.description !== undefined) body["description"] = input.description;
  if (input.appVersion !== undefined) body["app_version"] = input.appVersion;
  if (input.webhookConfig) body["webhook_config"] = toWebhookConfig(input.webhookConfig);
  if (input.phoneNumbers !== undefined) body["phone_numbers"] = input.phoneNumbers;
  if (input.inboundConfig) {
    body["inbound_config"] = {
      start_time: input.inboundConfig.startTime,
      end_time: input.inboundConfig.endTime,
      allowed_days: input.inboundConfig.allowedDays,
      timezone: input.inboundConfig.timezone,
    };
  }
  const parsed = await sarvamRequest<unknown>(
    config,
    "PATCH",
    scopedPath(config, "app-authoring", `deployments/${encodeURIComponent(deploymentId)}`),
    body,
  );
  return parseDeploymentResponse(parsed);
}

/* ------------------------------------------------------------------ */
/* 3. Campaigns                                                         */
/*    GET   /api/scheduling/v1/orgs/{org}/workspaces/{ws}/campaigns     */
/*    GET   .../campaigns/{campaign_id}                                 */
/*    PATCH .../campaigns/{campaign_id}                                 */
/*    (the /campaigns list path itself is the one endpoint this session */
/*    was given verbatim as a read-only test target — see the migration */
/*    report; everything else on this path family follows the same     */
/*    org/workspace-scoping convention, not independently confirmed.)   */
/* ------------------------------------------------------------------ */

export interface SarvamCampaign {
  campaignId: string;
  raw: Record<string, unknown>;
}

function parseCampaign(parsed: unknown): SarvamCampaign {
  const obj = asPlainObject(parsed);
  const campaignId = obj?.["campaign_id"];
  if (typeof campaignId !== "string" || !campaignId) {
    throw new TelephonyAdapterError(
      "Sarvam returned a campaign response without a campaign_id.",
      502,
    );
  }
  return { campaignId, raw: obj ?? {} };
}

export interface ListCampaignsResult {
  campaigns: SarvamCampaign[];
  raw: unknown;
}

export async function listCampaigns(config: SarvamApiClientConfig): Promise<ListCampaignsResult> {
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    scopedPath(config, "scheduling", "campaigns"),
  );
  const obj = asPlainObject(parsed);
  const list: unknown = Array.isArray(parsed) ? parsed : (obj?.["campaigns"] ?? obj?.["items"]);
  const total = obj?.["total"];
  // An unfamiliar or partial answer must never read as "no campaigns": closing a customer
  // relies on this list to find what may still be dialling. Further pages are not followed.
  if (
    !Array.isArray(list) ||
    obj?.["has_more"] === true ||
    obj?.["next_page_uri"] ||
    (typeof total === "number" && total > list.length)
  )
    throw new TelephonyAdapterError("Sarvam did not return the complete campaign list.", 502);
  return { campaigns: list.map(parseCampaign), raw: parsed };
}

export async function getCampaign(
  config: SarvamApiClientConfig,
  campaignId: string,
): Promise<SarvamCampaign> {
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    scopedPath(config, "scheduling", `campaigns/${encodeURIComponent(campaignId)}`),
  );
  return parseCampaign(parsed);
}

export interface UpdateCampaignInput {
  name?: string | undefined;
  /** Exact accepted string values unverified — passed through as given. */
  status?: string | undefined;
  webhookConfig?:
    { url?: string | undefined; metadata?: Record<string, unknown> | undefined } | undefined;
}

/**
 * Sarvam-paced campaigns are DISABLED: Sarvam would place their calls without ClickAI's own
 * outbound checks. Nothing in ClickAI may start or resume one, and there is no setting, role or
 * argument that allows it. Re-enabling needs those checks to cover Sarvam's calls first.
 */
export const SARVAM_CAMPAIGN_DISABLED_MESSAGE =
  "Sarvam-paced campaigns are disabled: ClickAI cannot yet apply outbound authorization, opt-outs, billing, calling hours, the allowlist or call logging to calls Sarvam places. Starting and resuming are refused; stopping still works.";

/** The only statuses ClickAI may ask for: the ones that stop dialling. */
const STOPPING_CAMPAIGN_STATUSES = new Set([
  "paused",
  "pause",
  "cancelled",
  "canceled",
  "cancel",
  "stopped",
  "stop",
]);
export const isStoppingCampaignStatus = (status: string): boolean =>
  STOPPING_CAMPAIGN_STATUSES.has(status.trim().toLowerCase());

export async function updateCampaign(
  config: SarvamApiClientConfig,
  campaignId: string,
  input: UpdateCampaignInput,
): Promise<SarvamCampaign> {
  // The last gate before the request leaves, whatever called this.
  if (input.status !== undefined && !isStoppingCampaignStatus(input.status))
    throw new TelephonyAdapterError(SARVAM_CAMPAIGN_DISABLED_MESSAGE, 403);
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) body["name"] = input.name;
  if (input.status !== undefined) body["status"] = input.status;
  if (input.webhookConfig) {
    const webhookConfig: Record<string, unknown> = {};
    if (input.webhookConfig.url !== undefined) webhookConfig["url"] = input.webhookConfig.url;
    if (input.webhookConfig.metadata !== undefined)
      webhookConfig["metadata"] = input.webhookConfig.metadata;
    body["webhook_config"] = webhookConfig;
  }
  const parsed = await sarvamRequest<unknown>(
    config,
    "PATCH",
    scopedPath(config, "scheduling", `campaigns/${encodeURIComponent(campaignId)}`),
    body,
  );
  return parseCampaign(parsed);
}

/* ------------------------------------------------------------------ */
/* 4. Instant outbound                                                  */
/*    POST /api/outbounds/v1/orgs/{org}/workspaces/{ws}/outbounds       */
/* ------------------------------------------------------------------ */

/**
 * Request shape supplied directly by the user as an already-confirmed Sarvam
 * example (not this session's own reconstruction) — treated as
 * higher-confidence ground truth than the earlier flat body this replaces,
 * though still not independently live-tested (no SARVAM_API_KEY available
 * in this environment). Structurally: `app_config` (which agent/version/
 * connection to use + per-call variables/overrides), `user_config` (who to
 * call), `webhook_config` (where Sarvam should report the result, plus a
 * `metadata` object Sarvam is expected to echo back verbatim on that
 * webhook — see sarvam-provider.server.ts's extractClientReference/
 * extractMetadataOrganizationId, which now read this object first).
 */
export interface CreateInstantOutboundInput {
  appId: string;
  appVersion: number;
  connectionId: string;
  /** The assigned Klyro number's own E.164 — the caller ID the contact sees. */
  fromE164: string;
  toE164: string;
  agentVariables?: Record<string, unknown> | undefined;
  /** Optional per-call overrides — both fields are optional passthroughs; omit either to use the agent's own configured default. */
  appOverrides?:
    { initialBotMessage?: string | undefined; initialStateName?: string | undefined } | undefined;
  /** Klyro's own public webhook URL for this call to land on — never a bare host, always the full route + ?provider=sarvam. */
  webhookUrl: string;
  /**
   * Correlation metadata Klyro expects Sarvam to echo back verbatim on the
   * resulting webhook. `organizationId` is REQUIRED here (used only as a
   * defense-in-depth cross-check on the way back in, never as the sole
   * resolver — see extractMetadataOrganizationId's doc). The others are
   * whichever of Klyro's own already-existing identifiers apply to this
   * call; omit whichever don't (e.g. a non-campaign instant-outbound call
   * has no campaignId/campaignContactId).
   */
  metadata: {
    organizationId: string;
    leadId?: string | undefined;
    campaignId?: string | undefined;
    campaignContactId?: string | undefined;
    /**
     * NOT part of the user-supplied example's four named fields — added
     * because metadata is a generic passthrough object (webhook payloads
     * echo back whatever was sent, not a fixed key whitelist) and the
     * single, non-campaign instant-outbound call path
     * (sarvam-outbound.functions.ts) has no lead/campaign id to correlate
     * with, only its own call_logs.id. Extends the given shape additively;
     * never replaces any of its four named fields.
     */
    callId?: string | undefined;
  };
}

export interface InstantOutboundResult {
  /**
   * May be absent: Sarvam's instant-outbound response is not confirmed to
   * return interaction_id synchronously. Callers MUST handle `undefined`
   * here — the webhook's own interaction_id (or the clientReference fallback
   * via resolveOutboundCallByClientReference) is the durable source of truth,
   * not this return value.
   */
  interactionId: string | undefined;
  /**
   * Sarvam's documented response for this endpoint is `{ attempt_id }`
   * (docs.sarvam.ai/voice-agents/api/instant-outbound/create.md), and the
   * same attempt_id is on every single-call webhook, connected or not — so
   * this is what callers persist as the call's provider_call_id.
   */
  attemptId: string | undefined;
  raw: Record<string, unknown>;
}

function toInstantOutboundBody(input: CreateInstantOutboundInput): Record<string, unknown> {
  const appConfig: Record<string, unknown> = {
    app_id: input.appId,
    app_version: input.appVersion,
    app_type: "agent",
    connection_config: {
      connection_id: input.connectionId,
      agent_phone_number: input.fromE164,
    },
  };
  if (input.agentVariables !== undefined) appConfig["agent_variables"] = input.agentVariables;
  if (input.appOverrides) {
    const overrides: Record<string, unknown> = {};
    if (input.appOverrides.initialBotMessage !== undefined)
      overrides["initial_bot_message"] = input.appOverrides.initialBotMessage;
    if (input.appOverrides.initialStateName !== undefined)
      overrides["initial_state_name"] = input.appOverrides.initialStateName;
    if (Object.keys(overrides).length > 0) appConfig["app_overrides"] = overrides;
  }

  const metadata: Record<string, string> = { organization_id: input.metadata.organizationId };
  if (input.metadata.leadId !== undefined) metadata["lead_id"] = input.metadata.leadId;
  if (input.metadata.campaignId !== undefined) metadata["campaign_id"] = input.metadata.campaignId;
  if (input.metadata.campaignContactId !== undefined)
    metadata["campaign_contact_id"] = input.metadata.campaignContactId;
  if (input.metadata.callId !== undefined) metadata["call_id"] = input.metadata.callId;

  return {
    app_config: appConfig,
    user_config: { user_phone_number: input.toE164 },
    webhook_config: { url: input.webhookUrl, metadata },
  };
}

export async function createInstantOutbound(
  config: SarvamApiClientConfig,
  input: CreateInstantOutboundInput,
): Promise<InstantOutboundResult> {
  const parsed = await sarvamRequest<unknown>(
    config,
    "POST",
    scopedPath(config, "outbounds", "outbounds"),
    toInstantOutboundBody(input),
  );
  const obj = asPlainObject(parsed) ?? {};
  const interactionId = obj["interaction_id"];
  const attemptId = obj["attempt_id"];
  return {
    interactionId: typeof interactionId === "string" && interactionId ? interactionId : undefined,
    attemptId: typeof attemptId === "string" && attemptId ? attemptId : undefined,
    raw: obj,
  };
}

/* ------------------------------------------------------------------ */
/* 5. Cohort upload (bulk campaign dispatch)                            */
/*    POST /api/scheduling/v1/orgs/{org}/workspaces/{ws}/campaigns/     */
/*         {campaign_id}/cohorts/upload                                 */
/*                                                                       */
/* VERIFICATION STATUS — MEDIUM CONFIDENCE, NOT INDEPENDENTLY CONFIRMED: */
/* this schema comes from WebSearch-synthesized snippets of a site that */
/* self-titles "Welcome to Sarvam Agents - Agent Docs" at                */
/* agent-docs.azurewebsites.net — a site distinct from docs.sarvam.ai,  */
/* never directly fetched in this environment (also EGRESS_BLOCKED), so */
/* its authenticity/ownership could not be confirmed the way            */
/* docs.sarvam.ai pages at least partially were. The schema below was   */
/* corroborated across multiple independent search queries with         */
/* consistent field names, which is more evidence than the deployment/  */
/* campaign-PATCH endpoints above ever had — but it is still NOT a      */
/* primary-source fetch and NOT a live-tested response. Do not treat    */
/* this as "verified" the way createInstantOutbound's endpoint path is  */
/* (that one is at least corroborated by the org/workspace scoping      */
/* convention shared with the independently-fetched conv-ai-sdk). This  */
/* function must not be enabled in production (see                     */
/* campaigns.functions.ts's KLYRO_DISPATCH_MODE gate) until it has been */
/* exercised against a real response.                                   */
/* ------------------------------------------------------------------ */

export interface CohortTransformation {
  /** CSV column name holding the destination phone number. */
  phoneNumberColumn: string;
  /** CSV column name holding a value Sarvam should echo back on every webhook for this row (Klyro sets this to its own campaign_contacts.id). */
  userIdentifierColumn: string;
  /** {agentVariableName: csvColumnName} — keys must match the target agent's own declared variables (per the source page); unknown keys are presumed rejected per-row, not per-request. */
  appVariableColumns: Record<string, string>;
}

export interface UploadCohortInput {
  campaignId: string;
  cohortName: string;
  /** Full CSV text, header row + data rows, matching the column names referenced in `transformation`. */
  csvText: string;
  transformation: CohortTransformation;
}

export interface UploadCohortResult {
  cohortId: string;
  totalRecords: number;
  validRecords: number;
  rejectedRecords: number;
  raw: Record<string, unknown>;
}

function buildTransformationJson(t: CohortTransformation): string {
  return JSON.stringify({
    phone_number: t.phoneNumberColumn,
    user_identifier: t.userIdentifierColumn,
    app_variables: t.appVariableColumns,
  });
}

/**
 * Called before anything that would hand Sarvam contacts to dial. It always throws: Sarvam-paced
 * campaigns are disabled (SARVAM_CAMPAIGN_DISABLED_MESSAGE) and there is nothing to configure.
 */
export function refuseCohortUpload(): void {
  throw new TelephonyAdapterError(SARVAM_CAMPAIGN_DISABLED_MESSAGE, 403);
}

/**
 * DISABLED: refuses before anything is built or sent. The request below is kept for re-enabling.
 *
 * Multipart upload — deliberately does NOT go through sarvamRequest (which
 * always sets Content-Type: application/json): the browser/runtime's
 * FormData + fetch sets the correct multipart boundary itself, and manually
 * setting Content-Type here would break it.
 */
export async function uploadCohort(
  config: SarvamApiClientConfig,
  input: UploadCohortInput,
): Promise<UploadCohortResult> {
  refuseCohortUpload();
  const form = new FormData();
  form.append("name", input.cohortName);
  form.append("cohort_file", new Blob([input.csvText], { type: "text/csv" }), "contacts.csv");
  form.append(
    "cohort_transformation_file",
    new Blob([buildTransformationJson(input.transformation)], { type: "application/json" }),
    "transformation.json",
  );

  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetchImpl(
      `${SARVAM_APPS_BASE_URL}${scopedPath(config, "scheduling", `campaigns/${encodeURIComponent(input.campaignId)}/cohorts/upload`)}`,
      {
        method: "POST",
        headers: { "X-API-Key": config.apiKey },
        body: form,
        signal: controller.signal,
      },
    );
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new TelephonyAdapterError("Sarvam did not respond in time. Please retry.", 503);
    }
    throw new TelephonyAdapterError("Could not reach Sarvam. Please retry.", 503);
  } finally {
    clearTimeout(timer);
  }

  const rawText = await res.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) throw mapErrorResponse(res.status, parsed, rawText);

  const obj = asPlainObject(parsed) ?? {};
  const result = asPlainObject(obj["result"]) ?? obj;
  const cohortId = obj["cohort_id"];
  if (typeof cohortId !== "string" || !cohortId) {
    throw new TelephonyAdapterError(
      "Sarvam accepted the cohort upload but the response did not include a cohort_id.",
      502,
    );
  }
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return {
    cohortId,
    totalRecords: num(result["total_records"]),
    validRecords: num(result["valid_records"]),
    rejectedRecords: num(result["rejected_records"]),
    raw: obj,
  };
}

/* ------------------------------------------------------------------ */
/* 6. Read-only agent checks (documented at docs.sarvam.ai/api-reference) */
/*    GET /api/app-authoring/v1/orgs/{org}/workspaces/{ws}/deployments  */
/*    GET /api/analytics/v1/{org}/{ws}/{app_id}/interactions            */
/* ------------------------------------------------------------------ */

export interface SarvamDeploymentSummary {
  deploymentId: string;
  name: string | null;
  appId: string;
  appVersion: number | null;
  phoneNumbers: string[];
  channelDirection: string | null;
  status: string | null;
}

/** Deployments matching `search` (Sarvam's own search), up to 100. */
export async function listDeployments(
  config: SarvamApiClientConfig,
  search: string,
): Promise<SarvamDeploymentSummary[]> {
  const query = new URLSearchParams({ search, limit: "100" });
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    `${scopedPath(config, "app-authoring", "deployments")}?${query.toString()}`,
  );
  const items = asPlainObject(parsed)?.["items"];
  return (Array.isArray(items) ? items : []).map((raw) => {
    const d = asPlainObject(raw) ?? {};
    const numbers = d["phone_numbers"];
    return {
      deploymentId: String(d["deployment_id"] ?? ""),
      name: typeof d["name"] === "string" ? d["name"] : null,
      appId: String(d["app_id"] ?? ""),
      appVersion: typeof d["app_version"] === "number" ? d["app_version"] : null,
      phoneNumbers: Array.isArray(numbers) ? numbers.map(String) : [],
      channelDirection: typeof d["channel_direction"] === "string" ? d["channel_direction"] : null,
      status: typeof d["status"] === "string" ? d["status"] : null,
    };
  });
}

/**
 * How many interactions Sarvam's analytics has for this agent ID in the
 * window — proof that Sarvam recognizes the ID. Only the total is read;
 * items (which carry callers' unmasked numbers) are never returned.
 */
export async function countAgentInteractions(
  config: SarvamApiClientConfig,
  appId: string,
  since: Date,
  until: Date,
): Promise<number> {
  const query = new URLSearchParams({
    start_datetime: since.toISOString(),
    end_datetime: until.toISOString(),
    limit: "1",
  });
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    `/api/analytics/v1/${encodeURIComponent(config.orgId)}/${encodeURIComponent(config.workspaceId)}/${encodeURIComponent(appId)}/interactions?${query.toString()}`,
  );
  const total = asPlainObject(parsed)?.["total"];
  return typeof total === "number" ? total : 0;
}

/**
 * What Sarvam's call record says about how a call ended, for the human handoff's transfer result
 * (handoff-transfer-reconcile.server.ts). Only these fields are kept: never the caller's number,
 * the transcript or the agent variables.
 */
export interface SarvamInteractionEnd {
  interactionId: string;
  /** end_reason as Sarvam gives it, e.g. AGENT_ENDS, or CALL_TRANSFER for a transferred call. */
  endReason: string | null;
  /**
   * Every top-level field whose name mentions a transfer, as "name=value" (Sarvam documents that
   * the transferred leg's status is captured but not its field name), or null when there is none.
   */
  transferFields: string | null;
  /** The value of the first of those fields that names a status, for the outcome mapping. */
  transferStatus: string | null;
}

/** Pure: the handoff-relevant part of one interactions-report row. */
export function interactionEndOf(raw: unknown): SarvamInteractionEnd | null {
  const row = asPlainObject(raw);
  if (!row || typeof row["interaction_id"] !== "string") return null;
  const fields = Object.entries(row).filter(
    ([k, v]) => /transfer/i.test(k) && v !== null && v !== "" && typeof v !== "object",
  );
  const status = fields.find(([k]) => /status|result|outcome/i.test(k)) ?? fields[0];
  return {
    interactionId: row["interaction_id"],
    endReason:
      typeof row["end_reason"] === "string" && row["end_reason"] ? row["end_reason"] : null,
    transferFields: fields.length
      ? fields
          .map(([k, v]) => `${k}=${String(v)}`)
          .join("; ")
          .slice(0, 200)
      : null,
    transferStatus: status ? String(status[1]).slice(0, 100) : null,
  };
}

/** A page of an agent's interactions in a time window (up to 100), as end records only. */
export async function listInteractionEnds(
  config: SarvamApiClientConfig,
  appId: string,
  since: Date,
  until: Date,
  offset = 0,
): Promise<{ interactions: SarvamInteractionEnd[]; hasMore: boolean }> {
  const query = new URLSearchParams({
    start_datetime: since.toISOString(),
    end_datetime: until.toISOString(),
    limit: "100",
    offset: String(offset),
  });
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    `/api/analytics/v1/${encodeURIComponent(config.orgId)}/${encodeURIComponent(config.workspaceId)}/${encodeURIComponent(appId)}/interactions?${query.toString()}`,
  );
  const obj = asPlainObject(parsed) ?? {};
  const items = Array.isArray(obj["items"]) ? obj["items"] : [];
  const pagination = asPlainObject(obj["pagination"]);
  const total = typeof obj["total"] === "number" ? obj["total"] : null;
  return {
    interactions: items.map(interactionEndOf).filter((x): x is SarvamInteractionEnd => x !== null),
    hasMore:
      pagination?.["more"] === true ||
      (typeof obj["next_page_uri"] === "string" && obj["next_page_uri"] !== "") ||
      (total !== null && offset + items.length < total && items.length > 0),
  };
}

/**
 * One instant-outbound / campaign attempt as Sarvam's analytics reports it
 * (GET /api/analytics/v1/{org}/{ws}/{app_id}/attempts). Only outcome fields
 * are kept; user_contact (unmasked personal data) is never read out.
 */
export interface SarvamAttemptSummary {
  attemptId: string;
  /** `<YYYYMMDD>/<id>`; null when the attempt never connected. */
  interactionId: string | null;
  connectivityStatus: string | null;
  durationSeconds: number;
  nextActionStatus: string | null;
  failureReason: string | null;
  appVersion: number | null;
  attemptedAt: string | null;
}

/** A page of an agent's attempts in a time window, oldest first (up to 1,000). */
export async function listAttempts(
  config: SarvamApiClientConfig,
  appId: string,
  since: Date,
  until: Date,
  offset = 0,
): Promise<{ attempts: SarvamAttemptSummary[]; hasMore: boolean }> {
  const query = new URLSearchParams({
    start_datetime: since.toISOString(),
    end_datetime: until.toISOString(),
    sort_by: "attempted_at",
    sort_order: "asc",
    limit: "1000",
    offset: String(offset),
  });
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    `/api/analytics/v1/${encodeURIComponent(config.orgId)}/${encodeURIComponent(config.workspaceId)}/${encodeURIComponent(appId)}/attempts?${query.toString()}`,
  );
  const obj = asPlainObject(parsed) ?? {};
  const items = Array.isArray(obj["items"]) ? obj["items"] : [];
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    attempts: items.map((raw) => {
      const a = asPlainObject(raw) ?? {};
      return {
        attemptId: String(a["attempt_id"] ?? ""),
        interactionId: str(a["interaction_id"]),
        connectivityStatus: str(a["connectivity_status"]),
        durationSeconds:
          typeof a["duration_in_seconds"] === "number" ? a["duration_in_seconds"] : 0,
        nextActionStatus: str(a["next_action_status"]),
        failureReason: str(a["failure_reason"]),
        appVersion: typeof a["app_version"] === "number" ? a["app_version"] : null,
        attemptedAt: str(a["attempted_at"]),
      };
    }),
    hasMore: typeof obj["next_page_uri"] === "string" && obj["next_page_uri"] !== "",
  };
}

/**
 * A call's recording as audio bytes (GET /api/analytics/v1/{org}/{ws}/
 * {app_id}/recordings/{interaction_id}, documented to return a WAV stream,
 * not JSON). null when Sarvam has no recording (404). Larger than maxBytes
 * is refused rather than buffered.
 */
export async function getRecording(
  config: SarvamApiClientConfig,
  appId: string,
  interactionId: string,
  maxBytes: number,
): Promise<{ contentType: string; bytes: ArrayBuffer } | null> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const path = `/api/analytics/v1/${encodeURIComponent(config.orgId)}/${encodeURIComponent(config.workspaceId)}/${encodeURIComponent(appId)}/recordings/${interactionId.split("/").map(encodeURIComponent).join("/")}`;
  try {
    const res = await fetchImpl(`${SARVAM_APPS_BASE_URL}${path}`, {
      method: "GET",
      headers: { "X-API-Key": config.apiKey },
      signal: controller.signal,
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      throw mapErrorResponse(res.status, parsed, text);
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes)
      throw new TelephonyAdapterError("The recording is too large to load here.", 413);
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > maxBytes)
      throw new TelephonyAdapterError("The recording is too large to load here.", 413);
    return { contentType: res.headers.get("content-type") ?? "audio/wav", bytes };
  } catch (err) {
    if (err instanceof TelephonyAdapterError) throw err;
    if (err instanceof Error && err.name === "AbortError")
      throw new TelephonyAdapterError("Sarvam did not respond in time. Please retry.", 503, true);
    throw new TelephonyAdapterError("Could not reach Sarvam. Please retry.", 503, true);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* 7. Deployment state                                                  */
/*    GET .../deployments/{deployment_id}                               */
/*    PUT .../deployments/{deployment_id}/status  {"action": ...}       */
/* ------------------------------------------------------------------ */

export interface SarvamDeploymentDetail extends SarvamDeploymentSummary {
  connectionIds: string[];
  webhookUrlConfigured: boolean;
  /**
   * Which accepted token the webhook URL carries, when the caller supplied a
   * classifier ("current" | "previous" | "unknown" | "none"). The URL and
   * its verify_token are never part of this object.
   */
  webhookTokenStatus?: string;
}

export interface GetDeploymentOptions {
  /**
   * Called with the webhook URL's verify_token (or null) and returns a label.
   * The token is passed to this function only and never stored, returned or
   * logged, so the deployment read cannot leak it.
   */
  classifyWebhookToken?: (token: string | null) => string;
}

function webhookVerifyToken(webhookUrl: unknown): string | null {
  if (typeof webhookUrl !== "string" || !webhookUrl) return null;
  try {
    return new URL(webhookUrl).searchParams.get("verify_token");
  } catch {
    return null;
  }
}

/**
 * Numbers from either documented shape of a connection config: the schema's
 * `agent_phone_number` (one string) or the examples' `phone_numbers` (array).
 */
function connectionNumbers(cfg: Record<string, unknown>): string[] {
  const one = cfg["agent_phone_number"];
  const many = cfg["phone_numbers"];
  return [
    ...(typeof one === "string" && one ? [one] : []),
    ...(Array.isArray(many) ? many.map(String) : []),
  ];
}

function parseDeploymentDetail(
  parsed: unknown,
  opts?: GetDeploymentOptions,
): SarvamDeploymentDetail {
  const d = asPlainObject(parsed) ?? {};
  const configs = (Array.isArray(d["connection_configs"]) ? d["connection_configs"] : []).map(
    (c) => asPlainObject(c) ?? {},
  );
  const topLevel = Array.isArray(d["phone_numbers"]) ? d["phone_numbers"].map(String) : [];
  const deploymentId = d["deployment_id"];
  if (typeof deploymentId !== "string" || !deploymentId)
    throw new TelephonyAdapterError("Sarvam's deployment response had no deployment_id.", 502);
  return {
    deploymentId,
    name: typeof d["name"] === "string" ? d["name"] : null,
    appId: String(d["app_id"] ?? ""),
    appVersion: typeof d["app_version"] === "number" ? d["app_version"] : null,
    phoneNumbers: [...new Set([...topLevel, ...configs.flatMap(connectionNumbers)])],
    channelDirection: typeof d["channel_direction"] === "string" ? d["channel_direction"] : null,
    status: typeof d["status"] === "string" ? d["status"] : null,
    connectionIds: configs.map((c) => String(c["connection_id"] ?? "")).filter(Boolean),
    webhookUrlConfigured: typeof asPlainObject(d["webhook_config"])?.["url"] === "string",
    ...(opts?.classifyWebhookToken
      ? {
          webhookTokenStatus: opts.classifyWebhookToken(
            webhookVerifyToken(asPlainObject(d["webhook_config"])?.["url"]),
          ),
        }
      : {}),
  };
}

export async function getDeployment(
  config: SarvamApiClientConfig,
  deploymentId: string,
  opts?: GetDeploymentOptions,
): Promise<SarvamDeploymentDetail> {
  const parsed = await sarvamRequest<unknown>(
    config,
    "GET",
    scopedPath(config, "app-authoring", `deployments/${encodeURIComponent(deploymentId)}`),
  );
  return parseDeploymentDetail(parsed, opts);
}

/** Pause (stop accepting inbound calls) or resume a deployment. */
export async function setDeploymentStatus(
  config: SarvamApiClientConfig,
  deploymentId: string,
  action: "pause" | "resume",
): Promise<SarvamDeploymentDetail> {
  const parsed = await sarvamRequest<unknown>(
    config,
    "PUT",
    scopedPath(config, "app-authoring", `deployments/${encodeURIComponent(deploymentId)}/status`),
    { action },
  );
  return parseDeploymentDetail(parsed);
}
