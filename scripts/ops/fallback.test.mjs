// S1 safe mode and S0 stub: what is refused, what little is let through, and that neither can run
// background work or reach a provider.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  APPROVED_PATHS,
  createEgressGuard,
  createSafeWorker,
  isApproved,
  RefusingDurableObject,
} from "../../fallback/safe-mode/safe-mode-policy.mjs";
import * as stub from "../../fallback/stub/worker.mjs";
import {
  BUILD_DIR,
  SAFE_CONFIG,
  SAFE_FILES,
  safeBuildProblems,
  safeConfig,
  SOURCE_DIR,
} from "./build-fallback.mjs";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8").replaceAll("\r\n", "\n");
const ORIGIN = "https://clickai.in";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const request = (path, method = "POST", headers = {}) =>
  new Request(`${ORIGIN}${path}`, { method, headers });

/** Every URL path the application's route files define (TanStack file naming). */
function applicationPaths() {
  return readdirSync(new URL("src/routes/", root), { recursive: true })
    .map((f) => String(f).replaceAll("\\", "/"))
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.|test-helper|__root|\.d\.ts$/.test(f))
    .map((f) =>
      f
        .replace(/\.tsx?$/, "")
        .split(/[./]/)
        .filter((part) => part !== "index" && part !== "route")
        .map((part) => (part.startsWith("$") ? "x" : part.replace(/_$/, "")))
        .join("/"),
    )
    .map((p) => `/${p}`);
}

/** The whole approved list, repeated here on purpose: widening safe mode must fail a test. */
const APPROVED = [
  "/api/public/sarvam/agent/context",
  "/api/public/sarvam/agent/tools/get_business_info",
  "/api/public/sarvam/agent/tools/check_availability",
  "/api/public/sarvam/agent/tools/book_appointment",
  "/api/public/sarvam/agent/tools/request_callback",
  "/api/public/sarvam/agent/tools/record_call_outcome",
  "/api/public/webhooks/telephony",
  "/api/public/webhooks/razorpay",
];

/** An application that records what reaches it, behind the S1 worker. */
function safe() {
  const reached = [];
  const app = {
    fetch: async (r) => {
      reached.push(new URL(r.url).pathname);
      return new Response("app");
    },
    scheduled: () => reached.push("scheduled"),
    queue: () => reached.push("queue"),
    email: () => reached.push("email"),
  };
  const guard = createEgressGuard(async () => new Response("net"));
  return { reached, guard, worker: createSafeWorker(app, guard) };
}
/** Any look at the environment (secrets, bindings) fails the test. */
const untouchable = new Proxy(
  {},
  {
    get: (_t, key) => {
      throw new Error(`env.${String(key)} was read`);
    },
  },
);

async function refused(worker, r) {
  const response = await worker.fetch(r, untouchable, {});
  assert.equal(response.status, 503, `${r.method} ${r.url}`);
  assert.equal(response.headers.get("x-clickai-mode"), "safe");
}

