import { SARVAM_VOICE_CATALOG } from "./sarvam-voice-catalog.data.ts";

/**
 * Languages and voices for Sarvam-managed agents (one Sarvam agent per
 * customer): the single source of truth for which languages a customer's
 * agent is offered. Separate from voice-languages.ts, which describes
 * ClickAI's own legacy voice pipeline (bulbul:v3, no Assamese).
 *
 * Sources (read 2026-12-04):
 * - Voice Agents docs (docs.sarvam.ai/voice-agents/overview): agents run in
 *   English plus 11 Indian languages, Assamese included.
 * - Agent config schema (MCP sarvam://schemas/agent-config/language_config):
 *   LanguageName also accepts Konkani and Sanskrit; the agent editor refuses
 *   Sanskrit.
 * - Speech recognition: agents run Saarika v3/v4 (the only asr_model_name
 *   values the editor offers), whose language list Sarvam does not publish;
 *   the Voice Agents page above is the evidence for all 12.
 * - Speech generation: every v4 agent voice in the workspace catalog lists all
 *   12 (sarvam-voice-catalog.data.ts). The public Bulbul API page lists 11 and
 *   omits Assamese; agents use the v4 voices, which list it.
 * - Mid-call switching: Sarvam's change_output_language tool spec lists 11
 *   targets and omits Assamese, so ClickAI sends 11. Sarvam nevertheless stores
 *   the list widened to all of the agent's languages, Assamese included (read
 *   back 2026-12-04); a switch into Assamese is untested. Automatic language
 *   identification (lid_supported_languages) accepts all 12.
 *
 * Names are Sarvam's own spellings, which is what the agent config takes.
 */

export interface SarvamLanguage {
  name: string;
  code: string;
  native: string;
  /** Sarvam speech recognition understands it (Voice Agents docs). */
  speechRecognition: true;
  /** A v4 agent voice speaks it. */
  speechGeneration: true;
  /** Automatic language identification can detect it (lid_supported_languages). */
  autoDetect: true;
  /** change_output_language can switch the agent's speech into it mid-call. */
  switchTool: boolean;
}

const lang = (name: string, code: string, native: string, switchTool = true) =>
  ({
    name,
    code,
    native,
    speechRecognition: true,
    speechGeneration: true,
    autoDetect: true,
    switchTool,
  }) as const;

export const SARVAM_LANGUAGES = [
  lang("English", "en-IN", "English"),
  lang("Hindi", "hi-IN", "हिन्दी"),
  lang("Bengali", "bn-IN", "বাংলা"),
  lang("Tamil", "ta-IN", "தமிழ்"),
  lang("Telugu", "te-IN", "తెలుగు"),
  lang("Gujarati", "gu-IN", "ગુજરાતી"),
  lang("Kannada", "kn-IN", "ಕನ್ನಡ"),
  lang("Malayalam", "ml-IN", "മലയാളം"),
  lang("Marathi", "mr-IN", "मराठी"),
  lang("Punjabi", "pa-IN", "ਪੰਜਾਬੀ"),
  lang("Odia", "od-IN", "ଓଡ଼ିଆ"),
  // Understood, detected and spoken, but change_output_language cannot switch into it.
  lang("Assamese", "as-IN", "অসমীয়া", false),
] as const satisfies readonly SarvamLanguage[];

export type SarvamLanguageName = (typeof SARVAM_LANGUAGES)[number]["name"];

export const SARVAM_LANGUAGE_NAMES = SARVAM_LANGUAGES.map((l) => l.name) as [
  SarvamLanguageName,
  ...SarvamLanguageName[],
];

/**
 * Languages Sarvam's config accepts that ClickAI does not offer, and why. Refused by name
 * with this reason, never silently dropped.
 */
export const SARVAM_LANGUAGES_NOT_OFFERED: Readonly<Record<string, string>> = {
  Konkani:
    "Sarvam's agent config and voices accept Konkani, but Voice Agents does not list it as a supported agent language and its language-switch tool cannot switch into it.",
  Sanskrit: "Sarvam's agent editor refuses Sanskrit.",
};

/** Every customer agent always understands these two (onboarding policy, 2026-11-14). */
export const ALWAYS_ALLOWED: readonly SarvamLanguageName[] = ["English", "Hindi"];

