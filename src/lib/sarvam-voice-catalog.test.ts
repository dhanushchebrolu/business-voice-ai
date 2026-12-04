import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  NO_SWITCH_TOOL_TARGET,
  SARVAM_LANGUAGES,
  SARVAM_LANGUAGES_NOT_OFFERED,
  SARVAM_LANGUAGE_NAMES,
  defaultVoiceLanguageSettings,
  remediatedVoiceLanguageSettings,
  voiceLanguageMismatches,
  SARVAM_VOICE_CATALOG,
  findSarvamVoice,
  sarvamAgentConfigPatch,
  validateVoiceLanguageSettings,
  voicesForLanguages,
} from "./sarvam-voice-catalog.ts";

// Real catalog entries (snapshot 2026-11-14).
const SIMRAN_HINGLISH_V4 = "01a0cf17-12bd-7de3-9df0-f607db604d52";
const SIMRAN_V31 = "01a0cf16-5db4-7924-a37d-8f3bb1234d7c";
const KAVITHA_TELUGU_V4 = "01a0cf16-897b-76f8-8de9-34f27e861df6";

const base = {
  defaultLanguage: "Telugu",
  allowedLanguages: [] as string[],
  autoLanguageSwitch: true,
  voiceInternalId: KAVITHA_TELUGU_V4,
};

