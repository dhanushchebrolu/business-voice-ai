#!/usr/bin/env node
/**
 * The release's SQL: which migrations and gate scripts there are, every statement each one may
 * run (release-sql.json), the approval and database guards of each gate, and that each committed
 * gate is exactly what the generator writes. Part of release-preflight.mjs.
 *
 * After an intended SQL change, rewrite the documented list and review its diff line by line:
 *   node scripts/ops/release-sql.mjs write
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Latest migration in production before this release. */
export const APPLIED = "20261210090000";
const NAMES = {
  20261211090000: "sarvam_mcp_connection",
  20261212090000: "voice_language_all_languages",
  20261214090000: "call_handoff_enquiries",
};
/** The release's migrations, in the order they are applied. */
export const PENDING = Object.keys(NAMES).sort();
/** Production's PostgreSQL system identifier: every gate must refuse any other database. */
export const SYSTEM_ID = "7678069749886157684";
export const EXPECTED_SQL = "scripts/ops/release-sql.json";
const GENERATOR = "scripts/build-gate-outbound-package.mjs";
const KINDS = ["execute", "verify", "rollback"];
// The store can be applied before the deploy: the running code never reads it.
// The order the gate asks the operator to confirm, as part of the approval phrase.
const AFTER_DEPLOY = {
  20261212090000: " BEFORE THE NEW WORKER SERVES TRAFFIC",
  20261214090000: " BEFORE THE NEW WORKER SERVES TRAFFIC",
};
const APPROVAL = "gate_outbound.operator_approval";
const EMPTY_APPROVAL = `SELECT set_config('${APPROVAL}', '', true)`;

const migrationPath = (v) => `supabase/migrations/${v}_${NAMES[v]}.sql`;
const rollbackPath = (v) => `docs/production-rollback-${v}-${NAMES[v].replaceAll("_", "-")}.sql`;
const gatePath = (kind, v) => `docs/gate-outbound-${kind}-${v}.sql`;
/** Every SQL file of the release. */
export const SQL_FILES = PENDING.flatMap((v) => [
  migrationPath(v),
  rollbackPath(v),
  ...KINDS.map((kind) => gatePath(kind, v)),
]);

/**
 * The statements of a script: comments removed, white space collapsed (never inside a string),
 * split at the semicolons that end a statement. A dollar-quoted body is normalized the same way,
 * so a check commented out inside a DO block changes its statement.
 */
export function sqlStatements(sql) {
  const out = [];
  let current = "";
  let i = 0;
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };
  const space = () => {
    if (current && !current.endsWith(" ")) current += " ";
  };
  const unterminated = (what) => {
    throw new Error(`unterminated ${what}`);
  };
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
      space();
    } else if (two === "/*") {
      let depth = 0;
      do {
        const next = sql.slice(i, i + 2);
        if (next === "/*") ((depth += 1), (i += 2));
        else if (next === "*/") ((depth -= 1), (i += 2));
        else if (i < sql.length) i += 1;
        else unterminated("comment");
      } while (depth);
      space();
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && /(^|[^\w$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i));
      let end = i + 1;
      for (; ; end += 1) {
        if (end >= sql.length) unterminated("quote");
        if (escapes && sql[end] === "\\") end += 1;
        else if (sql[end] === c) {
          if (sql[end + 1] !== c) break;
          end += 1;
        }
      }
      current += sql.slice(i, end + 1);
      i = end + 1;
    } else {
      const tag =
        c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")
          ? /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i))?.[0]
          : undefined;
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) unterminated("dollar quote");
        current += tag + sqlStatements(sql.slice(i + tag.length, end)).join("; ") + tag;
        i = end + tag.length;
      } else if (c === ";") {
        push();
        i += 1;
      } else {
        if (/\s/.test(c)) space();
        else current += c;
        i += 1;
      }
    }
  }
  push();
  return out;
}