describe("S1 safe mode", () => {
  test("the approved list is exactly the reviewed one", () => {
    assert.deepEqual([...APPROVED_PATHS], APPROVED);
    assert.ok(Object.isFrozen(APPROVED_PATHS));
  });

  test("every page and API route of the application is refused, by every method", async () => {
    const paths = applicationPaths();
    assert.ok(paths.length > 80, `found only ${paths.length} routes`);
    for (const expected of [
      "/admin/numbers",
      "/admin/provisioning/x",
      "/app/campaigns/x/edit",
      "/api/public/cron/dispatch-campaigns",
      "/api/internal/voice-agent/outbound-claim",
      "/api/public/operator/mcp",
      "/api/public/sarvam/agent/tools/x",
    ])
      assert.ok(paths.includes(expected), `route enumeration misses ${expected}`);
    const { reached, worker } = safe();
    for (const path of paths)
      for (const method of METHODS) {
        if (method === "POST" && APPROVED.includes(path) && !path.endsWith("/telephony")) continue;
        await refused(worker, request(path, method));
      }
    assert.deepEqual(reached, []);
  });

  const forbidden = {
    "server functions (every admin and customer action)": [
      "/_serverFn/abc123",
      "/_serverFn/src_lib_telephony-admin_functions_ts--activateNumber_createServerFn_handler",
      "/_serverFn/",
    ],
    "provisioning and activation": [
      "/admin/provisioning",
      "/app/numbers",
      "/api/public/operator/mcp",
    ],
    "cron and campaigns": [
      "/api/public/cron/dispatch-campaigns",
      "/api/public/cron/expire-payments",
      "/api/public/cron/reconcile-sip-calls",
      "/api/public/cron/sweep-sip-rooms",
      "/api/public/cron/sync-google-calendars",
      "/api/public/cron/whatsapp-dispatch",
      "/api/public/cron/whatsapp-replies",
      "/app/campaigns/new",
    ],
    "outbound calling and the voice agent": [
      "/api/internal/voice-agent/outbound-claim",
      "/api/internal/voice-agent/session",
      "/api/internal/voice-agent/session-end",
      "/api/internal/voice-agent/tool",
      "/api/public/webhooks/livekit",
    ],
    Vobiz: [
      "/api/public/webhooks/vobiz-answer",
      "/api/public/webhooks/telephony?provider=vobiz",
      "/api/public/media-stream/vobiz",
      "/api/public/media-stream/exotel",
      "/api/public/webhooks/exotel/media-token",
    ],
    "WhatsApp and Instagram": [
      "/api/public/webhooks/whatsapp",
      "/api/public/webhooks/instagram",
      "/api/public/integrations/instagram/callback",
      // Customer payment events send WhatsApp messages and voice follow-ups.
      "/api/public/webhooks/razorpay-payments",
    ],
    "other public routes": [
      "/",
      "/auth",
      "/api/public/sarvam/client-context",
      "/api/public/integrations/google-calendar/callback",
      "/api/public/integrations/razorpay/callback",
      "/api/public/webhooks/google-calendar",
      "/api/public/stats/conversation-time",
    ],
    "tools that are not approved": [
      "/api/public/sarvam/agent/tools/cancel_appointment",
      "/api/public/sarvam/agent/tools/reschedule_appointment",
      "/api/public/sarvam/agent/tools/list_appointments",
      "/api/public/sarvam/agent/tools/request_payment",
      "/api/public/sarvam/agent/tools/create_payment_required_booking",
      "/api/public/sarvam/agent/tools/",
    ],
  };
  for (const [what, paths] of Object.entries(forbidden))
    test(`refused: ${what}`, async () => {
      const { reached, worker } = safe();
      for (const path of paths)
        for (const method of METHODS) await refused(worker, request(path, method));
      assert.deepEqual(reached, []);
    });

  test("only POST to the exact approved path gets through", async () => {
    const { reached, worker } = safe();
    const env = { SUPABASE_URL: "https://db.example.test" };
    for (const path of APPROVED) {
      const url = path.endsWith("/telephony") ? `${path}?provider=sarvam&verify_token=t` : path;
      assert.equal(await (await worker.fetch(request(url), env, {})).text(), "app", url);
      for (const method of METHODS.filter((m) => m !== "POST"))
        await refused(worker, request(url, method));
    }
    assert.deepEqual(reached, APPROVED);
  });

  test("look-alike requests are refused", async () => {
    const { reached, worker } = safe();
    const context = "/api/public/sarvam/agent/context";
    const telephony = "/api/public/webhooks/telephony";
    for (const path of [
      `${context}/`,
      `${context}/extra`,
      context.toUpperCase(),
      `/${context}`,
      "/api/public/sarvam/agent/%63ontext",
      "/api/public/sarvam/agent%2Fcontext",
      `${context}/../../../../_serverFn/abc`,
      "/api/public/sarvam/agent/tools/book_appointment%00",
      telephony,
      `${telephony}?provider=`,
      `${telephony}?provider=exotel`,
      `${telephony}?provider=SARVAM`,
      `${telephony}?provider=sarvam&provider=vobiz`,
      `${telephony}?provider=vobiz&provider=sarvam`,
      "/_serverFn/abc?provider=sarvam",
    ])
      await refused(worker, request(path));
    await refused(worker, request(context, "POST", { upgrade: "websocket" }));
    assert.deepEqual(reached, []);
    assert.equal(isApproved(request(context, "POST", { "x-http-method-override": "GET" })), true);
  });

  test("scheduled jobs never run, and no other event handler exists", async () => {
    const { reached, worker } = safe();
    await worker.scheduled({ cron: "* * * * *" }, untouchable, {});
    assert.deepEqual(reached, []);
    assert.deepEqual(Object.keys(worker).sort(), ["fetch", "scheduled"]);
  });

  test("Durable Objects refuse", async () => {
    const object = new RefusingDurableObject();
    assert.equal((await object.fetch(request("/internal/start-runtime"))).status, 503);
    assert.equal(object.alarm(), undefined);
  });

  test("outbound: only the database and Google Calendar, never a provider", async () => {
    const sent = [];
    const guard = createEgressGuard(async (input, init) => {
      sent.push([String(input), init.redirect]);
      return new Response("ok");
    });
    const call = (url) => guard.fetch(url, { redirect: "follow" });
    const providers = [
      "https://apps.sarvam.ai/api/app-runtime",
      "https://api.sarvam.ai/text-to-speech",
      "https://api.vobiz.ai/api/v1/Account/x/Call/",
      "https://graph.facebook.com/v21.0/x/messages",
      "https://project.livekit.cloud/twirp/x",
      "https://api.razorpay.com/v1/payment_links",
      "https://klyro.aiblaze-io.workers.dev/api/public/cron/dispatch-campaigns",
      "https://db.example.test.evil.test/",
      "http://db.example.test/rest/v1/x",
      "wss://api.sarvam.ai/ws",
    ];
    // Before the database is known, nothing at all.
    for (const url of ["https://db.example.test/", "https://www.googleapis.com/", ...providers])
      await assert.rejects(call(url), /safe mode/);
    guard.setDatabase("not a url");
    await assert.rejects(call("https://www.googleapis.com/"), /safe mode/);
    guard.setDatabase("https://db.example.test");
    for (const url of providers) await assert.rejects(call(url), /safe mode/, url);
    assert.deepEqual(sent, []);
    await call("https://db.example.test/rest/v1/call_logs");
    await call("https://oauth2.googleapis.com/token");
    await call(new URL("https://www.googleapis.com/calendar/v3/freeBusy"));
    assert.equal(sent.length, 3);
    assert.ok(sent.every(([, redirect]) => redirect === "manual"));
  });

  test("the guard is installed before the application is loaded", () => {
    const imports = read(`${SOURCE_DIR}/safe-mode-entry.mjs`)
      .split("\n")
      .filter((l) => l.startsWith("import "));
    assert.match(imports[0], /"\.\/safe-mode-guard\.mjs"/);
    assert.match(imports[1], /"\.\/index\.mjs"/);
    const guard = read(`${SOURCE_DIR}/safe-mode-guard.mjs`);
    assert.match(guard, /globalThis\.fetch = /);
    assert.match(guard, /globalThis\.WebSocket = /);
  });

  test("the build step drops static files and is checked against the sources", () => {
    const generated = {
      name: "klyro",
      main: "index.mjs",
      assets: { binding: "ASSETS" },
      keep_vars: true,
      triggers: { crons: ["* * * * *"] },
    };
    const config = safeConfig(generated);
    assert.equal(config.main, "safe-mode-entry.mjs");
    assert.equal(config.assets, undefined);
    assert.equal(config.keep_vars, true);
    assert.equal(generated.assets.binding, "ASSETS");
    const files = {
      [`${BUILD_DIR}/wrangler.json`]: JSON.stringify(generated),
      [`${BUILD_DIR}/index.mjs`]: "x",
      [`${BUILD_DIR}/${SAFE_CONFIG}`]: JSON.stringify(config),
    };
    for (const f of SAFE_FILES)
      files[`${BUILD_DIR}/${f}`] = files[`${SOURCE_DIR}/${f}`] = read(`${SOURCE_DIR}/${f}`);
    const problems = (over = {}) => safeBuildProblems((p) => ({ ...files, ...over })[p] ?? null);
    assert.deepEqual(problems(), []);
    assert.match(problems({ [`${BUILD_DIR}/index.mjs`]: null }).join(), /no release build/);
    assert.match(
      problems({ [`${BUILD_DIR}/safe-mode-policy.mjs`]: "export {}" }).join(),
      /differs/,
    );
    assert.match(
      problems({ [`${BUILD_DIR}/${SAFE_CONFIG}`]: JSON.stringify(generated) }).join(),
      /stale/,
    );
  });
});

