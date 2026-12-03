-- Every customer agent may carry every language ClickAI offers (src/lib/sarvam-voice-catalog.ts:
-- English plus 11 Indian languages). Lifts the onboarding cap of five (default, English, Hindi
-- and two regional languages); new customers now get all twelve by default.
--
-- Not destructive: only widens a CHECK, every existing row still passes it. Re-runnable.
-- Rollback (only if no row has more than five languages):
--   restore agent_voice_language_policy with its earlier limit of five languages.

ALTER TABLE public.agent_voice_language_settings
  DROP CONSTRAINT IF EXISTS agent_voice_language_policy;
ALTER TABLE public.agent_voice_language_settings
  ADD CONSTRAINT agent_voice_language_policy CHECK (
    default_language = ANY (allowed_languages)
    AND allowed_languages @> ARRAY['English','Hindi']::text[]
    AND cardinality(allowed_languages) <= 12
  );