/** Allowed languages that change_output_language cannot switch into (derived from the catalogue). */
export const NO_SWITCH_TOOL_TARGET: readonly SarvamLanguageName[] = SARVAM_LANGUAGES.filter(
  (l) => !l.switchTool,
).map((l) => l.name);

/** The voice on the universal master agent (v2): Simran, Hinglish support agent (v4, native English + Hindi). */
export const MASTER_AGENT_VOICE_ID = "01a0cf17-12bd-7de3-9df0-f607db604d52";

export interface SarvamVoice {
  internalId: string;
  name: string;
  gender: string;
  /** v4 = sarvam-tts-v4.0-beta; v3.1 = sarvam-tts-v3.1-rl-hd (legacy). */
  model: "v4" | "v3.1";
  languages: string[];
  nativeLanguages: string[];
  useCases: string[];
  description: string;
}

export { SARVAM_VOICE_CATALOG };

export function isSarvamLanguage(name: unknown): name is SarvamLanguageName {
  return typeof name === "string" && (SARVAM_LANGUAGE_NAMES as string[]).includes(name);
}

export function findSarvamVoice(internalId: string): SarvamVoice | undefined {
  return SARVAM_VOICE_CATALOG.find((v) => v.internalId === internalId);
}

/** v4 voices that list every given language, native speakers of the first language first. */
export function voicesForLanguages(languages: readonly string[]): SarvamVoice[] {
  const [first] = languages;
  return SARVAM_VOICE_CATALOG.filter(
    (v) => v.model === "v4" && languages.every((l) => v.languages.includes(l)),
  ).sort(
    (a, b) =>
      Number(b.nativeLanguages.includes(first ?? "")) -
      Number(a.nativeLanguages.includes(first ?? "")),
  );
}

export interface VoiceLanguageSettingsInput {
  defaultLanguage: string;
  allowedLanguages: string[];
  autoLanguageSwitch: boolean;
  voiceInternalId: string;
}

export interface ValidatedVoiceLanguageSettings {
  defaultLanguage: SarvamLanguageName;
  /** Default first, then the rest in catalogue order; always includes English and Hindi. */
  allowedLanguages: SarvamLanguageName[];
  autoLanguageSwitch: boolean;
  voice: SarvamVoice;
  warnings: string[];
}

/** Applies the onboarding policy; throws a plain-language Error on anything invalid. */
export function validateVoiceLanguageSettings(
  input: VoiceLanguageSettingsInput,
): ValidatedVoiceLanguageSettings {
  const refuse = (l: string) =>
    SARVAM_LANGUAGES_NOT_OFFERED[l] ? `${l}: ${SARVAM_LANGUAGES_NOT_OFFERED[l]}` : l;
  if (!isSarvamLanguage(input.defaultLanguage))
    throw new Error(`Not a supported language: ${refuse(input.defaultLanguage)}`);
  const unknown = input.allowedLanguages.filter((l) => !isSarvamLanguage(l));
  if (unknown.length) throw new Error(`Unsupported language(s): ${unknown.map(refuse).join("; ")}`);
  if (typeof input.autoLanguageSwitch !== "boolean")
    throw new Error("Choose whether automatic language switching is on.");

  const defaultLanguage = input.defaultLanguage;
  // Default first, then catalogue order.
  const wanted = new Set<string>([defaultLanguage, ...ALWAYS_ALLOWED, ...input.allowedLanguages]);
  const allowedLanguages = [
    defaultLanguage,
    ...SARVAM_LANGUAGE_NAMES.filter((l) => l !== defaultLanguage && wanted.has(l)),
  ];

  const voice = findSarvamVoice(input.voiceInternalId);
  if (!voice) throw new Error("That voice is not in the Sarvam voice catalog.");
  if (voice.model !== "v4")
    throw new Error(
      `${voice.name} is a legacy v3.1 voice. Choose a v4 voice; Sarvam lists v3 voices as end of life on Voice Agents.`,
    );
  const unsupported = allowedLanguages.filter((l) => !voice.languages.includes(l));
  if (unsupported.length)
    throw new Error(`${voice.name} does not support ${unsupported.join(", ")}.`);

  const warnings: string[] = [];
  if (!voice.nativeLanguages.includes(defaultLanguage))
    warnings.push(
      `${voice.name} is a native ${voice.nativeLanguages.join("/")} voice; have a native ${defaultLanguage} speaker check how it sounds.`,
    );
  const noTool = allowedLanguages.filter((l) => NO_SWITCH_TOOL_TARGET.includes(l));
  if (input.autoLanguageSwitch && noTool.length && defaultLanguage !== noTool[0])
    warnings.push(
      `Sarvam's language-switch tool cannot switch into ${noTool.join(", ")}; callers may stay in the previous language.`,
    );

  return {
    defaultLanguage,
    allowedLanguages,
    autoLanguageSwitch: input.autoLanguageSwitch,
    voice,
    warnings,
  };
}