/** One documented statement: a hash of all of it, then its beginning for the reader. */
export const documented = (statement) =>
  `${createHash("sha256").update(statement).digest("hex").slice(0, 24)} ${statement.slice(0, 90)}`;

/** Only the files a release may have, in the right order. */
function fileProblems(repo) {
  const problems = [];
  const pending = repo.files
    .map((f) => /^supabase\/migrations\/(\d{14})_[^/]*\.sql$/.exec(f)?.[1])
    .filter((v) => v > APPLIED)
    .sort();
  if (pending.join() !== PENDING.join())
    problems.push(
      `pending migrations are ${pending.join(", ") || "none"}, not ${PENDING.join(", ")}`,
    );
  const later = repo.files.filter((f) => {
    const v = /^docs\/(?:gate-outbound-[a-z]+|production-rollback)-(\d{14})\b[^/]*$/.exec(f)?.[1];
    return v > APPLIED;
  });
  for (const f of later)
    if (!SQL_FILES.includes(f)) problems.push(`unexpected release SQL file: ${f}`);
  for (const f of SQL_FILES) if (repo.text(f) === null) problems.push(`${f} is missing`);
  return problems;
}

/** Nothing but the reviewed statements, all of them, in order. */
function statementProblems(path, statements, expected) {
  if (!expected) return [`${path} has no documented statements in ${EXPECTED_SQL}`];
  const found = statements.map(documented);
  if (found.join("\n") === expected.join("\n")) return [];
  const hashes = (list) => new Set(list.map((d) => d.split(" ")[0]));
  const differ = (list, other, what) =>
    list
      .filter((d) => !hashes(other).has(d.split(" ")[0]))
      .slice(0, 3)
      .map((d) => `${path}: ${what}: ${d.slice(25)}`);
  const problems = [
    ...differ(found, expected, "SQL that is not documented"),
    ...differ(expected, found, "documented SQL is missing or changed"),
  ];
  return problems.length ? problems : [`${path}: statements repeated or out of order`];
}

/** The operator's approval and the database guards, checked independently of the list above. */
function guardProblems(kind, version, statements) {
  const path = gatePath(kind, version);
  const all = statements.join("\n");
  const count = (text) => all.split(text).length - 1;
  if (kind === "verify") {
    const readOnly =
      statements.length === 3 &&
      statements[0] === "begin transaction read only" &&
      statements[1].startsWith("SELECT json_build_object( 'all_pass', ") &&
      statements[1].includes(`= '${SYSTEM_ID}'`) &&
      statements[2] === "rollback" &&
      !count(APPROVAL) &&
      !count("set_config");
    return readOnly ? [] : [`${path} is not a read-only verification of production`];
  }
  const problems = [];
  const bad = (why) => problems.push(`${path}: ${why}`);
  const name = `GATE_${version}`;
  const phrase =
    kind === "execute" ? `APPLY ${version}${AFTER_DEPLOY[version] ?? ""}` : `ROLL BACK ${version}`;
  const previous = [APPLIED, ...PENDING][PENDING.indexOf(version)];
  const latest = kind === "execute" ? previous : version;
  if (statements.filter((s) => s === EMPTY_APPROVAL).length !== 1)
    bad("it must hold exactly one approval line, committed empty");
  if (count(APPROVAL) !== 2)
    bad("the approval may appear only on its empty line and in the one check of it");
  const settings = all.match(/set_config\b[^,]*/g) ?? [];
  if (
    settings.some(
      (s) => s !== `set_config('${APPROVAL}'` && s !== "set_config('gate_outbound.data_before'",
    )
  )
    bad("it sets a setting other than the approval line and the data fingerprint");
  if (
    statements[0] !== "SET LOCAL lock_timeout = '5s'" ||
    statements[1] !== "SET LOCAL statement_timeout = '60s'" ||
    statements[2] !== EMPTY_APPROVAL ||
    !statements[3]?.startsWith("DO $guard$BEGIN IF ")
  )
    bad("the approval line and the guard must come before anything else");
  const guard = statements[3] ?? "";
  for (const [what, check] of [
    [
      "operator approval",
      `IF current_setting('${APPROVAL}', true) IS DISTINCT FROM '${phrase}' THEN RAISE EXCEPTION '${name}_NOT_APPROVED`,
    ],
    [
      "database identity",
      `IF (SELECT system_identifier::text FROM pg_control_system()) IS DISTINCT FROM '${SYSTEM_ID}' THEN RAISE EXCEPTION '${name}_WRONG_DATABASE`,
    ],
    [
      "database name",
      `IF current_database() IS DISTINCT FROM 'postgres' THEN RAISE EXCEPTION '${name}_WRONG_DATABASE`,
    ],
    [
      "migration history",
      `IF (SELECT max(version) FROM supabase_migrations.schema_migrations) IS DISTINCT FROM '${latest}' THEN RAISE EXCEPTION`,
    ],
  ])
    if (!guard.includes(check)) bad(`the ${what} guard is missing or weakened`);
  return problems;
}

