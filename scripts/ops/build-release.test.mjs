// A build is uploadable only if it is exactly what was built from the release commit. Real files
// and a real, throwaway git repository; the bundler is stood in for.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUILD_INFO, buildEnvProblems, buildProblems, buildRelease } from "./build-release.mjs";

let root;
const git = (...args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const put = (path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const commit = (message) => {
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", message);
  return git("rev-parse", "HEAD");
};
/** What the bundler writes. */
const bundle = (name = "klyro") => {
  put(".output/server/index.mjs", "export default {}");
  put(".output/server/_chunks/a.mjs", "export const a = 1");
  put(".output/server/wrangler.json", JSON.stringify({ name, main: "index.mjs" }));
  put(".output/public/assets/app.js", "1");
  put(
    ".wrangler/deploy/config.json",
    '{"configPath":"..\\\\..\\\\.output\\\\server\\\\wrangler.json"}',
  );
};
const build = (name) => buildRelease(root, () => bundle(name));
const refused = (sha, why) => assert.match(buildProblems(root, sha).join("\n"), why);

before(() => {
  root = mkdtempSync(join(tmpdir(), "build-release-"));
  git("init", "-q");
  put(".gitignore", ".output\n.wrangler\n");
  put("source.txt", "one");
  commit("one");
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("a recorded build", () => {
  let sha;
  const fresh = () => {
    sha = build();
    assert.deepEqual(buildProblems(root, sha), []);
  };

  test("is accepted for its own commit only", () => {
    fresh();
    assert.equal(sha, git("rev-parse", "HEAD"));
    refused("a".repeat(40), /was made from .*, not the release commit/);
  });

  test("allows the safe-mode files added afterwards", () => {
    fresh();
    for (const f of ["safe-mode-entry.mjs", "safe-mode-guard.mjs", "safe-mode-policy.mjs"])
      put(`.output/server/${f}`, "x");
    put(".output/server/wrangler.safe.json", "{}");
    assert.deepEqual(buildProblems(root, sha), []);
  });

  for (const [what, spoil, why] of [
    ["changed code", () => put(".output/server/index.mjs", "other"), /changed since the build/],
    ["changed asset", () => put(".output/public/assets/app.js", "2"), /changed since the build/],
    ["extra module", () => put(".output/server/extra.mjs", "x"), /added since the build/],
    [
      "missing module",
      () => unlinkSync(join(root, ".output/server/_chunks/a.mjs")),
      /removed since the build/,
    ],
    [
      "upload pointed elsewhere",
      () => put(".wrangler/deploy/config.json", '{"configPath":"../../other/wrangler.json"}'),
      /does not point an upload at/,
    ],
    ["no record", () => unlinkSync(join(root, BUILD_INFO)), /no record of its commit/],
    ["broken record", () => put(BUILD_INFO, "{"), /no record of its commit/],
  ])
    test(`is refused with ${what}`, () => {
      fresh();
      spoil();
      refused(sha, why);
    });

  test("is refused when it is another Worker", () => {
    const other = build("klyro-other");
    refused(other, /not a build of the Worker "klyro"/);
  });

  test("a rebuild by other means loses the record's agreement", () => {
    fresh();
    // The bundler empties its output first, taking the record with it.
    rmSync(join(root, ".output"), { recursive: true });
    bundle();
    refused(sha, /no record of its commit/);
  });

  test("an older build is refused for the next commit", () => {
    fresh();
    put("source.txt", "two");
    const next = commit("two");
    refused(next, /not the release commit/);
  });
});

describe("building", () => {
  test("starts from nothing: earlier output never survives", () => {
    put(".output/server/left-over.mjs", "x");
    const sha = build();
    assert.equal(
      JSON.parse(readFileSync(join(root, BUILD_INFO))).files[".output/server/left-over.mjs"],
      undefined,
    );
    assert.deepEqual(buildProblems(root, sha), []);
  });

  test("is refused on a dirty tree, before anything is removed or built", () => {
    build();
    put("source.txt", "uncommitted");
    let built = false;
    assert.throws(() => buildRelease(root, () => (built = true)), /not clean/);
    assert.equal(built, false);
    assert.ok(readFileSync(join(root, BUILD_INFO)));
    git("checkout", "--", "source.txt");
  });

  for (const [what, during] of [
    ["changes a tracked file", () => put("source.txt", "generated")],
    ["adds an untracked file", () => put("new.txt", "x")],
    ["moves the commit", () => (put("source.txt", "three"), commit("three"))],
  ])
    test(`records nothing if the build ${what}`, () => {
      assert.throws(
        () => buildRelease(root, () => (bundle(), during())),
        /checkout changed during the build/,
      );
      refused(git("rev-parse", "HEAD"), /no record of its commit/);
      git("checkout", "-q", "--", ".");
      git("clean", "-qfd");
    });

  test("records nothing if the build fails", () => {
    assert.throws(
      () =>
        buildRelease(root, () => {
          bundle();
          throw new Error("the build failed");
        }),
      /build failed/,
    );
    refused(git("rev-parse", "HEAD"), /no record of its commit/);
  });
});

describe("build-time public values", () => {
  test('refuses missing, empty and "undefined" Supabase values; accepts real ones', () => {
    const good = {
      VITE_SUPABASE_URL: "https://abcdefghijklmnop.supabase.co",
      VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x",
    };
    assert.deepEqual(buildEnvProblems(good), []);
    // What a secret binding read from `wrangler versions view` turns into (shipped 2026-12-04).
    assert.deepEqual(buildEnvProblems({ ...good, VITE_SUPABASE_PUBLISHABLE_KEY: "undefined" }), [
      "VITE_SUPABASE_PUBLISHABLE_KEY is not set",
    ]);
    assert.deepEqual(buildEnvProblems({ ...good, VITE_SUPABASE_PUBLISHABLE_KEY: " " }), [
      "VITE_SUPABASE_PUBLISHABLE_KEY is not set",
    ]);
    assert.deepEqual(buildEnvProblems({}), [
      "VITE_SUPABASE_URL is not set",
      "VITE_SUPABASE_PUBLISHABLE_KEY is not set",
    ]);
    assert.deepEqual(buildEnvProblems({ ...good, VITE_SUPABASE_URL: "https://example.com" }), [
      "VITE_SUPABASE_URL is not a Supabase project URL",
    ]);
  });
});
