#!/usr/bin/env node
/**
 * Starts a built Worker in the Cloudflare Workers runtime (workerd) on this machine and refuses
 * it if it does not start. A build can typecheck, bundle and pass every test and still be refused
 * by the runtime (a text constant among the entry's exports did exactly that). Part of
 * release-preflight.mjs.
 *
 *   node scripts/ops/worker-startup-smoke.mjs [built folder] [its wrangler file] [status of /auth]
 *
 * It runs the folder's real files under its wrangler file's entry, compatibility settings and
 * Durable Object classes, and:
 *   1. starts the Worker (import and export errors, top-level errors, work not allowed there);
 *   2. loads every module in the folder, including those imported only on demand, and checks the
 *      entry has fetch and scheduled handlers and exports every Durable Object class;
 *   3. asks for the sign-in page and reaches each Durable Object once.
 *
 * Nothing leaves the machine: every request a Worker makes goes to a local Worker that records it
 * (and any such request is a refusal). Settings and secrets are placeholders. The cron handler is
 * never run. docs/production-deployment-runbook.md says what this does not prove.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** The pinned runtime, and what its `--version` prints. */
export const WORKERD = "1.20261123.1";
const REPORTS = "workerd 2026-11-23";
const PROBE = "__startup_smoke__.mjs";

/** The pinned runtime among this project's dependencies or in npm's download cache, or null. */
export function findWorkerd(root = ".", env = process.env) {
  const os = { win32: "windows", darwin: "darwin", linux: "linux" }[process.platform];
  const platform = `workerd-${os}-${process.arch === "arm64" ? "arm64" : "64"}`;
  const cache =
    env.npm_config_cache ??
    (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "npm-cache") : join(homedir(), ".npm"));
  const npx = join(cache, "_npx");
  const folders = [
    join(root, "node_modules"),
    ...(existsSync(npx) ? readdirSync(npx).map((d) => join(npx, d, "node_modules")) : []),
  ];
  for (const folder of folders) {
    const home = join(folder, "@cloudflare", platform);
    const binary = join(home, "bin", process.platform === "win32" ? "workerd.exe" : "workerd");
    try {
      if (
        existsSync(binary) &&
        JSON.parse(readFileSync(join(home, "package.json"), "utf8")).version === WORKERD
      )
        return binary;
    } catch {
      // An unreadable copy is not the pinned runtime.
    }
  }
  return null;
}

/** Runs the runtime with nothing of this machine's settings or secrets. */
export const runWorkerd = (binary, args, cwd) =>
  spawnSync(binary, args, {
    cwd,
    encoding: "utf8",
    timeout: 90_000,
    maxBuffer: 1 << 26,
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(path|systemroot|windir|temp|tmp|tmpdir)$/i.test(name),
      ),
    ),
  });

const q = JSON.stringify;
const list = (items) => `[${items.join(", ")}]`;

/** Loads every module; the entry must have its handlers and Durable Object classes. */
const graphProbe = (modules, main, classes) => `
export default { async test() {
  const failed = [];
  for (const name of ${q(modules)})
    await import("./" + name).catch((e) => failed.push(name + ": " + e));
  const entry = await import("./" + ${q(main)}).catch(() => ({}));
  for (const handler of ["fetch", "scheduled"])
    if (typeof entry.default?.[handler] !== "function")
      failed.push("the entry has no " + handler + " handler");
  for (const name of ${q(classes)})
    if (typeof entry[name] !== "function")
      failed.push("the entry does not export the Durable Object class " + name);
  for (const f of failed) console.log("SMOKE_FAIL " + f);
  if (failed.length) throw new Error("module graph");
  console.log("SMOKE_PASS graph");
} };`;

