-- ── 003: full AI ledger + machine-readable business hours ────────────────────
-- Why: the cost ledger only covered the BOT path (cs_messages.cost_usd), so
-- polish / recommend / handover-summary tokens were invisible to both the
-- ledger and the daily spend cap. cs_ai_usage records every non-bot AI call;
-- todaySpendUsd() now sums both tables and the cap guards every path.
--
-- business_hours (the seeded display string) stays for humans; the new
-- business_hours_json is what the after-hours auto-reply actually reads.
-- Run in the shared Jack/CS Supabase project's SQL editor.

create table if not exists cs_ai_usage (
  id               uuid primary key default gen_random_uuid(),
  created_at       timestamptz not null default now(),
  path             text not null,           -- 'polish' | 'recommend' | 'summary'
  model            text,
  tokens_in        int not null default 0,
  tokens_out       int not null default 0,
  cost_usd         numeric(10,6) not null default 0,
  conversation_id  uuid,
  agent_id         uuid
);
create index if not exists idx_cs_ai_usage_created on cs_ai_usage (created_at);
alter table cs_ai_usage enable row level security;

insert into cs_settings (key, value) values
  ('business_hours_json', '{"enabled": true, "days": [0,1,2,3,4], "open": "09:00", "close": "18:00", "utc_offset": 4}')
on conflict (key) do nothing;
-- days: 0=Sunday … 6=Saturday (Sun–Thu default); times are local to utc_offset (GST=+4).
