#!/usr/bin/env node
/**
 * Builds the release from a clean checkout and records, in .output/build-info.json, the commit it
 * was built from and the hash of every file an upload would take. release-preflight.mjs refuses an
 * upload whose files are not exactly those. Local files only: it uploads nothing.
 *
 *   node scripts/ops/build-release.mjs
 *
 * It guards against stale or hand-changed builds. It does not check the dependencies or the
 * build-time variables that went in, or what a Worker version already uploaded contains.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BUILD_DIR, SAFE_CONFIG, SAFE_FILES } from "./build-fallback.mjs";

export const BUILD_INFO = ".output/build-info.json";
/** Tells `wrangler versions upload` which configuration, and so which files, to take. */
const REDIRECT = ".wrangler/deploy/config.json";
/** Added after the build by build-fallback.mjs, and checked there against their sources. */
const ADDED = [...SAFE_FILES, SAFE_CONFIG].map((f) => `${BUILD_DIR}/${f}`);

/** Path to SHA-256 of every built file under `root`. */
export function buildFiles(root) {
  const output = join(root, ".output");
  const paths = existsSync(output)
    ? readdirSync(output, { recursive: true })
        .map((f) => `.output/${String(f).replaceAll("\\", "/")}`)
        .filter((p) => statSync(join(root, p)).isFile())
    : [];
  if (existsSync(join(root, REDIRECT))) paths.push(REDIRECT);
  return Object.fromEntries(
    paths
      .filter((p) => p !== BUILD_INFO && !ADDED.includes(p))
      .sort()
      .map((p) => [
        p,
        createHash("sha256")
          .update(readFileSync(join(root, p)))
          .digest("hex"),
      ]),
  );
}

function git(root, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Removes earlier output, runs `build`, and records the commit. Throws, leaving no record, unless
 * the checkout is clean and on the same commit both before and after.
 */
export function buildRelease(root, build) {
  const clean = () => git(root, "status", "--porcelain") === "";
  if (!clean())
    throw new Error("the working tree is not clean: commit or remove the changes first");
  const commit = git(root, "rev-parse", "HEAD");
  for (const dir of [".output", ".wrangler/deploy"])
    rmSync(join(root, dir), { recursive: true, force: true });
  build();
  if (git(root, "rev-parse", "HEAD") !== commit || !clean())
    throw new Error("the checkout changed during the build, so the build is not recorded");
  writeFileSync(
    join(root, BUILD_INFO),
    `${JSON.stringify({ commit, files: buildFiles(root) }, null, 1)}\n`,
  );
  return commit;
}

/** Why what an upload would take is not exactly what was built from `sha`. */
export function buildProblems(root, sha) {
  const json = (path) => {
    try {
      return JSON.parse(readFileSync(join(root, path), "utf8"));
    } catch {
      return null;
    }
  };
  const info = json(BUILD_INFO);
  if (!info?.files)
    return ["the build has no record of its commit: build with scripts/ops/build-release.mjs"];
  if (info.commit !== sha)
    return [`the build was made from ${info.commit}, not the release commit`];
  const now = buildFiles(root);
  const problems = [];
  const report = (what, paths) => {
    if (paths.length)
      problems.push(
        `build files ${what} since the build: ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`,
      );
  };
  report(
    "changed",
    Object.keys(now).filter((p) => Object.hasOwn(info.files, p) && info.files[p] !== now[p]),
  );
  report(
    "added",
    Object.keys(now).filter((p) => !Object.hasOwn(info.files, p)),
  );
  report(
    "removed",
    Object.keys(info.files).filter((p) => !Object.hasOwn(now, p)),
  );
  const config = json(`${BUILD_DIR}/wrangler.json`);
  if (config?.name !== "klyro" || config?.main !== "index.mjs" || !now[`${BUILD_DIR}/index.mjs`])
    problems.push(`${BUILD_DIR} is not a build of the Worker "klyro"`);
  const target = json(REDIRECT)?.configPath?.replaceAll("\\", "/");
  if (
    !target ||
    resolve(root, ".wrangler/deploy", target) !== resolve(root, BUILD_DIR, "wrangler.json")
  )
    problems.push(`${REDIRECT} does not point an upload at ${BUILD_DIR}/wrangler.json`);
  return problems;
}

/**
 * The public Supabase values Vite bakes into the bundles. A value read from a secret binding
 * that has no readable value arrives as the text "undefined" (2026-12-04: that shipped and broke
 * every sign-in), so those are refused as well as empty ones.
 */
export function buildEnvProblems(env) {
  const problems = [];
  for (const name of ["VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY"]) {
    const v = (env[name] ?? "").trim();
    if (!v || v === "undefined" || v === "null") problems.push(`${name} is not set`);
  }
  const url = (env.VITE_SUPABASE_URL ?? "").trim();
  if (url && !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url))
    problems.push("VITE_SUPABASE_URL is not a Supabase project URL");
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.env.CLICKAI_DEPLOY_TARGET)
      throw new Error("unset CLICKAI_DEPLOY_TARGET: a release is built for production only");
    const envProblems = buildEnvProblems(process.env);
    if (envProblems.length) throw new Error(envProblems.join("; "));
    const commit = buildRelease(".", () => {
      const r = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], {
        stdio: "inherit",
      });
      if (r.status !== 0) throw new Error("the build failed");
    });
    console.log(`Built and recorded ${commit}. Nothing was uploaded.`);
  } catch (err) {
    console.error(`REFUSED: ${err.message}`);
    process.exit(1);
  }
}