describe("S0 stub", () => {
  const source = read("fallback/stub/worker.mjs");
  const config = JSON.parse(read("fallback/stub/wrangler.json"));

  test("it has only a refusing fetch, an empty scheduled handler and the two Durable Objects", () => {
    assert.deepEqual(Object.keys(stub).sort(), [
      "CallSessionDurableObject",
      "VobizCallSessionDurableObject",
      "default",
    ]);
    assert.deepEqual(Object.keys(stub.default).sort(), ["fetch", "scheduled"]);
  });

  test("every route and server function answers 503 without reading anything", async () => {
    const real = globalThis.fetch;
    const sent = [];
    globalThis.fetch = async (u) => sent.push(u);
    try {
      for (const path of [...applicationPaths(), ...APPROVED, "/_serverFn/abc", "/assets/x.js"])
        for (const method of METHODS) {
          const response = await stub.default.fetch(
            request(path, method),
            untouchable,
            untouchable,
          );
          assert.equal(response.status, 503, `${method} ${path}`);
          assert.equal(response.headers.get("x-clickai-mode"), "stub");
        }
      assert.equal(
        await stub.default.scheduled({ cron: "* * * * *" }, untouchable, untouchable),
        undefined,
      );
      for (const Class of [stub.CallSessionDurableObject, stub.VobizCallSessionDurableObject]) {
        const object = new Class(untouchable, untouchable);
        assert.equal((await object.fetch(request("/x"))).status, 503);
        assert.equal(object.alarm(), undefined);
      }
      assert.deepEqual(sent, []);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("it contains no import, network call, storage or binding access", () => {
    // Comments and the one class name that carries a provider's name are not code paths.
    const code = source
      .replace(/^\s*\/\/.*$/gm, "")
      .replaceAll("VobizCallSessionDurableObject", "");
    for (const banned of [
      /\bimport\b/,
      /\brequire\s*\(/,
      /\bawait\b/,
      /\benv\b/,
      /\bwaitUntil\b/,
      /\.storage\b/,
      /\bsetTimeout|setInterval\b/,
      /\bWebSocket\b/,
      /(?<![.\w])fetch\s*\((?!\))/,
      /supabase|sarvam|vobiz/i,
    ])
      assert.doesNotMatch(code, banned);
  });

  test("its configuration matches the release's Durable Objects and adds nothing", () => {
    const release = JSON.parse(read("wrangler.json"));
    assert.deepEqual(Object.keys(config).sort(), [
      "compatibility_date",
      "durable_objects",
      "keep_vars",
      "main",
      "migrations",
      "name",
    ]);
    for (const key of ["name", "compatibility_date", "durable_objects", "migrations"])
      assert.deepEqual(config[key], release[key], key);
    assert.equal(config.keep_vars, true, "an upload must not delete the Worker's variables");
    assert.equal(config.main, "worker.mjs");
  });
});
