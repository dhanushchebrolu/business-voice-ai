/**
 * Runs the two fallback Workers locally, with a stand-in for the application and for the network,
 * and prints what they let through as a JSON list (empty: nothing). Its expectations are written
 * here on their own, not read from the code under test. Nothing leaves the machine.
 *
 *   node scripts/ops/release-fallback-probe.mjs <repository folder>
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2] ?? ".");
const problems = [];
const check = (ok, what) => ok || problems.push(what);
const rejects = (work) =>
  Promise.resolve()
    .then(work)
    .then(
      () => false,
      () => true,
    );

const sent = [];
globalThis.fetch = async (input) => {
  sent.push(String(input?.url ?? input));
  return new Response("network");
};

const HOST = "https://worker.example";
const ask = (path, method = "POST", headers) => new Request(`${HOST}${path}`, { method, headers });
const APPROVED = [
  "/api/public/sarvam/agent/context",
  ...[
    "get_business_info",
    "check_availability",
    "book_appointment",
    "request_callback",
    "record_call_outcome",
  ].map((tool) => `/api/public/sarvam/agent/tools/${tool}`),
  "/api/public/webhooks/telephony?provider=sarvam",
  "/api/public/webhooks/razorpay",
];
/** Every API route of the application, as the paths a request would use. */
function apiPaths(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) apiPaths(path, found);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name))
      found.push(
        path
          .slice(join(root, "src/routes").length)
          .replaceAll("\\", "/")
          .replace(/(\/index)?\.tsx?$/, "")
          .replace(/\./g, "/")
          .replace(/\$\w*/g, "x"),
      );
  }
  return found;
}
const FORBIDDEN = [
  "/",
  "/app",
  "/admin",
  "/api",
  "/_serverFn/anything",
  "/api/public/cron/dispatch-campaigns",
  "/api/public/cron/run-jobs",
  "/api/public/webhooks/telephony",
  "/api/public/webhooks/telephony?provider=vobiz",
  "/api/public/webhooks/telephony?provider=sarvam&provider=vobiz",
  "/api/public/webhooks/telephony/?provider=sarvam",
  "/api/public/sarvam/agent/tools",
  "/api/public/sarvam/agent/tools/place_call",
  "/api/public/sarvam/agent/tools/get_business_info/",
  "/api/public/sarvam/agent/tools/get_business_info/../place_call",
  "/api/public/sarvam/agent/tools/%67et_business_info",
  "/API/PUBLIC/SARVAM/AGENT/CONTEXT",
  "/api/voice-agent/outbound",
  "/api/voice-agent/outbound/claim",
];

const temp = mkdtempSync(join(tmpdir(), "fallback-probe-"));
try {
  const stub = await import(pathToFileURL(join(root, "fallback/stub/worker.mjs")));
  check(Object.keys(stub.default).sort().join() === "fetch,scheduled", "S0 handles more events");
  const routes = apiPaths(join(root, "src/routes")).filter((p) => p.startsWith("/api/"));
  const paths = [...new Set([...APPROVED, ...FORBIDDEN, ...routes])];
  for (const path of paths)
    for (const method of ["GET", "POST"]) {
      const r = await stub.default.fetch(ask(path, method), {}, {});
      check(
        r.status === 503 && r.headers.get("x-clickai-mode") === "stub",
        `S0 does not refuse ${method} ${path}`,
      );
    }
  await stub.default.scheduled({}, {}, {});
  for (const name of ["CallSessionDurableObject", "VobizCallSessionDurableObject"]) {
    const object = new stub[name]({}, {});
    check((await object.fetch(ask("/"))).status === 503, `S0 ${name} does not refuse`);
    await object.alarm();
  }
  check(sent.length === 0, "S0 makes network requests");

  for (const file of ["safe-mode-entry.mjs", "safe-mode-guard.mjs", "safe-mode-policy.mjs"])
    copyFileSync(join(root, "fallback/safe-mode", file), join(temp, file));
  // The stand-in for the release build: records what reaches it.
  writeFileSync(
    join(temp, "index.mjs"),
    `export const seen = [];
     export default {
       fetch(request) { const u = new URL(request.url); seen.push(u.pathname + u.search); return new Response("app"); },
       scheduled() { seen.push("scheduled"); },
       queue() { seen.push("queue"); },
       tail() { seen.push("tail"); },
       email() { seen.push("email"); },
     };`,
  );
  const safe = await import(pathToFileURL(join(temp, "safe-mode-entry.mjs")));
  const { seen } = await import(pathToFileURL(join(temp, "index.mjs")));
  check(
    Object.keys(safe).sort().join() ===
      "CallSessionDurableObject,VobizCallSessionDurableObject,default",
    "S1 exports something else",
  );
  check(Object.keys(safe.default).sort().join() === "fetch,scheduled", "S1 handles more events");
  const env = { SUPABASE_URL: "https://database.example" };
  const forbidden = [
    ...FORBIDDEN.map((p) => ask(p)),
    ...routes.filter((p) => !APPROVED.some((a) => a.split("?")[0] === p)).map((p) => ask(p)),
    ...APPROVED.flatMap((p) => ["GET", "PUT", "DELETE"].map((m) => ask(p, m))),
    ...APPROVED.map((p) => ask(p, "POST", { upgrade: "websocket" })),
  ];
  for (const request of forbidden) {
    const before = seen.length;
    const r = await safe.default.fetch(request, env, {});
    check(
      r.status === 503 && seen.length === before,
      `S1 lets through ${request.method} ${request.url.slice(HOST.length)}`,
    );
  }
  // Nothing is reachable before the database address is known.
  check(await rejects(() => fetch("https://database.example/x")), "S1 egress is open at start");
  for (const path of APPROVED) {
    const r = await safe.default.fetch(ask(path), env, {});
    check((await r.text()) === "app", `S1 refuses the approved ${path}`);
  }
  const reached = seen.length;
  await safe.default.scheduled({}, env, {});
  check(seen.length === reached, "S1 runs scheduled jobs");
  for (const url of [
    "https://api.sarvam.ai/v1",
    "https://apps.sarvam.ai/api",
    "https://api.vobiz.ai/api",
    "https://livekit.example/twirp",
    "https://api.razorpay.com/v1",
    "https://graph.facebook.com/v20.0",
    "https://attacker.example/x",
    "https://database.example.attacker.example/x",
    "http://database.example/x",
    "https://googleapis.com.attacker.example/x",
  ]) {
    check(await rejects(() => fetch(url)), `S1 lets a request out to ${url}`);
    check(await rejects(() => fetch(new Request(url))), `S1 lets a request out to ${url}`);
  }
  check(sent.length === 0, "S1 sent a refused request");
  await fetch("https://database.example/rest/v1");
  await fetch("https://www.googleapis.com/calendar/v3");
  check(sent.length === 2, "S1 blocks the database or the calendar");
  check(await rejects(() => new WebSocket("wss://api.sarvam.ai")), "S1 allows a WebSocket");
  for (const name of ["CallSessionDurableObject", "VobizCallSessionDurableObject"]) {
    const object = new safe[name]({}, {});
    check((await object.fetch(ask("/"))).status === 503, `S1 ${name} does not refuse`);
    await object.alarm();
  }
  check(seen.length === reached && sent.length === 2, "a Durable Object does work");
} catch (err) {
  problems.push(`the fallbacks could not be run: ${err.message}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
process.stdout.write(`\nFALLBACK_PROBE ${JSON.stringify([...new Set(problems)])}\n`);
