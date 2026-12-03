-- Rollback of 20261212090000_voice_language_all_languages.sql.
-- NOT run automatically. Restores the earlier five-language limit. Safe ONLY while no row has
-- more than five languages: the ADD fails (and the whole request rolls back) if one does, so
-- trim those rows in Voice & language first, or roll the code back instead. Re-runnable.

ALTER TABLE public.agent_voice_language_settings
  DROP CONSTRAINT IF EXISTS agent_voice_language_policy;
ALTER TABLE public.agent_voice_language_settings
  ADD CONSTRAINT agent_voice_language_policy CHECK (
    default_language = ANY (allowed_languages)
    AND allowed_languages @> ARRAY['English','Hindi']::text[]
    AND cardinality(allowed_languages) <= 5
  );
