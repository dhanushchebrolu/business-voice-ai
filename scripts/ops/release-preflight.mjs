#!/usr/bin/env node
/**
 * Refuses a wrong release commit, wrong builds, a built Worker that does not start, or a release
 * whose safety files, migration gates, safeguards or fallbacks are not the reviewed ones
 * (docs/production-deployment-runbook.md). It changes nothing in the repository.
 *
 *   node scripts/ops/release-preflight.mjs release <full-commit>
 *   node scripts/ops/release-preflight.mjs fallback <release-commit>    (after both builds)
 *   node scripts/ops/release-preflight.mjs build <release-commit>       (before the release upload)
 *   node scripts/ops/release-preflight.mjs rollback <target-commit> <release-commit>
 *
 * After every static check passed, `release` also runs local code of this checkout (the gate
 * generator, the safety tests, the two fallbacks), `build` starts the built release Worker in the
 * local Workers runtime, and `fallback` runs the fallbacks and starts both of them
 * (worker-startup-smoke.mjs). It cannot see CI results, Cloudflare versions, Worker variables or
 * the database.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeBuildProblems } from "./build-fallback.mjs";
import { buildProblems } from "./build-release.mjs";
import { codeProblems } from "./release-code.mjs";
import { fallbackSourceProblems } from "./release-fallbacks.mjs";
import { isProtected, manifestProblems, PROTECTED_DIRS, withText } from "./release-manifest.mjs";
import { gateProblems, sqlProblems } from "./release-sql.mjs";
import { startupProblems } from "./worker-startup-smoke.mjs";

export const BRANCH = "feature/provisioning-phase4-master-agent";
export const REQUIRED_ANCESTORS = {
  b60b77f72d2c3c71cf0f1f01f2faf0faeed2618e: "the build live before this release",
  f283458129f9dd0dba51472d1aa6c8b3a96040f6: "head of feature/automated-voice-provisioning",
  "87e2ecee49773f1f4d800cb7ffca838c61cfe36e": "the universal master agent commit",
};
/**
 * The tests that prove the safeguards work, run by `release`: [folder, file, fewest tests].
 * Every one must pass, none skipped, and none may have been taken out.
 */
export const SAFETY_TESTS = [
  [".", "src/lib/provisioning-concurrency.test.ts", 326],
  [".", "src/lib/provisioning-auto-continue.test.ts", 38],
  [".", "src/lib/sarvam-inbound-deployment.server.test.ts", 23],
  [".", "src/lib/sarvam-outbound-call.server.test.ts", 61],
  [".", "src/lib/sarvam-outbound-mode.server.test.ts", 24],
  [".", "src/lib/sarvam-campaign-safety.test.ts", 106],
  [".", "src/lib/outbound-eligibility.server.test.ts", 23],
  [".", "src/lib/outbound-pause-optout.server.test.ts", 10],
  [".", "src/lib/campaign-dispatch.behaviour.test.ts", 113],
  [".", "src/lib/campaign-launch.server.test.ts", 41],
  [".", "src/lib/campaigns-outbound-guards.test.ts", 9],
  [".", "src/lib/jobs/jobs.test.ts", 28],
  [".", "src/lib/feature-gate.server.test.ts", 30],
  [".", "src/lib/protected-customers.test.ts", 37],
  [".", "src/lib/voice-agent/voice-agent-api.test.ts", 191],
  ["services/voice-agent", "tests/outbound-dispatch.spec.ts", 17],
  [".", "scripts/ops/fallback.test.mjs", 21],
  [".", "scripts/ops/build-release.test.mjs", 18],
  [".", "scripts/ops/worker-startup-smoke.test.mjs", 26],
];

/**
 * The Workers an upload takes, started before it: [folder, wrangler file, what /auth answers].
 */
export const BUILT_WORKERS = {
  build: [[".output/server", "wrangler.json", 200]],
  fallback: [
    [".output/server", "wrangler.safe.json", 503],
    ["fallback/stub", "wrangler.json", 503],
  ],
};

const FULL = /^[0-9a-f]{40}$/;
const HERE = fileURLToPath(new URL(".", import.meta.url));

const ok = (io, ...args) => io.git(...args).status === 0;
const out = (io, ...args) => {
  const r = io.git(...args);
  return r.status === 0 ? r.stdout.trim() : null;
};

/** Every check that only reads: the same for the release, an upload and a rollback target. */
export function staticProblems(repo) {
  return [
    ...manifestProblems(repo),
    ...sqlProblems(repo),
    ...codeProblems(repo),
    ...fallbackSourceProblems(repo),
  ];
}
function commitProblems(io, sha) {
  let repo;
  try {
    repo = io.repo(sha);
  } catch (err) {
    return { problems: [`the files of ${sha.slice(0, 7)} cannot be read: ${err.message}`] };
  }
  return { repo, problems: staticProblems(repo) };
}