/**
 * The partial Sarvam agent config these settings correspond to — what an
 * admin applies to the customer's own agent (MCP configure_agent or the
 * console). With switching off, the agent only knows its default language.
 */
export function sarvamAgentConfigPatch(s: ValidatedVoiceLanguageSettings) {
  const languages = s.autoLanguageSwitch ? s.allowedLanguages : [s.defaultLanguage];
  return {
    language_config: {
      initial_language_name: s.defaultLanguage,
      supported_languages: languages,
      lid_supported_languages: languages,
      enable_language_identification: s.autoLanguageSwitch,
    },
    // A clone keeps the master's values for these two (English + Hindi, LID on) unless
    // overlaid: both seen on master v2, read back 2026-12-03.
    llm_config: {
      agent_config: { supported_languages: languages, enable_lid: s.autoLanguageSwitch },
    },
    tool_runner_parameters: {
      parameters: {
        change_output_language: {
          allowed_languages: languages.filter((l) => !NO_SWITCH_TOOL_TARGET.includes(l)),
        },
      },
    },
    text_to_speech_config: { config_version: "2.0", internal_id: s.voice.internalId },
  };
}

/** Sarvam language name for a stored code such as "te-IN" (also accepts or-IN and plain names). */
export function sarvamLanguageFromCode(code: string | null | undefined): SarvamLanguageName | null {
  if (!code) return null;
  const c = code.trim().toLowerCase().replace("_", "-");
  const normalized = c === "or-in" ? "od-in" : c;
  return (
    SARVAM_LANGUAGES.find((l) => l.code.toLowerCase() === normalized || l.name.toLowerCase() === c)
      ?.name ?? null
  );
}

/**
 * Starting point for a customer with nothing saved yet: their main language
 * (English when unknown) and the first v4 voice native in it that also
 * speaks English and Hindi. Only a suggestion; the admin still saves it.
 */
export function suggestVoiceLanguageDefaults(primaryLanguageCode: string | null | undefined): {
  defaultLanguage: SarvamLanguageName;
  voiceInternalId: string | null;
} {
  const defaultLanguage = sarvamLanguageFromCode(primaryLanguageCode) ?? "English";
  const voices = voicesForLanguages([defaultLanguage, ...ALWAYS_ALLOWED]);
  // The master agent's support voice first; otherwise the catalog order picked e.g. a kids' storyteller.
  const native = voices.filter((v) => v.nativeLanguages.includes(defaultLanguage));
  const pick =
    native.find((v) => v.internalId === MASTER_AGENT_VOICE_ID) ??
    native.find((v) => /support/i.test(v.name)) ??
    voices[0];
  return { defaultLanguage, voiceInternalId: pick?.internalId ?? null };
}

/**
 * A new customer's settings when nobody has chosen any: every offered language, automatic
 * detection and switching on, their main language first, and a support voice native in it
 * that speaks every language (every v4 voice does; see the catalogue).
 */
export function defaultVoiceLanguageSettings(
  primaryLanguageCode: string | null | undefined,
): VoiceLanguageSettingsInput {
  const { defaultLanguage } = suggestVoiceLanguageDefaults(primaryLanguageCode);
  const voices = voicesForLanguages([defaultLanguage, ...SARVAM_LANGUAGE_NAMES]);
  const native = voices.filter((v) => v.nativeLanguages.includes(defaultLanguage));
  const voice =
    native.find((v) => v.internalId === MASTER_AGENT_VOICE_ID) ??
    native.find((v) => /support/i.test(v.name)) ??
    native.find((v) => /conversational/i.test(v.name)) ??
    native[0] ??
    voices.find((v) => v.internalId === MASTER_AGENT_VOICE_ID) ??
    voices[0];
  if (!voice) throw new Error("No Sarvam voice speaks every supported language.");
  return {
    defaultLanguage,
    allowedLanguages: [
      defaultLanguage,
      ...SARVAM_LANGUAGE_NAMES.filter((l) => l !== defaultLanguage),
    ],
    autoLanguageSwitch: true,
    voiceInternalId: voice.internalId,
  };
}

