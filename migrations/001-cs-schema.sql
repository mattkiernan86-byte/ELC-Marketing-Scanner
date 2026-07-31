-- ELC Customer Service WhatsApp Console — initial schema.
-- Run once against the Supabase project (SQL editor or psql). All tables are
-- prefixed cs_ so they can live in the SAME Supabase project as Jack without
-- touching his tables — the two apps share infrastructure, never data.
--
-- RLS is enabled with NO policies on every table (same lockdown as Jack's
-- migrations/001-enable-rls.sql): the anon key is inert and only the Worker's
-- service_role key can read or write.

-- ── Users (CS agents + supervisors) ─────────────────────────────────────────
create table if not exists cs_users (
  id          uuid primary key default gen_random_uuid(),
  email       text not null unique,
  name        text not null,
  role        text not null check (role in ('agent', 'supervisor')),
  pw_hash     text not null,   -- PBKDF2-SHA256 hex
  pw_salt     text not null,   -- per-user random salt, hex
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

-- ── Customers ────────────────────────────────────────────────────────────────
create table if not exists cs_customers (
  id          uuid primary key default gen_random_uuid(),
  wa_phone    text not null unique,  -- E.164 without '+', as WhatsApp sends it
  name        text,                  -- profile name from WhatsApp, if provided
  country     text,                  -- 'AE' / 'QA', inferred from phone prefix
  created_at  timestamptz not null default now()
);

-- ── Conversations ────────────────────────────────────────────────────────────
create table if not exists cs_conversations (
  id                        uuid primary key default gen_random_uuid(),
  customer_id               uuid not null references cs_customers(id),
  status                    text not null default 'bot'
                            check (status in ('bot', 'queued', 'assigned', 'closed')),
  assigned_agent_id         uuid references cs_users(id),
  category                  text check (category in
                            ('availability', 'refund', 'complaint', 'hours', 'other')),
  summary                   text,      -- AI summary written at escalation
  language                  text,      -- 'en' / 'ar' — last detected customer language
  bot_failures              int not null default 0,  -- consecutive bot no-answers
  escalation_reason         text,
  escalated_at              timestamptz,
  first_agent_reply_at      timestamptz,
  last_customer_message_at  timestamptz,  -- drives the 24h service window
  closed_at                 timestamptz,
  created_at                timestamptz not null default now()
);
create index if not exists cs_conversations_status_idx on cs_conversations(status);
create index if not exists cs_conversations_customer_idx on cs_conversations(customer_id);

-- ── Messages — the audit trail. The record IS the product. ──────────────────
-- Every outbound message keeps the full lineage: what the AI recommended, what
-- the agent originally typed, what the polish step produced, and what was sent.
create table if not exists cs_messages (
  id                     uuid primary key default gen_random_uuid(),
  conversation_id        uuid not null references cs_conversations(id),
  direction              text not null check (direction in ('inbound', 'outbound')),
  sender_type            text not null check (sender_type in ('customer', 'bot', 'agent', 'system')),
  agent_id               uuid references cs_users(id),
  body                   text not null,        -- text as received / as sent
  draft_original         text,                 -- agent's raw draft, pre-polish
  draft_polished         text,                 -- what the polish step proposed
  recommendation_text    text,                 -- the AI-recommended reply shown
  recommendation_action  text check (recommendation_action in ('sent', 'edited', 'ignored')),
  wa_message_id          text,                 -- WhatsApp message id (wamid...)
  status                 text not null default 'ok',  -- ok | send_failed
  ai_model               text,                 -- model used for bot/polish output
  tokens_in              int not null default 0,
  tokens_out             int not null default 0,
  cost_usd               numeric(10,6) not null default 0,
  created_at             timestamptz not null default now()
);
create index if not exists cs_messages_conversation_idx on cs_messages(conversation_id);
create index if not exists cs_messages_created_idx on cs_messages(created_at);

-- ── Conversation events (state changes, for the audit trail) ─────────────────
create table if not exists cs_events (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid references cs_conversations(id),
  type             text not null,  -- escalated | claimed | closed | send_failed | ...
  actor            text,           -- 'bot' | agent email | 'system'
  data             jsonb,
  created_at       timestamptz not null default now()
);
create index if not exists cs_events_conversation_idx on cs_events(conversation_id);

-- ── Store directory (customer-facing fields ONLY — no staff names/AM contacts;
--    those live in Jack. legacy_whatsapp is kept so agents can confirm a
--    retired number when a customer mentions it.) ─────────────────────────────
create table if not exists cs_stores (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  mall             text,
  city             text,
  country          text not null default 'AE' check (country in ('AE', 'QA')),
  phone            text,
  hours            text,           -- freeform, e.g. "Sat–Wed 10:00–22:00, Thu–Fri 10:00–24:00"
  legacy_whatsapp  text,           -- the store's old WhatsApp number — RETIRED
  active           boolean not null default true,
  created_at       timestamptz not null default now()
);

-- ── FAQs (supervisor-editable; feeds bot + recommendations identically) ──────
create table if not exists cs_faqs (
  id          uuid primary key default gen_random_uuid(),
  question    text not null,
  answer      text not null,
  language    text not null default 'en' check (language in ('en', 'ar')),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

-- ── Knowledge documents (tone of voice, returns policy) ──────────────────────
-- Versioned: saving writes a new row; the highest version per key is live.
-- The bot must quote these verbatim-accurately and never improvise policy.
create table if not exists cs_kb_docs (
  id          uuid primary key default gen_random_uuid(),
  key         text not null,   -- 'tone' | 'returns_policy'
  version     int not null default 1,
  content     text not null,
  updated_by  text,            -- supervisor email
  created_at  timestamptz not null default now(),
  unique (key, version)
);

-- ── Canned flows (hold-for-customer, refund steps, directions, escalation) ───
create table if not exists cs_canned_flows (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  content     text not null,   -- template text; agent edits before polish/send
  sort_order  int not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

-- ── Settings (key/value, supervisor-editable) ────────────────────────────────
create table if not exists cs_settings (
  key    text primary key,
  value  jsonb not null
);
insert into cs_settings (key, value) values
  ('bot_model',        '"claude-haiku-4-5"'),
  ('polish_model',     '"claude-haiku-4-5"'),
  ('daily_spend_cap_usd', '25'),
  ('no_agent_message', '"Our team isn''t available right now. We''ll reply as soon as we''re back — usually within a few hours. If it''s urgent, please call us on 800 ELC (800 352)."'),
  ('business_hours',   '"Sun–Thu 09:00–18:00 GST"')
on conflict (key) do nothing;

-- ── RLS lockdown: enable on everything, define no policies ──────────────────
do $$
declare t text;
begin
  foreach t in array array[
    'cs_users','cs_customers','cs_conversations','cs_messages','cs_events',
    'cs_stores','cs_faqs','cs_kb_docs','cs_canned_flows','cs_settings'
  ] loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;
