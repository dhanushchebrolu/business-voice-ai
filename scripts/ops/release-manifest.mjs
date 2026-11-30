#!/usr/bin/env node
/**
 * The reviewed content of everything a release is made of: one hash per protected file. A file
 * changed, added or removed after the list was written refuses the release. Part of
 * release-preflight.mjs.
 *
 * Write it once, immediately before committing a reviewed release, and read its diff:
 *   node scripts/ops/release-manifest.mjs write
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MANIFEST = "scripts/ops/release-manifest.json";
export const PROTECTED_DIRS = [
  "src",
  "server",
  "services/voice-agent/src",
  "services/voice-agent/tests",
  "fallback",
  "scripts",
  "supabase/migrations",
];
const PROTECTED_FILES = [
  "bun.lock",
  "bunfig.toml",
  "exports.cloudflare.ts",
  "package.json",
  "tsconfig.json",
  "vite.config.ts",
  "wrangler.json",
  "services/voice-agent/package.json",
  "services/voice-agent/package-lock.json",
  "services/voice-agent/tsconfig.json",
];
const SQL_DOC = /^docs\/(gate-outbound-|production-rollback-)[^/]*\.sql$/;

export const isProtected = (path) =>
  path !== MANIFEST &&
  (PROTECTED_DIRS.some((dir) => path.startsWith(`${dir}/`)) ||
    PROTECTED_FILES.includes(path) ||
    SQL_DOC.test(path));

/** A working folder as the checks read it: { files, bytes(path), text(path) } with LF endings. */
export function folderRepo(root) {
  const files = [];
  const walk = (dir) => {
    if (!existsSync(join(root, dir))) return;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.name === "node_modules") continue;
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  for (const dir of [...PROTECTED_DIRS, "docs"]) walk(dir);
  files.push(...PROTECTED_FILES.filter((f) => existsSync(join(root, f))));
  return withText(files, (path) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path)) : null,
  );
}

export const withText = (files, bytes) => ({
  files,
  bytes,
  text: (path) => bytes(path)?.toString("utf8").replaceAll("\r\n", "\n") ?? null,
});

export function manifestOf(repo) {
  const hash = (path) =>
    createHash("sha256")
      .update(repo.bytes(path).toString("latin1").replaceAll("\r\n", "\n"), "latin1")
      .digest("hex");
  return Object.fromEntries(
    repo.files
      .filter(isProtected)
      .sort()
      .map((path) => [path, hash(path)]),
  );
}

export function manifestProblems(repo) {
  let listed;
  try {
    listed = JSON.parse(repo.text(MANIFEST)).files;
  } catch {
    listed = null;
  }
  if (!listed)
    return [
      `there is no release manifest (${MANIFEST}): write it from the reviewed files and commit it`,
    ];
  const now = manifestOf(repo);
  const report = (what, paths) =>
    paths.length
      ? [
          `${paths.length} protected file(s) ${what} since the manifest was written: ${paths.slice(0, 5).join(", ")}`,
        ]
      : [];
  return [
    ...report(
      "changed",
      Object.keys(now).filter((p) => Object.hasOwn(listed, p) && listed[p] !== now[p]),
    ),
    ...report(
      "added",
      Object.keys(now).filter((p) => !Object.hasOwn(listed, p)),
    ),
    ...report(
      "removed",
      Object.keys(listed).filter((p) => !Object.hasOwn(now, p)),
    ),
  ];
}

export function writeManifest(root) {
  const files = manifestOf(folderRepo(root));
  writeFileSync(join(root, MANIFEST), `${JSON.stringify({ files }, null, 2)}\n`);
  return Object.keys(files).length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "write") {
    console.error("usage: release-manifest.mjs write   (then review the diff of the manifest)");
    process.exit(2);
  }
  console.log(`${MANIFEST}: ${writeManifest(".")} files listed. Review its diff, then commit it.`);
}