/** One page request through the real entry, and one request to each Durable Object. */
const httpProbe = (bindings, expect) => `
export default { async test(controller, env) {
  const fail = (why) => { console.log("SMOKE_FAIL " + why); throw new Error(why); };
  const page = await env.APP.fetch("https://smoke.invalid/auth");
  await page.arrayBuffer();
  if (page.status !== ${Number(expect)})
    fail("GET /auth answered " + page.status + ", expected ${Number(expect)}");
  for (const name of ${q(bindings)}) {
    const object = env[name].get(env[name].idFromName("smoke"));
    const answer = await object.fetch("https://smoke.invalid/").catch((e) => fail(name + ": " + e));
    await answer.arrayBuffer();
  }
  console.log("SMOKE_PASS http");
} };`;

/** Where every request a Worker makes ends up. */
const BLOCKED = `export default { fetch(request) {
  console.log("SMOKE_OUTBOUND " + request.url.split("?")[0]);
  return new Response("blocked", { status: 599 });
} };`;
const NO_ASSETS = `export default { fetch: () => new Response("no asset", { status: 404 }) };`;

function configuration(wrangler, modules) {
  const date = q(wrangler.compatibility_date);
  const flags = list((wrangler.compatibility_flags ?? []).map((f) => q(f)));
  const objects = wrangler.durable_objects?.bindings ?? [];
  const module = (name, file) => `(name = ${q(name)}, esModule = embed ${q(file)})`;
  const appModules = modules.map((m) => module(m, `app/${m}`));
  const vars = ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", ...(wrangler.secrets?.required ?? [])]
    .filter((name, i, all) => all.indexOf(name) === i)
    .map((name) => {
      const value = name.endsWith("_URL")
        ? "https://database.invalid"
        : "startup-smoke-placeholder";
      return `(name = ${q(name)}, text = ${q(value)})`;
    });
  const assets = wrangler.assets?.binding
    ? [`(name = ${q(wrangler.assets.binding)}, service = "assets")`]
    : [];
  const worker = (parts) =>
    `(compatibilityDate = ${date}, compatibilityFlags = ${flags}, ${parts})`;
  const service = (name, parts) => `(name = ${q(name)}, worker = ${worker(parts)})`;
  const offline = `globalOutbound = "internet"`;
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = ${list([
    service(
      "app",
      [
        `modules = ${list(appModules)}`,
        `bindings = ${list([
          ...vars,
          ...assets,
          ...objects.map(
            (o) => `(name = ${q(o.name)}, durableObjectNamespace = ${q(o.class_name)})`,
          ),
        ])}`,
        `durableObjectNamespaces = ${list(
          objects.map(
            (o) =>
              `(className = ${q(o.class_name)}, uniqueKey = ${q(`smoke-${o.class_name}`)}, enableSql = true)`,
          ),
        )}`,
        `durableObjectStorage = (inMemory = void)`,
        offline,
      ].join(", "),
    ),
    service(
      "graph",
      [
        `modules = ${list([module(PROBE, "graph.mjs"), ...appModules])}`,
        `bindings = ${list(vars)}`,
        offline,
      ].join(", "),
    ),
    service(
      "http",
      [
        `modules = ${list([module(PROBE, "http.mjs")])}`,
        `bindings = ${list([
          `(name = "APP", service = "app")`,
          ...objects.map(
            (o) =>
              `(name = ${q(o.name)}, durableObjectNamespace = (className = ${q(o.class_name)}, serviceName = "app"))`,
          ),
        ])}`,
        offline,
      ].join(", "),
    ),
    service("assets", [`modules = ${list([module(PROBE, "assets.mjs")])}`, offline].join(", ")),
    // Named "internet" so that it also replaces the runtime's own route to the network.
    service("internet", `modules = ${list([module(PROBE, "blocked.mjs")])}`),
  ])});
