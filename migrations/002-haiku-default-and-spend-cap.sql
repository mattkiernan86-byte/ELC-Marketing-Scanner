-- 002 — Stop the bot defaulting to Opus, and add a daily spend cap.
--
-- Migration 001 seeded `bot_model` = "claude-opus-4-8". Every customer answer
-- and every "suggest a reply" click therefore ran on Opus 4.8 (5x Haiku's
-- price) — the source of the unexplained Opus spend on the production key.
-- This flips the live setting to Haiku and adds a configurable daily AI-spend
-- cap the Worker enforces before calling the model. Both are plain settings;
-- override either from the console (Admin → Settings) whenever you want.
--
-- Safe to run more than once.

update cs_settings set value = '"claude-haiku-4-5"' where key = 'bot_model';

insert into cs_settings (key, value) values
  ('bot_model',           '"claude-haiku-4-5"'),
  ('daily_spend_cap_usd', '25')
on conflict (key) do update set value = excluded.value;
