/**
 * The two fallback Workers as source: exactly the reviewed files, importing exactly what was
 * reviewed. Parsed, never run (release-fallback-probe.mjs runs them). Part of
 * release-preflight.mjs.
 */
import { createHash } from "node:crypto";
import ts from "typescript";

const S1 = "fallback/safe-mode";
const S0 = "fallback/stub";
const ENTRY = `${S1}/safe-mode-entry.mjs`;
const STUB = `${S0}/worker.mjs`;

/** Every file a fallback may have, with what it imports and the hash of its parsed code. */
export const FALLBACK_CODE = {
  [ENTRY]: {
    imports: ["./safe-mode-guard.mjs", "./index.mjs", "./safe-mode-policy.mjs"],
    hash: "545648fbb4fe8b12069d325b",
  },
  [`${S1}/safe-mode-guard.mjs`]: {
    imports: ["./safe-mode-policy.mjs"],
    hash: "15596636631df282c621e852",
  },
  [`${S1}/safe-mode-policy.mjs`]: { imports: [], hash: "0fe65e0bc2963f562c49242f" },
  [STUB]: { imports: [], hash: "37d8edec46298d513bb4f50d" },
};
/** The only names the stub may refer to: nothing that reaches a network, a database or env. */
const STUB_NAMES = [
  "Response",
  "refuse",
  "Refusing",
  "CallSessionDurableObject",
  "VobizCallSessionDurableObject",
];

const parse = (path, text) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
export const moduleHash = (path, text) => {
  const printed = ts.createPrinter({ removeComments: true }).printFile(parse(path, text));
  return createHash("sha256")
    .update(printed.replace(/\s+/g, " ").trim())
    .digest("hex")
    .slice(0, 24);
};
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function codeProblems(repo, path, { imports, hash }) {
  const text = repo.text(path);
  if (text === null) return [`${path} is missing`];
  const sf = parse(path, text);
  const problems = [];
  const bad = (why) => problems.push(`${path}: ${why}`);
  const found = [];
  walk(sf, (n) => {
    if (ts.isImportDeclaration(n)) found.push(n.moduleSpecifier.text);
    if (ts.isExportDeclaration(n) && n.moduleSpecifier) bad("it re-exports another module");
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword)
      bad("it imports at run time");
    if (ts.isIdentifier(n) && /^(require|eval|Function|importScripts)$/.test(n.text))
      bad(`it uses ${n.text}`);
    if (path === STUB && ts.isIdentifier(n)) {
      const p = n.parent;
      const key =
        (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === n
          ? true
          : ts.isPropertyAccessExpression(p) && p.name === n;
      if (!key && !STUB_NAMES.includes(n.text)) bad(`the stub refers to ${n.text}`);
    }
    // The release application is only ever handed to the allowlist.
    if (path === ENTRY && ts.isIdentifier(n) && n.text === "app") {
      const p = n.parent;
      const imported = ts.isImportClause(p);
      const wrapped =
        ts.isCallExpression(p) &&
        p.expression.getText() === "createSafeWorker" &&
        p.arguments[0] === n &&
        ts.isExportAssignment(p.parent);
      if (!imported && !wrapped) bad("the application is used outside the safe-mode wrapper");
    }
  });
  if (found.join() !== imports.join())
    bad(`it must import exactly: ${imports.join(", ") || "nothing"}`);
  if (moduleHash(path, text) !== hash) bad("it is not the reviewed fallback code");
  return problems;
}

/** The S0 stub's configuration must keep the release's name and Durable Objects, and add nothing. */
function stubConfigProblems(repo) {
  const read = (path) => {
    try {
      return JSON.parse(repo.text(path));
    } catch {
      return null;
    }
  };
  const release = read("wrangler.json");
  const stub = read(`${S0}/wrangler.json`);
  if (!release || !stub) return ["the stub or release Worker configuration cannot be read"];
  const keys = ["compatibility_date", "durable_objects", "keep_vars", "main", "migrations", "name"];
  const problems = [];
  if (Object.keys(stub).sort().join() !== keys.join())
    problems.push(`the stub configuration must hold exactly: ${keys.join(", ")}`);
  for (const key of ["name", "compatibility_date", "durable_objects", "migrations"])
    if (JSON.stringify(stub[key]) !== JSON.stringify(release[key]))
      problems.push(`the stub's ${key} differs from the release's`);
  if (stub.keep_vars !== true || stub.main !== "worker.mjs")
    problems.push("the stub must keep the Worker's variables and run worker.mjs");
  if (release.name !== "klyro") problems.push(`the release Worker is not "klyro"`);
  return problems;
}

/** `repo` is { files, text(path) }. */
export function fallbackSourceProblems(repo) {
  const allowed = [...Object.keys(FALLBACK_CODE), `${S0}/wrangler.json`];
  return [
    ...repo.files
      .filter((f) => f.startsWith("fallback/") && !allowed.includes(f) && !/\.test\.mjs$/.test(f))
      .map((f) => `unexpected fallback file: ${f}`),
    ...Object.entries(FALLBACK_CODE).flatMap(([path, rule]) => codeProblems(repo, path, rule)),
    ...stubConfigProblems(repo),
  ];
}