/** Static checks of the release's SQL. `repo` is { files, text(path) }. Runs none of it. */
export function sqlProblems(repo) {
  const problems = fileProblems(repo);
  let expected;
  try {
    expected = JSON.parse(repo.text(EXPECTED_SQL));
  } catch {
    expected = null;
  }
  if (!expected) return [...problems, `${EXPECTED_SQL} cannot be read`];
  const check = (path, more) => {
    const text = repo.text(path);
    if (text === null) return;
    let statements;
    try {
      statements = sqlStatements(text);
    } catch (err) {
      problems.push(`${path} cannot be parsed: ${err.message}`);
      return;
    }
    problems.push(...statementProblems(path, statements, expected[path]), ...more(statements));
  };
  for (const v of PENDING) {
    for (const path of [migrationPath(v), rollbackPath(v)])
      check(path, (statements) =>
        statements.some((s) => s.includes(APPROVAL) || s.includes("set_config"))
          ? [`${path} sets or reads a gate approval or setting`]
          : [],
      );
    for (const kind of KINDS) check(gatePath(kind, v), (s) => guardProblems(kind, v, s));
  }
  return problems;
}

/**
 * Runs the commit's generator on the commit's migrations in a temporary folder: every committed
 * gate must be byte for byte what it writes (for production: no other system identifier).
 */
export function gateProblems(repo) {
  const dir = mkdtempSync(join(tmpdir(), "release-gates-"));
  try {
    const inputs = [GENERATOR, ...PENDING.flatMap((v) => [migrationPath(v), rollbackPath(v)])];
    for (const path of inputs) {
      const text = repo.text(path);
      if (text === null) return [`${path} is missing: the gates cannot be regenerated`];
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const out = join(dir, "out");
    mkdirSync(out);
    const problems = [];
    for (const v of PENDING) {
      const run = spawnSync(process.execPath, [join(dir, GENERATOR), v, "--out", out], {
        encoding: "utf8",
        timeout: 60_000,
      });
      if (run.status !== 0) {
        problems.push(`the gate generator fails for ${v}`);
        continue;
      }
      for (const kind of KINDS) {
        const written = readFileSync(join(out, `gate-outbound-${kind}-${v}.sql`), "utf8");
        if (written !== repo.text(gatePath(kind, v)))
          problems.push(`${gatePath(kind, v)} is not what the generator writes (stale or edited)`);
      }
    }
    return problems;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "write") {
    console.error("usage: release-sql.mjs write   (then review the diff of release-sql.json)");
    process.exit(2);
  }
  const list = Object.fromEntries(
    SQL_FILES.map((path) => [
      path,
      sqlStatements(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).map(documented),
    ]),
  );
  writeFileSync(EXPECTED_SQL, `${JSON.stringify(list, null, 2)}\n`);
  console.log(`${EXPECTED_SQL} rewritten. Review its diff before committing it.`);
}
