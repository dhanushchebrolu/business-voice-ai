// The preflight's modes: git answers are supplied; the files are this checkout's, held in
// memory. What each file check refuses is in release-checks.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { release, swap } from "./release-fixture.mjs";
import {
  BRANCH,
  commitRepo,
  executedProblems,
  fallbackProblems,
  SAFETY_TESTS,
  releaseBuildProblems,
  releaseProblems,
  REQUIRED_ANCESTORS,
  rollbackProblems,
  startableBuildProblems,
  uploadProblems,
} from "./release-preflight.mjs";
import { findWorkerd, WORKERD } from "./worker-startup-smoke.mjs";

const SHA = "a".repeat(40);
const MAIN = "b".repeat(40);
const LIVE = "b60b77f72d2c3c71cf0f1f01f2faf0faeed2618e";
const none = () => null;
const clean = () => [];

function io({
  head = SHA,
  status = "",
  remote = SHA,
  missing = [],
  index = "H wrangler.json",
  ignored = "",
  edits = {},
  repin = false,
  repo = () => release(edits, { repin }),
  ran = [],
} = {}) {
  const answer = (stdout, code = 0) => ({ status: code, stdout });
  return {
    ran,
    repo,
    run: (mode) => (ran.push(mode), []),
    git: (command, ...args) => {
      if (command === "rev-parse") return answer(head);
      if (command === "status") return answer(status);
      if (command === "ls-remote")
        return answer(`${args[1] === `refs/heads/${BRANCH}` ? remote : MAIN}\t${args[1]}`);
      // merge-base --is-ancestor <ancestor> <commit>
      if (command === "merge-base") return answer("", missing.includes(args[1]) ? 1 : 0);
      return answer(args.includes("-v") ? index : ignored);
    },
  };
}
const refused = (problems, why) => assert.match(problems.join("\n"), why);

test("the legitimate release is accepted, and only then is its code run", () => {
  const legit = io();
  assert.deepEqual(releaseProblems(legit, SHA), []);
  assert.deepEqual(legit.ran, ["release"]);
});

test("a release is refused for the wrong commit, branch, tree or history", () => {
  refused(releaseProblems(io(), "abc1234"), /full 40-character/);
  refused(releaseProblems(io({ head: MAIN }), SHA), /not the release commit/);
  refused(releaseProblems(io({ status: " M x" }), SHA), /not clean/);
  refused(releaseProblems(io({ remote: MAIN }), SHA), /not the release commit/);
  for (const ancestor of [...Object.keys(REQUIRED_ANCESTORS), MAIN])
    refused(releaseProblems(io({ missing: [ancestor] }), SHA), /not contained/);
});

test("changes git status does not show are refused", () => {
  for (const index of ["h src/a.ts", "H a\nS src/b.ts", "s src/c.ts"])
    refused(releaseProblems(io({ index }), SHA), /hidden from git status/);
  refused(releaseProblems(io({ ignored: "src/routes/hidden.ts" }), SHA), /ignored files/);
});

test("a tampered release is refused and none of its code is run", () => {
  for (const [repin, why] of [
    [false, /changed since the manifest/],
    [true, /database identity guard/],
  ]) {
    const tampered = io({
      repin,
      edits: {
        "docs/gate-outbound-execute-20261215090000.sql": swap(
          "'7678069749886157684'",
          "'1111111111111111111'",
        ),
      },
    });
    refused(releaseProblems(tampered, SHA), why);
    assert.deepEqual(tampered.ran, []);
  }
  const stub = io({
    repin: true,
    edits: { "fallback/stub/wrangler.json": swap('"klyro"', '"klyro-other"') },
  });
  refused(releaseProblems(stub, SHA), /name differs/);
  assert.deepEqual(stub.ran, []);
  const unreadable = io({
    repo: () => {
      throw new Error("gone");
    },
  });
  refused(releaseProblems(unreadable, SHA), /cannot be read: gone/);
});

test("the release upload needs the release commit, a clean tree and its own build", () => {
  assert.deepEqual(uploadProblems(io(), SHA, clean), []);
  assert.deepEqual(releaseBuildProblems(io(), SHA, clean), []);
  for (const check of [uploadProblems, releaseBuildProblems]) {
    refused(check(io(), "abc", clean), /full 40-character/);
    refused(check(io({ head: MAIN }), SHA, clean), /not the release commit/);
    refused(check(io({ status: " M x" }), SHA, clean), /not clean/);
    refused(
      check(io(), SHA, () => ["build files changed"]),
      /build files changed/,
    );
  }
  const edits = { "src/lib/phone-number.ts": (t) => `${t}\n// x` };
  refused(releaseBuildProblems(io({ edits }), SHA, clean), /changed since the manifest/);
});

test("the fallbacks are accepted only from the release commit with a matching safe-mode build", () => {
  refused(fallbackProblems(io(), "abc", none, clean), /full 40-character/);
  refused(fallbackProblems(io(), SHA, none, clean), /no release build/);
  refused(fallbackProblems(io({ head: MAIN }), SHA, none, clean), /not the release commit/);
  refused(fallbackProblems(io({ status: " M x" }), SHA, none, clean), /not clean/);
  const stale = () => ["the build was made from another commit"];
  const reader = io();
  refused(fallbackProblems(reader, SHA, none, stale), /another commit/);
  assert.deepEqual(reader.ran, []);
});

