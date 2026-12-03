# Every supported language for every customer (2026-12-04)

## What a new customer gets

Source of truth: `src/lib/sarvam-voice-catalog.ts` (`SARVAM_LANGUAGES`).

| Language                                                                                     | Speech recognition | Speech generation (v4 voices) | Auto-detect (LID) | Switch tool target                                      |
| -------------------------------------------------------------------------------------------- | ------------------ | ----------------------------- | ----------------- | ------------------------------------------------------- |
| English, Hindi, Bengali, Tamil, Telugu, Gujarati, Kannada, Malayalam, Marathi, Punjabi, Odia | yes                | yes                           | yes               | yes                                                     |
| Assamese                                                                                     | yes                | yes                           | yes               | **no**: `change_output_language` has no Assamese target |

Not offered, and refused by name with the reason (`SARVAM_LANGUAGES_NOT_OFFERED`):

- **Konkani**: Sarvam's agent config and voices accept it, but Voice Agents does not list it as an agent language, and the switch tool can't target it.
- **Sanskrit**: the agent editor refuses it.

Provisioning saves these defaults by itself when a new customer has no saved voice and languages and no Sarvam agent yet:

- **Languages:** all 12, with the customer's main language first.
- **Detection and switching:** on.
- **Voice:** a v4 support voice native in the customer's main language. Every v4 voice speaks all 12.

The agent builder applies the settings to the customer's agent. It reads them back after each write and retries a write Sarvam ignored. It checks the draft again just before committing, then checks the committed version. A version that fails any of these checks is not registered.

Database: migration `20261212090000_voice_language_all_languages.sql` lifts the 5-language cap. It must be applied **before** this release's Worker serves traffic; otherwise saving 12 languages fails the check constraint. Apply it with `docs/gate-outbound-execute-20261212090000.sql`, which needs `20261211090000` as the latest history version and the approval phrase `APPLY 20261212090000 BEFORE THE NEW WORKER SERVES TRAFFIC`. Then run `docs/gate-outbound-verify-20261212090000.sql`. The old code works unchanged with the wider limit. Roll back with `docs/gate-outbound-rollback-20261212090000.sql` (`ROLL BACK 20261212090000`); it fails, changing nothing, once any row holds more than five languages.

## Existing customers (read-only audit, 2026-12-04)

| Customer                          | Agent / version                                     | Languages now                    | Missing |
| --------------------------------- | --------------------------------------------------- | -------------------------------- | ------- |
| VAA-000005 (internal test tenant) | clickai-c00-1b869f0a-fcb9 v1, live on +917965861894 | English, Hindi                   | 10      |
| Smile Dental (incoming calls)     | Conversatio-9c6a04cd-3334 v5, live on +917965860061 | Telugu, English, Hindi, Gujarati | 8       |
| Smile Dental (outbound calls)     | Smile-Denta-a17cec18-1c23 v2, no deployment         | English, Hindi, Telugu, Gujarati | 8       |

Every one of these agents uses a v4 voice that speaks all 12 languages, so remediation changes no voice.

## Remediation path (each step needs the owner's approval; nothing here runs by itself)

For each agent above:

1. **Admin record (VAA-000005 only, has a saved row):** in Voice & language, keep the voice and main language, tick every language, save. The row goes back to "pending".
2. **Sarvam draft:** `configure_agent` on the agent's draft with only the language patch. Use `sarvamAgentConfigPatch(validateVoiceLanguageSettings(remediatedVoiceLanguageSettings(saved).settings))`, or the equivalent four keys: `language_config`, `llm_config.agent_config` (`supported_languages`, `enable_lid`), `tool_runner_parameters.parameters.change_output_language`, `text_to_speech_config`. The update deep-merges, so tools, prompt, credentials, hotwords and `lid_mode` are kept. Lists are replaced whole, which is why the language lists are sent in full.
   - Smile Dental's drafts are not on their committed versions (inbound draft v8, outbound draft v4). Check that each draft holds nothing unreviewed before committing it, or start from the committed version.
3. **Read back:** `agents get include=config` on the draft, and `voiceLanguageMismatches(config, patch)` must be empty.
4. **Commit:** take the new committed number from the versions list, not from the commit's answer.
5. **Register (incoming agents):** "Register Sarvam agent" with that version. This checks with Sarvam that the version is committed, then moves the live deployment verify-first. A live line is changed only here, and only with approval.
6. **Supervised test call** in a newly added language (separate approval), then mark the voice and languages applied.

Rollback: register the previous committed version (VAA-000005 v1, Smile Dental v5). The live re-map moves the deployment back verify-first.

## Remaining Sarvam limitations

- **Assamese:** understood, detected and spoken, but the agent's language-switch tool cannot switch into it. A caller who asks to switch to Assamese mid-call may stay in the previous language unless automatic detection switches on its own.
- **Speech recognition:** agents run Saarika v3/v4, whose per-language list Sarvam does not publish. Speech-recognition support here rests on the Voice Agents page (12 languages).
- **Bulbul TTS API:** the public page lists 11 languages and omits Assamese. Agents use the v4 voices, whose catalogue entries list Assamese. Not verified by a live Assamese call.
- **No unattended agent API:** creating an agent still needs the signed-in builder or an operator, and selecting tool credentials still needs a person in the Sarvam console.