`;
}

function smokeOnce(dir, config, expect, binary, run) {
  let wrangler;
  try {
    wrangler = JSON.parse(readFileSync(join(dir, config), "utf8"));
  } catch {
    return [`${config} cannot be read`];
  }
  const modules = readdirSync(dir, { recursive: true })
    .map((f) => String(f).replaceAll("\\", "/"))
    .filter((f) => /\.(mjs|js)$/.test(f) && !f.split("/").includes("node_modules"))
    .sort();
  const main = wrangler.main;
  if (!modules.includes(main)) return [`its entry ${main} is not in the build`];
  const objects = wrangler.durable_objects?.bindings ?? [];

  const temp = mkdtempSync(join(tmpdir(), "startup-smoke-"));
  try {
    for (const m of modules) {
      mkdirSync(dirname(join(temp, "app", m)), { recursive: true });
      copyFileSync(join(dir, m), join(temp, "app", m));
    }
    const write = (name, text) => writeFileSync(join(temp, name), text);
    write(
      "graph.mjs",
      graphProbe(
        modules,
        main,
        objects.map((o) => o.class_name),
      ),
    );
    write(
      "http.mjs",
      httpProbe(
        objects.map((o) => o.name),
        expect,
      ),
    );
    write("assets.mjs", NO_ASSETS);
    write("blocked.mjs", BLOCKED);
    // The entry first: the runtime starts a Worker from its first module.
    write("config.capnp", configuration(wrangler, [main, ...modules.filter((m) => m !== main)]));
    const r = run(binary, ["test", "config.capnp"], temp);
    const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    const lines = output.split(/\r?\n/);
    const problems = [];
    const reached = lines.flatMap((l) => /SMOKE_OUTBOUND (\S+)/.exec(l)?.[1] ?? []);
    if (reached.length)
      problems.push(`the Worker tried to reach the network: ${[...new Set(reached)].join(", ")}`);
    const said = lines.filter((l) =>
      /Uncaught|SMOKE_FAIL|No such module|imported from|Durable Object class|no such actor/.test(l),
    );
    const passed = ["graph", "http"].every((p) => lines.includes(`SMOKE_PASS ${p}`));
    if (r.status !== 0 || !passed || said.length) {
      const why = said.length ? said : lines.filter(Boolean).slice(-4);
      problems.push(
        `the Worker does not start (runtime exit ${r.status ?? r.error?.message ?? "none"}): ${[
          ...new Set(why.map((l) => l.trim().slice(0, 300))),
        ]
          .slice(0, 8)
          .join(" | ")}`,
      );
    }
    return problems;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The runtime must refuse a Worker known to be broken, or its "yes" means nothing. */
function refusesBroken(binary, run) {
  const dir = mkdtempSync(join(tmpdir(), "startup-canary-"));
  try {
    writeFileSync(
      join(dir, "wrangler.json"),
      q({ main: "index.mjs", compatibility_date: "2026-09-16" }),
    );
    writeFileSync(
      join(dir, "index.mjs"),
      `export default { fetch: () => new Response(), scheduled() {} };
export const CANARY = "text";`,
    );
    return smokeOnce(dir, "wrangler.json", 200, binary, run).some((p) =>
      p.includes("Incorrect type for map entry 'CANARY'"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why the Worker built into `dir` cannot be shown to start. Empty: it starts. */
export function startupProblems(
  dir,
  {
    config = "wrangler.json",
    expect = 200,
    root = ".",
    binary = findWorkerd(root),
    run = runWorkerd,
  } = {},
) {
  const what = `startup of ${dir.replaceAll("\\", "/")}/${config}`;
  const refuse = (why) => [`${what}: ${why}`];
  if (!binary)
    return refuse(
      `workerd ${WORKERD} is not available, so the Worker cannot be started. Fetch it once with \`npx -y workerd@${WORKERD} --version\``,
    );
  const version = run(binary, ["--version"], tmpdir());
  if (version.status !== 0 || version.stdout?.trim() !== REPORTS)
    return refuse(`${binary} is not the pinned runtime (${REPORTS})`);
  if (!refusesBroken(binary, run))
    return refuse("the local runtime did not refuse a broken Worker, so it proves nothing");
  return smokeOnce(dir, config, expect, binary, run).map((p) => `${what}: ${p}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir = ".output/server", config = "wrangler.json", expect = "200"] = process.argv.slice(2);
  const problems = startupProblems(dir, { config, expect: Number(expect) });
  for (const p of problems) console.error(`REFUSED: ${p}`);
  if (problems.length) process.exit(1);
  console.log(`The Worker in ${dir} (${config}) starts.`);
}