/**
 * An existing customer moved to every offered language, keeping their own voice, main
 * language and switching choice. Refused (with the reason) when their voice cannot speak
 * every language; the voice is never changed silently.
 */
export function remediatedVoiceLanguageSettings(saved: {
  default_language: string;
  allowed_languages: string[];
  auto_language_switch: boolean;
  sarvam_voice_internal_id: string;
}): { settings: VoiceLanguageSettingsInput; added: SarvamLanguageName[] } {
  const settings: VoiceLanguageSettingsInput = {
    defaultLanguage: saved.default_language,
    allowedLanguages: [...SARVAM_LANGUAGE_NAMES],
    autoLanguageSwitch: saved.auto_language_switch,
    voiceInternalId: saved.sarvam_voice_internal_id,
  };
  validateVoiceLanguageSettings(settings);
  return {
    settings,
    added: SARVAM_LANGUAGE_NAMES.filter((l) => !saved.allowed_languages.includes(l)),
  };
}

/**
 * Where a Sarvam agent config (as agents get include=config returns it) differs from the
 * voice-and-language patch it should carry. Lists compare as sets. Empty means it matches.
 */
export function voiceLanguageMismatches(
  config: unknown,
  patch: ReturnType<typeof sarvamAgentConfigPatch>,
): string[] {
  const c = (config ?? {}) as {
    language_config?: {
      initial_language_name?: unknown;
      supported_languages?: unknown;
      lid_supported_languages?: unknown;
      enable_language_identification?: unknown;
    };
    llm_config?: { agent_config?: { supported_languages?: unknown; enable_lid?: unknown } };
    tool_runner_parameters?: {
      parameters?: { change_output_language?: { allowed_languages?: unknown } };
    };
    text_to_speech_config?: { internal_id?: unknown };
  };
  const sameSet = (got: unknown, want: readonly string[]) =>
    Array.isArray(got) &&
    new Set(got).size === new Set(want).size &&
    want.every((w) => got.includes(w));
  const out: string[] = [];
  const lc = patch.language_config;
  if (c.language_config?.initial_language_name !== lc.initial_language_name)
    out.push("language_config.initial_language_name");
  if (!sameSet(c.language_config?.supported_languages, lc.supported_languages))
    out.push("language_config.supported_languages");
  if (!sameSet(c.language_config?.lid_supported_languages, lc.lid_supported_languages))
    out.push("language_config.lid_supported_languages");
  if (c.language_config?.enable_language_identification !== lc.enable_language_identification)
    out.push("language_config.enable_language_identification");
  const ac = patch.llm_config.agent_config;
  if (!sameSet(c.llm_config?.agent_config?.supported_languages, ac.supported_languages))
    out.push("llm_config.agent_config.supported_languages");
  if (c.llm_config?.agent_config?.enable_lid !== ac.enable_lid)
    out.push("llm_config.agent_config.enable_lid");
  // Sarvam stores the switch list widened to the agent's languages (sent 11 without Assamese,
  // read back 12 on 2026-12-04), so: everything sent, and nothing the agent does not speak.
  const switchList =
    c.tool_runner_parameters?.parameters?.change_output_language?.allowed_languages;
  if (
    !Array.isArray(switchList) ||
    !patch.tool_runner_parameters.parameters.change_output_language.allowed_languages.every((w) =>
      switchList.includes(w),
    ) ||
    !switchList.every((g) => lc.supported_languages.includes(g))
  )
    out.push("tool_runner_parameters.parameters.change_output_language.allowed_languages");
  if (c.text_to_speech_config?.internal_id !== patch.text_to_speech_config.internal_id)
    out.push("text_to_speech_config.internal_id");
  return out;
}
