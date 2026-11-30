// The startup smoke test must pass a healthy Worker and refuse every way a build can fail to
// start. Each case is a small real Worker run in the real local runtime; nothing leaves the
// machine. Part of the release's safety tests: there, none may be skipped.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findWorkerd, runWorkerd, startupProblems, WORKERD } from "./worker-startup-smoke.mjs";

const binary = findWorkerd(".");
const skip = binary ? false : `workerd ${WORKERD} is not on this machine`;

const base = mkdtempSync(join(tmpdir(), "startup-smoke-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

const WRANGLER = {
  name: "klyro",
  main: "index.mjs",
  compatibility_date: "2026-09-16",
  compatibility_flags: ["nodejs_compat"],
  triggers: { crons: ["* * * * *"] },
  secrets: { required: ["SUPABASE_SERVICE_ROLE_KEY"] },
  assets: { binding: "ASSETS", directory: "../public" },
  durable_objects: { bindings: [{ name: "CALL_SESSION", class_name: "CallSession" }] },
};
const OBJECT = `export class CallSession { fetch() { return new Response("object"); } }`;
/** A Worker shaped like the build: an entry, a chunk it imports, and one it imports lazily. */
const HEALTHY = {
  "index.mjs": `
    import { greeting } from "./_chunks/shared.mjs";
    export { CallSession } from "./_chunks/object.mjs";
    export default {
      async fetch() {
        const page = await import("./_ssr/page.mjs");
        return new Response(greeting + page.body);
      },
      // The smoke test must never run this: it would count as a request leaving the Worker.
      async scheduled() { await fetch("https://cron-ran.invalid/"); },
    };`,
  "_chunks/shared.mjs": `export const greeting = "hello ";`,
  "_chunks/object.mjs": OBJECT,
  "_ssr/page.mjs": `export const body = process.env.SUPABASE_SERVICE_ROLE_KEY ? "page" : (() => { throw new Error("no secret"); })();`,
};

let n = 0;
function worker(files = {}, config = {}) {
  const dir = join(base, `w${++n}`);
  const all = {
    "wrangler.json": JSON.stringify({ ...WRANGLER, ...config }),
    ...HEALTHY,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    if (text === null) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const smoke = (dir, options) => startupProblems(dir, options).join("\n");
const entry = (extra) => ({ "index.mjs": `${HEALTHY["index.mjs"]}\n${extra}` });

describe("a Worker that starts", { skip }, () => {
  test("passes, with its lazy chunks loaded and its cron job never run", () => {
    assert.equal(smoke(worker()), "");
  });

  test("a fallback that answers 503 passes only when 503 is expected", () => {
    const dir = worker({
      "index.mjs": `export { CallSession } from "./_chunks/object.mjs";
        export default { fetch: () => new Response("no", { status: 503 }), scheduled() {} };`,
    });
    assert.equal(smoke(dir, { expect: 503 }), "");
    assert.match(smoke(dir), /answered 503, expected 200/);
  });
});

describe("a Worker that does not start is refused", { skip }, () => {
  /** [what, files, why] */
  const BROKEN = [
    [
      "the earlier regression: a text constant among the entry's exports",
      entry(`export const LINE_ALERT_KEY = "line_unconfirmed";`),
      /Incorrect type for map entry 'LINE_ALERT_KEY'/,
    ],
    [
      "the same, re-exported from a chunk under a short name",
      entry(`export { greeting as w } from "./_chunks/shared.mjs";`),
      /Incorrect type for map entry 'w'/,
    ],
    ["a number exported by the entry", entry(`export const limit = 5;`), /Incorrect type/],
    [
      "a module the entry imports is missing",
      { "_chunks/shared.mjs": null },
      /No such module "_chunks\/shared\.mjs"/,
    ],
    [
      "a name the entry imports is not exported",
      { "_chunks/shared.mjs": `export const other = 1;` },
      /does not provide an export named 'greeting'/,
    ],
    ["a syntax error", { "_chunks/shared.mjs": `export const greeting = ;` }, /SyntaxError/],
    [
      "an error thrown while the entry loads",
      { "_chunks/shared.mjs": `export const greeting = "x"; throw new Error("boom at start");` },
      /boom at start/,
    ],
    [
      "a timer set while loading (not allowed by the runtime)",
      entry(`setTimeout(() => {}, 1);`),
      /Disallowed operation called within global scope/,
    ],
    [
      "a request made while loading",
      entry(`await fetch("https://provider.invalid/");`),
      /Disallowed operation called within global scope/,
    ],
    [
      "a lazy chunk that throws when loaded",
      { "_ssr/other.mjs": `throw new Error("broken lazy chunk");` },
      /_ssr\/other\.mjs.*broken lazy chunk/,
    ],
    [
      "a lazy chunk that imports a missing module",
      { "_ssr/other.mjs": `import "./gone.mjs";` },
      /_ssr\/other\.mjs.*No such module/,
    ],
    [
      "a lazy chunk that imports a missing name",
      { "_ssr/other.mjs": `import { gone } from "../_chunks/shared.mjs"; export const x = gone;` },
      /_ssr\/other\.mjs.*gone/,
    ],
    [
      "a lazy chunk that imports an undeclared package",
      { "_ssr/other.mjs": `import "not-bundled";` },
      /_ssr\/other\.mjs.*not-bundled/,
    ],
    [
      "a Durable Object class that is not exported",
      {
        "index.mjs": HEALTHY["index.mjs"].replace(
          `export { CallSession } from "./_chunks/object.mjs";`,
          "",
        ),
      },
      /CallSession/,
    ],
    [
      "no request handler",
      { "index.mjs": `export { CallSession } from "./_chunks/object.mjs";` },
      /no fetch handler/,
    ],
    [
      "no cron handler",
      {
        "index.mjs": HEALTHY["index.mjs"].replace("async scheduled()", "async elsewhere()"),
      },
      /no scheduled handler/,
    ],
    [
      "a request leaving the Worker while a page is rendered",
      {
        "index.mjs": HEALTHY["index.mjs"].replace(
          "return new Response(greeting + page.body);",
          `await fetch("https://provider.invalid/dial?token=secret"); return new Response("ok");`,
        ),
      },
      /tried to reach the network.*provider\.invalid\/dial/,
    ],
    ["an entry that is missing", { "index.mjs": null }, /index\.mjs is not in the build/],
    ["no configuration", { "wrangler.json": null }, /cannot be read/],
  ];
  for (const [what, files, why] of BROKEN)
    test(what, () => assert.match(smoke(worker(files)), why));

  test("a page that answers an error", () => {
    const dir = worker({ "_ssr/page.mjs": `export const body = undefined.x;` });
    assert.notEqual(smoke(dir), "");
    const answers500 = worker({
      "index.mjs": HEALTHY["index.mjs"].replace(
        "return new Response(greeting + page.body);",
        'return new Response("broken", { status: 500 });',
      ),
    });
    assert.match(smoke(answers500), /answered 500, expected 200/);
  });
});

describe("the smoke test does not pass when it cannot check", () => {
  test("without the runtime it refuses, and says how to get it", () => {
    assert.match(
      smoke(worker(), { binary: null }),
      new RegExp(`workerd ${WORKERD.replaceAll(".", "\\.")} is not available.*npx -y workerd@`),
    );
  });

  test("another version of the runtime is refused", () => {
    const run = () => ({ status: 0, stdout: "workerd 2000-01-01\n", stderr: "" });
    assert.match(smoke(worker(), { binary: "x", run }), /is not the pinned runtime/);
  });

  test("a runtime that reports success for everything is refused", () => {
    const run = (_binary, args) => ({
      status: 0,
      stdout:
        args[0] === "--version" ? "workerd 2026-11-23\n" : "SMOKE_PASS graph\nSMOKE_PASS http\n",
      stderr: "",
    });
    assert.match(smoke(worker(), { binary: "x", run }), /did not refuse a broken Worker/);
  });

  test("an exit without the two passes, or a crash, is a refusal", { skip }, () => {
    for (const result of [
      { status: 0, stdout: "", stderr: "" },
      { status: 0, stdout: "SMOKE_PASS graph\n", stderr: "" },
      { status: null, stdout: "", stderr: "", error: new Error("killed") },
    ]) {
      let runs = 0;
      const run = (b, args, cwd) => {
        if (args[0] === "--version") return { status: 0, stdout: "workerd 2026-11-23\n" };
        // The first run is the self-check: let the real runtime do it.
        return runs++ === 0 ? runWorkerd(b, args, cwd) : result;
      };
      assert.notEqual(smoke(worker(), { binary, run }), "", JSON.stringify(result.stdout));
    }
  });
});