test("a prepared safe mode is accepted and then run; a stale one is not", () => {
  const sources = release();
  const files = {
    ".output/server/wrangler.json": '{"name":"klyro","main":"index.mjs","assets":{}}',
    ".output/server/index.mjs": "export default {}",
    ".output/server/wrangler.safe.json": '{"name":"klyro","main":"safe-mode-entry.mjs"}',
  };
  for (const f of ["safe-mode-entry.mjs", "safe-mode-guard.mjs", "safe-mode-policy.mjs"]) {
    files[`.output/server/${f}`] = sources.text(`fallback/safe-mode/${f}`);
    files[`fallback/safe-mode/${f}`] = sources.text(`fallback/safe-mode/${f}`);
  }
  const reader = io();
  assert.deepEqual(
    fallbackProblems(reader, SHA, (p) => files[p] ?? null, clean),
    [],
  );
  assert.deepEqual(reader.ran, ["fallback"]);
  files[".output/server/safe-mode-policy.mjs"] = "export {}";
  refused(
    fallbackProblems(io(), SHA, (p) => files[p] ?? null, clean),
    /missing or differs/,
  );
});

test("a rollback is allowed only to a commit with the release and unchanged safeguards", () => {
  assert.deepEqual(rollbackProblems(io(), MAIN, SHA), []);
  refused(rollbackProblems(io({ missing: [SHA] }), LIVE, SHA), /PROHIBITED/);
  // The old preflight accepted any descendant that still held certain words.
  const path = "src/lib/campaign-dispatch.server.ts";
  const edits = {
    [path]: swap(
      "if (!(await authorizeOutboundDial(supabaseAdmin, call.id))) {",
      "if (false) { // if (!(await authorizeOutboundDial(supabaseAdmin, call.id))) {",
    ),
  };
  refused(rollbackProblems(io({ edits, repin: true }), MAIN, SHA), /safeguard is missing/);
});

test("what runs: the generator, both fallbacks and every safety test", () => {
  const stale = release(
    {
      "supabase/migrations/20261215090000_sarvam_agent_events_detail_update.sql": (t) =>
        `${t}\n-- x`,
    },
    { repin: true },
  );
  const empty = mkdtempSync(join(tmpdir(), "release-run-"));
  try {
    const all = executedProblems("release", stale, empty).join("\n");
    assert.match(all, /not what the generator writes/);
    assert.match(all, /fallbacks could not be run/);
    assert.equal(all.match(/safety test .* is missing/g).length, SAFETY_TESTS.length);
    const only = executedProblems("fallback", stale, empty).join("\n");
    assert.match(only, /could not be run/);
    assert.match(only, /startup of .*wrangler\.safe\.json.*startup of .*fallback\/stub/s);
    assert.doesNotMatch(only, /generator|safety test/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("a commit's files are read from git itself", () => {
  // The checked out commit: CI's shallow checkout holds no other.
  const repo = commitRepo("HEAD");
  assert.equal(JSON.parse(repo.text("wrangler.json")).name, "klyro");
  assert.ok(repo.files.includes("src/lib/phone-number.ts"));
  assert.match(repo.text("src/lib/phone-number.ts"), /normalizeCustomerPhone/);
  assert.throws(() => commitRepo("f".repeat(40)), /cannot list/);
});

test("the release upload is accepted only after the built Worker was started", () => {
  const legit = io();
  assert.deepEqual(startableBuildProblems(legit, SHA, clean), []);
  assert.deepEqual(legit.ran, ["build"]);
  const refusing = { ...io(), run: () => ["the Worker does not start"] };
  refused(startableBuildProblems(refusing, SHA, clean), /does not start/);
  // Nothing of a wrong checkout or build is started.
  for (const [wrong, built] of [
    [io({ head: MAIN }), clean],
    [io({ status: " M x" }), clean],
    [io(), () => ["build files changed"]],
    [io({ edits: { "wrangler.json": swap('"klyro"', '"other"') } }), clean],
  ]) {
    assert.notEqual(startableBuildProblems(wrong, SHA, built).length, 0);
    assert.deepEqual(wrong.ran, []);
  }
});

test("each Worker an upload takes is started, with what it must answer", () => {
  const started = (mode) => {
    const calls = [];
    const start = (dir, o) => (calls.push([dir.replaceAll("\\", "/"), o.config, o.expect]), []);
    executedProblems(mode, release(), "root", start);
    return calls;
  };
  assert.deepEqual(started("build"), [["root/.output/server", "wrangler.json", 200]]);
  assert.deepEqual(started("fallback"), [
    ["root/.output/server", "wrangler.safe.json", 503],
    ["root/fallback/stub", "wrangler.json", 503],
  ]);
  const failing = executedProblems("build", release(), "root", () => ["it does not start"]);
  assert.deepEqual(failing, ["it does not start"]);
});

test(
  "build: the preflight's own run refuses a build whose entry exports text",
  { skip: findWorkerd(".") ? false : `workerd ${WORKERD} is not on this machine` },
  () => {
    const root = mkdtempSync(join(tmpdir(), "release-startup-"));
    const dir = join(root, ".output/server");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "wrangler.json"),
        JSON.stringify({ main: "index.mjs", compatibility_date: "2026-09-16" }),
      );
      const entry = "export default { fetch: () => new Response(), scheduled() {} };";
      // The pinned runtime is found in npm's cache, as in a real release checkout.
      writeFileSync(join(dir, "index.mjs"), entry);
      assert.deepEqual(executedProblems("build", release(), root), []);
      writeFileSync(join(dir, "index.mjs"), `${entry}\nexport const LINE_ALERT_KEY = "x";`);
      refused(
        executedProblems("build", release(), root),
        /Incorrect type for map entry 'LINE_ALERT_KEY'/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