/** Ways the folder could differ from the commit while `git status` calls it clean. */
function hiddenProblems(io) {
  const problems = [];
  const index = out(io, "ls-files", "-v");
  if (index === null || /^(?:[a-z]|S) /m.test(index))
    problems.push("files are hidden from git status (assume-unchanged or skip-worktree)");
  const ignored = out(
    io,
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--",
    ...PROTECTED_DIRS,
    ":(exclude)**/node_modules/**",
  );
  if (ignored !== "")
    problems.push(
      `ignored files lie among the protected sources: ${(ignored ?? "unreadable").slice(0, 200)}`,
    );
  return problems;
}

/**
 * Before an upload: the checkout is the release commit, and the build in the folder is exactly
 * what was built from it. `built` compares the folder with the build's record.
 */
export function uploadProblems(io, sha, built) {
  if (!FULL.test(sha ?? "")) return ["give the full 40-character release commit"];
  const problems = [];
  if (out(io, "rev-parse", "HEAD") !== sha)
    problems.push("the checked out commit is not the release commit");
  if (out(io, "status", "--porcelain") !== "") problems.push("the working tree is not clean");
  return [...problems, ...built()];
}

/** Before the release upload: the upload checks, and the commit's files are the reviewed ones. */
export function releaseBuildProblems(io, sha, built) {
  const problems = uploadProblems(io, sha, built);
  if (!FULL.test(sha ?? "")) return problems;
  return [...problems, ...hiddenProblems(io), ...commitProblems(io, sha).problems];
}

/**
 * Before the fallbacks are uploaded: also, the prepared S1 is what this commit's sources and that
 * build produce, and both fallbacks refuse what they must. `read` reads the working folder.
 */
export function fallbackProblems(io, sha, read, built) {
  const problems = releaseBuildProblems(io, sha, built);
  if (!FULL.test(sha ?? "")) return problems;
  problems.push(...safeBuildProblems(read));
  return problems.length ? problems : io.run("fallback");
}

/** Before the release upload: also, the Worker that build made starts. */
export function startableBuildProblems(io, sha, built) {
  const problems = releaseBuildProblems(io, sha, built);
  return problems.length ? problems : io.run("build");
}

export function releaseProblems(io, sha) {
  if (!FULL.test(sha ?? "")) return ["give the full 40-character release commit"];
  const problems = [];
  if (out(io, "rev-parse", "HEAD") !== sha)
    problems.push("the checked out commit is not the release commit");
  if (out(io, "status", "--porcelain") !== "") problems.push("the working tree is not clean");
  const remote = (ref) => out(io, "ls-remote", "origin", `refs/heads/${ref}`)?.split(/\s/)[0];
  const head = remote(BRANCH);
  if (head !== sha)
    problems.push(`origin/${BRANCH} is ${head || "missing"}, not the release commit`);
  const main = remote("main");
  if (!main || !ok(io, "merge-base", "--is-ancestor", main, sha))
    problems.push(`origin/main (${main || "unreadable"}) is not contained in the release commit`);
  for (const [ancestor, what] of Object.entries(REQUIRED_ANCESTORS))
    if (!ok(io, "merge-base", "--is-ancestor", ancestor, sha))
      problems.push(`${ancestor.slice(0, 7)} (${what}) is not contained in the release commit`);
  const commit = commitProblems(io, sha);
  problems.push(...hiddenProblems(io), ...commit.problems);
  // Nothing of the checkout is run unless everything read so far is as reviewed.
  return problems.length ? problems : io.run("release", commit.repo);
}

export function rollbackProblems(io, target, release) {
  if (!FULL.test(target ?? "") || !FULL.test(release ?? ""))
    return ["give both commits in full (40 characters)"];
  const problems = [];
  if (!ok(io, "merge-base", "--is-ancestor", release, target))
    problems.push(
      "PROHIBITED: the target does not contain the release commit, so it lacks its protections (this covers the build live before the release and everything older)",
    );
  return [...problems, ...commitProblems(io, target).problems];
}

const git = (args, options) => spawnSync("git", args, { maxBuffer: 1 << 28, ...options });

