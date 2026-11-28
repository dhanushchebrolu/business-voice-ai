import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { masterAgentSpec } from "./sarvam-master-agent-spec.server.ts";
import { CLICKAI_TOOL_NAMES } from "./sarvam-agent-tools-spec.ts";

/** The master agent's specification. Pure: no Sarvam call is made. */

const spec = masterAgentSpec("https://clickai.in");

const PACKAGE = "docs/sarvam-master-agent-package.json";
const SOURCE = "src/lib/sarvam-master-agent-spec.server.ts";
const REGENERATE = "node --experimental-strip-types scripts/print-master-agent-package.mjs --write";
const packageText = readFileSync(new URL(`../../${PACKAGE}`, import.meta.url), "utf8");

/** The drift guard: fails, naming both sides and the fix, unless the package is the source's output. */
function assertPackageCurrent(text: string, source: object) {
  const file = JSON.parse(text) as Record<string, unknown>;
  const expected = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  const differs = Object.keys({ ...expected, ...file }).filter(
    (key) => !isDeepStrictEqual(file[key], expected[key]),
  );
  assert.ok(
    differs.length === 0,
    `${PACKAGE} is out of sync with its source ${SOURCE} (differs in: ${differs.join(", ")}). ` +
      `Do not edit the JSON by hand; regenerate it with: ${REGENERATE}`,
  );
}

describe("master agent package drift guard", () => {
  test("the committed package matches the source", () => {
    assertPackageCurrent(packageText, spec);
  });

  // The mismatching cases build their own current package, so a stale file fails only the test above.
  const current = JSON.stringify(spec);
  const outOfSync = (key: string) => (error: Error) =>
    [PACKAGE, SOURCE, REGENERATE, `differs in: ${key})`].every((s) => error.message.includes(s));

  test("a source that moved ahead of the package fails", () => {
    const instructions = { ...spec.instructions, text: `${spec.instructions.text}\nNew rule.` };
    assert.throws(
      () => assertPackageCurrent(current, { ...spec, instructions }),
      outOfSync("instructions"),
    );
  });

  test("a hand-edited package fails", () => {
    const file = JSON.parse(current) as typeof spec;
    file.instructions.matchesCommittedVersion = !file.instructions.matchesCommittedVersion;
    assert.throws(
      () => assertPackageCurrent(JSON.stringify(file), spec),
      outOfSync("instructions"),
    );
    const extra = JSON.stringify({ ...JSON.parse(current), note: "added by hand" });
    assert.throws(() => assertPackageCurrent(extra, spec), outOfSync("note"));
  });
});

describe("universal master agent specification", () => {
  test("the instructions are the Sarvam-safe text, the same for every base URL", () => {
    assert.doesNotMatch(spec.instructions.text, /Reply in the language the person is speaking/);
    assert.match(spec.instructions.text, /## Guardrails/);
    assert.equal(
      masterAgentSpec("https://other.example").instructions.sha256,
      spec.instructions.sha256,
    );
  });

  test("every variable the instructions, opening line, tools and goal use is declared", () => {
    const declared = new Set([...spec.inputVariables, ...spec.outputVariables].map((v) => v.name));
    const used = new Set<string>([spec.conversation.callGoal.variable]);
    for (const m of `${spec.instructions.text} ${spec.openingLine}`.matchAll(
      /\{\{\s*(\w+)\s*\}\}/g,
    ))
      used.add(m[1]!);
    for (const t of spec.tools) {
      const c = t.connectorConfig as {
        body: { type: string; value?: { variable_name: string } }[];
        save_to_variables?: { variable_name: string }[];
      };
      for (const b of c.body) if (b.type === "agent_variable") used.add(b.value!.variable_name);
      for (const s of c.save_to_variables ?? []) used.add(s.variable_name);
    }
    assert.deepEqual(
      [...used].filter((v) => !declared.has(v)),
      [],
    );
    assert.equal(declared.size, spec.inputVariables.length + spec.outputVariables.length);
  });

  test("six tools, none carrying a credential or a customer's agent_ref", () => {
    assert.deepEqual(
      spec.tools.map((t) => t.name),
      [...CLICKAI_TOOL_NAMES],
    );
    assert.doesNotMatch(JSON.stringify(spec.tools), /"auth"|secret_id|agent_ref/);
  });

  test("nothing a clone inherits belongs to a customer", () => {
    for (const v of spec.inputVariables)
      assert.equal(v.defaultValue, v.name === "context_status" ? "unavailable" : "", v.name);
    const text = JSON.stringify(spec);
    assert.doesNotMatch(text, /Smile|cai_sv_|Bearer [A-Za-z0-9._-]{12}/i);
    assert.doesNotMatch(text, /\+\d{8,}|\b\d{10,}\b/, "no phone number");
    assert.doesNotMatch(text, /[a-z0-9._+-]+@[a-z0-9-]+\.[a-z]{2,}/i, "no e-mail address");
    // The voice is the only identifier: no organisation, agent or credential row.
    assert.deepEqual(text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g), [
      spec.voiceAndLanguages.text_to_speech_config.internal_id,
    ]);
  });
});