describe("Sarvam language list", () => {
  test("is 11 Indian languages plus English, including Assamese", () => {
    assert.equal(SARVAM_LANGUAGE_NAMES.length, 12);
    assert.ok(SARVAM_LANGUAGE_NAMES.includes("Assamese"));
    assert.ok(SARVAM_LANGUAGE_NAMES.includes("English"));
  });

  test("the migration's language whitelist matches the code list exactly", () => {
    const sql = readFileSync(
      new URL(
        "../../supabase/migrations/20261114090000_agent_voice_language_settings.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const listed = [...sql.matchAll(/'([A-Z][a-z]+)'/g)].map((m) => m[1]);
    for (const name of SARVAM_LANGUAGE_NAMES)
      assert.ok(listed.includes(name), `${name} missing in SQL`);
  });
});

describe("voice catalog snapshot", () => {
  test("has v4 voices covering every language, and no v3.1 voice covers Assamese", () => {
    for (const l of SARVAM_LANGUAGE_NAMES) assert.ok(voicesForLanguages([l]).length > 0, l);
    assert.ok(
      SARVAM_VOICE_CATALOG.filter((v) => v.model === "v3.1").every(
        (v) => !v.languages.includes("Assamese"),
      ),
    );
  });

  test("voicesForLanguages returns only v4 voices, native speakers first", () => {
    const list = voicesForLanguages(["Telugu", "English", "Hindi"]);
    assert.ok(list.every((v) => v.model === "v4"));
    assert.ok(list[0]!.nativeLanguages.includes("Telugu"));
  });
});

describe("validateVoiceLanguageSettings", () => {
  test("always adds English and Hindi after the default, without duplicates", () => {
    const s = validateVoiceLanguageSettings({ ...base, allowedLanguages: ["Hindi", "Tamil"] });
    assert.deepEqual(s.allowedLanguages, ["Telugu", "English", "Hindi", "Tamil"]);
  });

  test("any number of regional languages is allowed (no cap since 2026-12-04)", () => {
    const s = validateVoiceLanguageSettings({
      ...base,
      allowedLanguages: ["Tamil", "Kannada", "Odia", "Assamese"],
    });
    assert.deepEqual(s.allowedLanguages, [
      "Telugu",
      "English",
      "Hindi",
      "Tamil",
      "Kannada",
      "Odia",
      "Assamese",
    ]);
  });

  test("rejects unknown languages, unknown voices and legacy v3.1 voices", () => {
    assert.throws(
      () => validateVoiceLanguageSettings({ ...base, defaultLanguage: "Urdu" }),
      /Not a supported language: Urdu/,
    );
    assert.throws(
      () => validateVoiceLanguageSettings({ ...base, allowedLanguages: ["Sanskrit"] }),
      /Unsupported language\(s\): Sanskrit: Sarvam's agent editor refuses Sanskrit/,
    );
    assert.throws(
      () => validateVoiceLanguageSettings({ ...base, voiceInternalId: "nope" }),
      /not in the Sarvam/,
    );
    assert.throws(
      () => validateVoiceLanguageSettings({ ...base, voiceInternalId: SIMRAN_V31 }),
      /legacy v3\.1 voice/,
    );
  });

  test("warns when the voice is not native in the default language", () => {
    const s = validateVoiceLanguageSettings({ ...base, voiceInternalId: SIMRAN_HINGLISH_V4 });
    assert.ok(s.warnings.some((w) => w.includes("native Telugu speaker")));
    const native = validateVoiceLanguageSettings(base);
    assert.equal(native.warnings.length, 0);
  });

  test("warns that the switch tool cannot target Assamese", () => {
    const s = validateVoiceLanguageSettings({ ...base, allowedLanguages: ["Assamese"] });
    assert.ok(s.warnings.some((w) => w.includes("cannot switch into Assamese")));
  });
});

describe("sarvamAgentConfigPatch", () => {
  test("auto-switch on: every allowed language is supported and identified", () => {
    const s = validateVoiceLanguageSettings({ ...base, allowedLanguages: ["Tamil"] });
    const p = sarvamAgentConfigPatch(s);
    assert.equal(p.language_config.initial_language_name, "Telugu");
    assert.deepEqual(p.language_config.supported_languages, [
      "Telugu",
      "English",
      "Hindi",
      "Tamil",
    ]);
    assert.equal(p.language_config.enable_language_identification, true);
    assert.equal(p.text_to_speech_config.internal_id, KAVITHA_TELUGU_V4);
    assert.ok(findSarvamVoice(p.text_to_speech_config.internal_id));
  });

  test("auto-switch off: the agent knows only its default language", () => {
    const s = validateVoiceLanguageSettings({ ...base, autoLanguageSwitch: false });
    const p = sarvamAgentConfigPatch(s);
    assert.deepEqual(p.language_config.supported_languages, ["Telugu"]);
    assert.equal(p.language_config.enable_language_identification, false);
    assert.equal(p.llm_config.agent_config.enable_lid, false);
    assert.deepEqual(p.tool_runner_parameters.parameters.change_output_language.allowed_languages, [
      "Telugu",
    ]);
  });

  test("the language-switch tool and LID flag follow the languages; Assamese is no switch target", () => {
    const s = validateVoiceLanguageSettings({
      defaultLanguage: "English",
      allowedLanguages: ["Assamese"],
      autoLanguageSwitch: true,
      voiceInternalId: SIMRAN_HINGLISH_V4,
    });
    const p = sarvamAgentConfigPatch(s);
    assert.equal(p.llm_config.agent_config.enable_lid, true);
    assert.deepEqual(p.llm_config.agent_config.supported_languages, [
      "English",
      "Hindi",
      "Assamese",
    ]);
    assert.deepEqual(p.tool_runner_parameters.parameters.change_output_language.allowed_languages, [
      "English",
      "Hindi",
    ]);
  });

  test("English + Hindi with switching on equals what master v2 holds (read back 2026-12-03)", () => {
    const p = sarvamAgentConfigPatch(
      validateVoiceLanguageSettings({
        defaultLanguage: "English",
        allowedLanguages: ["English", "Hindi"],
        autoLanguageSwitch: true,
        voiceInternalId: SIMRAN_HINGLISH_V4,
      }),
    );
    assert.deepEqual(p, {
      language_config: {
        initial_language_name: "English",
        supported_languages: ["English", "Hindi"],
        lid_supported_languages: ["English", "Hindi"],
        enable_language_identification: true,
      },
      llm_config: { agent_config: { supported_languages: ["English", "Hindi"], enable_lid: true } },
      tool_runner_parameters: {
        parameters: { change_output_language: { allowed_languages: ["English", "Hindi"] } },
      },
      text_to_speech_config: { config_version: "2.0", internal_id: SIMRAN_HINGLISH_V4 },
    });
  });
});

describe("defaults (Phase 4A)", () => {
  test("default language follows the customer's main language code, English when unknown", async () => {
    const { sarvamLanguageFromCode, suggestVoiceLanguageDefaults } =
      await import("./sarvam-voice-catalog.ts");
    assert.equal(sarvamLanguageFromCode("te-IN"), "Telugu");
    assert.equal(sarvamLanguageFromCode("or-IN"), "Odia");
    assert.equal(sarvamLanguageFromCode("xx-YY"), null);
    assert.equal(suggestVoiceLanguageDefaults(null).defaultLanguage, "English");
    const te = suggestVoiceLanguageDefaults("te-IN");
    assert.equal(te.defaultLanguage, "Telugu");
    // The suggestion must itself pass validation.
    const v = validateVoiceLanguageSettings({
      defaultLanguage: te.defaultLanguage,
      allowedLanguages: [],
      autoLanguageSwitch: true,
      voiceInternalId: te.voiceInternalId!,
    });
    assert.ok(v.voice.nativeLanguages.includes("Telugu"));
  });

  test("English suggests the master agent's support voice, not the first voice alphabetically", async () => {
    const { suggestVoiceLanguageDefaults, MASTER_AGENT_VOICE_ID, findSarvamVoice } =
      await import("./sarvam-voice-catalog.ts");
    assert.equal(suggestVoiceLanguageDefaults("en-IN").voiceInternalId, MASTER_AGENT_VOICE_ID);
    assert.equal(suggestVoiceLanguageDefaults(null).voiceInternalId, MASTER_AGENT_VOICE_ID);
    const hi = findSarvamVoice(suggestVoiceLanguageDefaults("hi-IN").voiceInternalId!)!;
    assert.ok(hi.nativeLanguages.includes("Hindi"));
    assert.doesNotMatch(hi.name, /kids|storyteller/i);
  });
});

describe("platform-wide language catalogue (2026-12-04)", () => {
  const ALL = [
    "English",
    "Hindi",
    "Bengali",
    "Tamil",
    "Telugu",
    "Gujarati",
    "Kannada",
    "Malayalam",
    "Marathi",
    "Punjabi",
    "Odia",
    "Assamese",
  ];

  test("every offered language is recognised, spoken and auto-detected; only Assamese has no switch-tool target", () => {
    assert.deepEqual([...SARVAM_LANGUAGE_NAMES], ALL);
    for (const l of SARVAM_LANGUAGES) {
      assert.equal(l.speechRecognition, true, l.name);
      assert.equal(l.speechGeneration, true, l.name);
      assert.equal(l.autoDetect, true, l.name);
    }
    assert.deepEqual([...NO_SWITCH_TOOL_TARGET], ["Assamese"]);
  });

  test("languages Sarvam accepts but ClickAI does not offer are documented and refused by name", () => {
    assert.deepEqual(Object.keys(SARVAM_LANGUAGES_NOT_OFFERED).sort(), ["Konkani", "Sanskrit"]);
    assert.throws(
      () => validateVoiceLanguageSettings({ ...base, allowedLanguages: ["Konkani"] }),
      /Konkani: .*Voice Agents does not list it/,
    );
    assert.throws(
      () => validateVoiceLanguageSettings({ ...base, defaultLanguage: "Konkani" }),
      /Not a supported language: Konkani: /,
    );
  });

  test("a new customer gets every language, detection and switching on, and a voice that speaks them all", () => {
    for (const code of [null, "en-IN", "hi-IN", "te-IN", "as-IN"]) {
      const d = defaultVoiceLanguageSettings(code);
      const v = validateVoiceLanguageSettings(d);
      assert.equal(v.autoLanguageSwitch, true);
      assert.deepEqual([...v.allowedLanguages].sort(), [...ALL].sort(), String(code));
      assert.equal(v.allowedLanguages[0], v.defaultLanguage);
      assert.ok(
        ALL.every((l) => v.voice.languages.includes(l)),
        v.voice.name,
      );
      assert.equal(v.voice.model, "v4");
    }
    assert.equal(defaultVoiceLanguageSettings("te-IN").defaultLanguage, "Telugu");
    assert.ok(
      findSarvamVoice(
        defaultVoiceLanguageSettings("te-IN").voiceInternalId,
      )!.nativeLanguages.includes("Telugu"),
    );
    assert.equal(defaultVoiceLanguageSettings(null).voiceInternalId, SIMRAN_HINGLISH_V4);
  });

  test("the defaults' Sarvam config: all twelve understood and detected, the eleven switch targets", () => {
    const p = sarvamAgentConfigPatch(
      validateVoiceLanguageSettings(defaultVoiceLanguageSettings("en-IN")),
    );
    assert.deepEqual([...p.language_config.supported_languages].sort(), [...ALL].sort());
    assert.deepEqual([...p.language_config.lid_supported_languages].sort(), [...ALL].sort());
    assert.equal(p.language_config.enable_language_identification, true);
    assert.deepEqual([...p.llm_config.agent_config.supported_languages].sort(), [...ALL].sort());
    assert.equal(p.llm_config.agent_config.enable_lid, true);
    const targets = p.tool_runner_parameters.parameters.change_output_language.allowed_languages;
    assert.deepEqual([...targets].sort(), ALL.filter((l) => l !== "Assamese").sort());
  });

  test("voiceLanguageMismatches: names each drifted field; list order does not matter", () => {
    const p = sarvamAgentConfigPatch(
      validateVoiceLanguageSettings(defaultVoiceLanguageSettings("en-IN")),
    );
    assert.deepEqual(voiceLanguageMismatches(JSON.parse(JSON.stringify(p)), p), []);
    const reordered = JSON.parse(JSON.stringify(p));
    reordered.language_config.supported_languages.reverse();
    assert.deepEqual(voiceLanguageMismatches(reordered, p), []);
    const master = {
      language_config: {
        initial_language_name: "English",
        supported_languages: ["English", "Hindi"],
        lid_supported_languages: ["English", "Hindi"],
        enable_language_identification: true,
      },
      llm_config: { agent_config: { supported_languages: ["English", "Hindi"], enable_lid: true } },
      tool_runner_parameters: {
        parameters: { change_output_language: { allowed_languages: ["English", "Hindi"] } },
      },
      text_to_speech_config: { internal_id: SIMRAN_HINGLISH_V4 },
    };
    assert.deepEqual(voiceLanguageMismatches(master, p), [
      "language_config.supported_languages",
      "language_config.lid_supported_languages",
      "llm_config.agent_config.supported_languages",
      "tool_runner_parameters.parameters.change_output_language.allowed_languages",
    ]);
    assert.equal(voiceLanguageMismatches(undefined, p).length, 8);
  });

  test("voiceLanguageMismatches: the switch list Sarvam widens to every language still matches", () => {
    const p = sarvamAgentConfigPatch(
      validateVoiceLanguageSettings(defaultVoiceLanguageSettings("en-IN")),
    );
    const SWITCH = "tool_runner_parameters.parameters.change_output_language.allowed_languages";
    const withSwitch = (list: string[]) => {
      const c = JSON.parse(JSON.stringify(p));
      c.tool_runner_parameters.parameters.change_output_language.allowed_languages = list;
      return c;
    };
    // Read back from Sarvam 2026-12-04: 11 sent, 12 stored (Assamese added).
    assert.deepEqual(voiceLanguageMismatches(withSwitch([...ALL]), p), []);
    assert.deepEqual(
      voiceLanguageMismatches(withSwitch(ALL.filter((l) => l !== "Tamil")), p),
      [SWITCH],
      "a language that was sent is missing",
    );
    assert.deepEqual(
      voiceLanguageMismatches(withSwitch([...ALL, "Konkani"]), p),
      [SWITCH],
      "a language the agent does not speak",
    );
    assert.deepEqual(voiceLanguageMismatches(withSwitch(null as never), p), [SWITCH]);
  });

  test("remediation keeps the customer's voice, main language and switching; only languages are added", () => {
    const saved = {
      default_language: "Telugu",
      allowed_languages: ["Telugu", "English", "Hindi"],
      auto_language_switch: true,
      sarvam_voice_internal_id: KAVITHA_TELUGU_V4,
    };
    const r = remediatedVoiceLanguageSettings(saved);
    assert.equal(r.settings.defaultLanguage, "Telugu");
    assert.equal(r.settings.voiceInternalId, KAVITHA_TELUGU_V4);
    assert.equal(r.settings.autoLanguageSwitch, true);
    assert.deepEqual([...r.settings.allowedLanguages].sort(), [...ALL].sort());
    assert.deepEqual(
      r.added,
      ALL.filter((l) => !saved.allowed_languages.includes(l)),
    );
    // A voice that cannot speak every language is refused, never swapped silently.
    assert.throws(
      () => remediatedVoiceLanguageSettings({ ...saved, sarvam_voice_internal_id: SIMRAN_V31 }),
      /legacy v3\.1 voice/,
    );
  });

  test("the database allows every offered language (migration 20261212090000)", () => {
    const sql = readFileSync(
      new URL(
        "../../supabase/migrations/20261212090000_voice_language_all_languages.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const cap = Number(/cardinality\(allowed_languages\) <= (\d+)/.exec(sql)?.[1]);
    assert.ok(cap >= SARVAM_LANGUAGE_NAMES.length, `cap ${cap}`);
  });
});