/** The protected files of a commit, read from git itself in one request. */
export function commitRepo(sha) {
  const list = git(["ls-tree", "-r", "-z", "--name-only", sha], { encoding: "utf8" });
  if (list.status !== 0) throw new Error("git cannot list it");
  const files = list.stdout.split("\0").filter(Boolean);
  const wanted = files.filter((f) => isProtected(f) || f === "scripts/ops/release-manifest.json");
  const batch = git(["cat-file", "--batch"], {
    input: wanted.map((f) => `${sha}:${f}\n`).join(""),
  });
  if (batch.status !== 0) throw new Error("git cannot read it");
  const blobs = new Map();
  let at = 0;
  for (const path of wanted) {
    const end = batch.stdout.indexOf(10, at);
    const size = Number(/ blob (\d+)$/.exec(batch.stdout.toString("utf8", at, end))?.[1]);
    if (!Number.isInteger(size)) throw new Error(`git cannot read ${path}`);
    blobs.set(path, batch.stdout.subarray(end + 1, end + 1 + size));
    at = end + 2 + size;
  }
  return withText(files, (path) => blobs.get(path) ?? null);
}

/** Only what Node needs: no setting or secret of this machine reaches the checked code. */
const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|lang)$/i.test(
        name,
      ),
    ),
  );
const node = (args, cwd, timeout) =>
  spawnSync(process.execPath, args, {
    cwd,
    env: cleanEnv(),
    encoding: "utf8",
    timeout,
    maxBuffer: 1 << 28,
  });

export function safetyTestProblems(root, tests = SAFETY_TESTS) {
  return tests.flatMap(([dir, file, least]) => {
    const name = join(dir, file).replaceAll("\\", "/");
    if (!existsSync(join(root, name))) return [`the safety test ${name} is missing`];
    const r = node(
      [
        "--experimental-strip-types",
        "--no-warnings",
        "--test",
        "--test-reporter=spec",
        "--test-timeout=60000",
        file,
      ],
      join(root, dir),
      300_000,
    );
    const n = Object.fromEntries(
      [...(r.stdout ?? "").matchAll(/^ℹ (\w+) (\d+)\r?$/gm)].map((m) => [m[1], Number(m[2])]),
    );
    const clean = r.status === 0 && n.tests >= least && n.pass === n.tests; // so none failed, was cancelled, skipped or marked to-do
    return clean
      ? []
      : [
          `the safety test ${name} did not pass in full (exit ${r.status}; ${n.pass ?? 0} of ${n.tests ?? 0} passed, ${n.skipped ?? 0} skipped; at least ${least} expected)`,
        ];
  });
}

export function fallbackRunProblems(root) {
  const r = node([join(HERE, "release-fallback-probe.mjs"), root], root, 120_000);
  const line = /^FALLBACK_PROBE (.*)$/m.exec(r.stdout ?? "")?.[1];
  if (r.status !== 0 || !line) return ["the fallbacks could not be run"];
  return JSON.parse(line);
}

export const workerStartupProblems = (root, mode, start = startupProblems) =>
  BUILT_WORKERS[mode].flatMap(([dir, config, expect]) =>
    start(join(root, dir), { config, expect, root }),
  );

/** The checks that execute code, in a checkout already shown to be the reviewed commit. */
export function executedProblems(mode, repo, root, start = startupProblems) {
  if (mode === "release")
    return [...gateProblems(repo), ...fallbackRunProblems(root), ...safetyTestProblems(root)];
  if (mode === "build") return workerStartupProblems(root, "build", start);
  return [...fallbackRunProblems(root), ...workerStartupProblems(root, "fallback", start)];
}

const realIo = {
  git: (...args) => {
    const r = git(args, { encoding: "utf8" });
    return { status: r.status, stdout: r.stdout ?? "" };
  },
  repo: commitRepo,
  run: (mode, repo) => executedProblems(mode, repo, "."),
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, first, second] = process.argv.slice(2);
  const read = (path) =>
    existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : null;
  const built = () => buildProblems(".", first);
  const checks = {
    release: () => releaseProblems(realIo, first),
    fallback: () => fallbackProblems(realIo, first, read, built),
    build: () => startableBuildProblems(realIo, first, built),
    rollback: () => rollbackProblems(realIo, first, second),
  };
  if (!Object.hasOwn(checks, mode ?? "")) {
    console.error(
      "usage: release-preflight.mjs release|fallback|build <release> | rollback <target> <release>",
    );
    process.exit(2);
  }
  const problems = checks[mode]();
  for (const p of problems) console.error(`REFUSED: ${p}`);
  if (problems.length) process.exit(1);
  console.log(
    {
      release: "Release commit accepted. Still check by hand: its CI runs are green.",
      fallback: "Fallback builds accepted. Upload the stub and safe mode first, the release last.",
      build: "Build accepted: it is what was built from this commit, and it starts. Upload it now.",
      rollback:
        "Rollback commit accepted. Still check by hand: the Worker version was built from it, and that version keeps campaign dispatch off.",
    }[mode],
  );
}
