#!/usr/bin/env node
/**
 * Prepares the S1 safe-mode version from the release build: copies the safe-mode files next to
 * .output/server/index.mjs and writes .output/server/wrangler.safe.json. Run after
 * `node scripts/ops/build-release.mjs`. Local files only: it uploads nothing. (S0 needs no build:
 * fallback/stub/.)
 *
 *   node scripts/ops/build-fallback.mjs
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SAFE_FILES = ["safe-mode-entry.mjs", "safe-mode-guard.mjs", "safe-mode-policy.mjs"];
export const SOURCE_DIR = "fallback/safe-mode";
export const BUILD_DIR = ".output/server";
export const SAFE_CONFIG = "wrangler.safe.json";

/** The release's generated config with the safe entry and without static assets. */
export function safeConfig(generated) {
  const config = { ...generated, main: "safe-mode-entry.mjs" };
  delete config.assets;
  return config;
}

/** Why the prepared S1 is not what this checkout would produce. `read` returns text or null. */
export function safeBuildProblems(read) {
  const generated = read(`${BUILD_DIR}/wrangler.json`);
  if (!generated || !read(`${BUILD_DIR}/index.mjs`)) return ["there is no release build"];
  const problems = SAFE_FILES.filter(
    (f) => read(`${BUILD_DIR}/${f}`) !== read(`${SOURCE_DIR}/${f}`),
  ).map((f) => `${BUILD_DIR}/${f} is missing or differs from ${SOURCE_DIR}/${f}`);
  const written = read(`${BUILD_DIR}/${SAFE_CONFIG}`);
  const expected = JSON.stringify(safeConfig(JSON.parse(generated)));
  if (!written || JSON.stringify(JSON.parse(written)) !== expected)
    problems.push(`${BUILD_DIR}/${SAFE_CONFIG} is missing or stale`);
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = join(BUILD_DIR, "wrangler.json");
  if (!existsSync(config) || !existsSync(join(BUILD_DIR, "index.mjs"))) {
    console.error("No release build in .output/server: run scripts/ops/build-release.mjs first.");
    process.exit(1);
  }
  const generated = JSON.parse(readFileSync(config, "utf8"));
  if (generated.name !== "klyro") {
    console.error(`The build is for "${generated.name}", not "klyro".`);
    process.exit(1);
  }
  for (const file of SAFE_FILES) copyFileSync(join(SOURCE_DIR, file), join(BUILD_DIR, file));
  writeFileSync(
    join(BUILD_DIR, SAFE_CONFIG),
    `${JSON.stringify(safeConfig(generated), null, 2)}\n`,
  );
  console.log(`S1 prepared: ${BUILD_DIR}/${SAFE_CONFIG}. Nothing was uploaded.`);
}
