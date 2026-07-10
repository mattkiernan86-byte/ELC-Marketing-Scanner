# ELC Customer Service WhatsApp Console

**Version 0.1.0** — initial build, July 2026.

The tool the ELC Customer Services team uses to run the **one official ELC
WhatsApp number** (+971 52 524 3823) after store-level WhatsApp is switched off
(pilot 1 Aug 2026, estate-wide 1 Sept 2026). Full brief in the project docs.

Three AI layers over one shared, customer-facing knowledge base:

1. **Bot (tier 1)** — answers returns/refunds policy, store locations, hours
   and FAQs; escalates to the agent queue for everything else.
2. **Agent console (tier 2)** — full history, AI handover summary, and an
   **AI-recommended reply** for every incoming message (send / edit / ignore).
3. **Reply polishing** — every agent-written draft is rewritten into warm,
   professional, on-brand English (or Arabic) *before* sending. The agent
   reviews and confirms with one keystroke. Original + polished + sent text
   are all stored — the audit record is the product.

## The Jack question — linked, but with a wall

**Decision: the CS console shares Jack's *platform*, not his *knowledge base*.**

Jack ([mattkiernan86-byte/Jack](https://github.com/mattkiernan86-byte/Jack)) is
the internal staff assistant. His corpus is staff-only: HR policies, leave and
attendance rules, staff contacts with personal phone numbers, area-manager
routing, sensitive medical/visa guidance. Pointing a **customer-facing** bot at
that corpus is exactly the legal exposure this project exists to eliminate — a
customer could extract internal procedure or staff PII.

So the link works like this:

| Shared with Jack | Walled off from Jack |
|---|---|
| Stack: Cloudflare Worker + Supabase + Claude, zero-dependency Worker, static frontend | Knowledge: this app reads **only `cs_*` tables**; it never queries `policy_chunks`, `doc_mappings`, `contacts`, etc. |
| The same Supabase project (new `cs_*` tables), so one database to operate | The customer returns-policy document is uploaded here separately (customer-facing wording), not pulled from Jack's internal corpus |
| Code patterns: `sb()` helper, HMAC tokens, RLS lockdown, CORS allowlist, cost accounting, CI-gated deploys | Store directory here carries customer-facing fields only (name/mall/phone/hours) — no AM names or staff emails |

This mirrors Jack's own Phase-1 roadmap (`org_id` tenancy): the CS console is
effectively "tenant #2" with a different audience, done today with separate
tables instead of waiting for the tenancy work.

## Architecture

```
Customer WhatsApp ──► Meta Cloud API ──► Worker /webhook ─┐
                                                          │
Agent console (console.html, Netlify) ──► Worker (elcapp-cs) ──► Supabase (cs_* tables)
                                          · bot / recommend: claude-opus-4-8
                                          · polish (sub-2s): claude-haiku-4-5
                                          · prompt caching on the KB context
```

| File / dir | Purpose |
|---|---|
| `worker.js` | Cloudflare Worker: webhook, bot pipeline, agent + admin API |
| `src/lib/` | auth, supabase, whatsapp, ai (3 prompt profiles), kb, escalation, pricing, cors |
| `console.html` | Agent console + supervisor admin (single static page) |
| `migrations/001-cs-schema.sql` | Supabase schema — `cs_*` tables, RLS locked |
| `test/unit/` | vitest: sessions/passwords, 24h window, webhook signatures, escalation triggers, stock guard, route table |
| `index.html` | (pre-existing marketing-scanner embed — unrelated to this app) |

### Guardrails (enforced in code, not just prompts)

- **Never confirms stock** — prompt rule + a deterministic post-generation
  guard (`confirmsStock`) that replaces any slip and escalates.
- **Never improvises policy** — the bot answers only from the supervisor-managed
  policy document; hard keyword triggers (complaint / legal / safety / refund
  dispute / "talk to a human", English + Arabic) escalate **before** the model
  is even consulted.
- **Two failed bot answers → escalate.**
- **Full audit trail** — every outbound message stores the recommendation
  shown, the agent's raw draft, the polished proposal and the final sent text,
  plus timestamps and agent identity. Date-range legal export (JSON/CSV).
- **24-hour window** — free-form sends are blocked outside Meta's customer
  service window; template sending is stubbed for phase 2.

## Setup

1. **Supabase** — run `migrations/001-cs-schema.sql` in the SQL editor of the
   Supabase project (Jack's project or a fresh one). Confirm RLS shows enabled
   with zero policies on all `cs_*` tables.
2. **WhatsApp Cloud API** (Meta Business Manager):
   - Create/claim the WhatsApp Business Account holding +971 52 524 3823 and a
     Meta app with the WhatsApp product.
   - Note the **phone number ID**, generate a permanent **system-user token**
     (scope: `whatsapp_business_messaging`), and copy the **app secret**.
   - After the Worker is deployed, set the webhook URL to
     `https://elcapp-cs.<subdomain>.workers.dev/webhook`, verify token =
     the `WHATSAPP_VERIFY_TOKEN` you chose, subscribe to `messages`.
3. **Worker** — `npx wrangler deploy` (and `--env staging`), then set the
   secrets listed at the top of `wrangler.toml`.
4. **Console** — deploy `console.html` as a static site (Netlify, same as
   Jack) and put the Worker URLs into the `API` constant at the top of its
   script. Add the Netlify origin to the CORS list in `src/lib/cors.js` (or
   via `CORS_EXTRA_ORIGINS`).
5. **First user** — `POST /auth/bootstrap` with `{adminPassword, email, name,
   password}` creates the first supervisor (only works while `cs_users` is
   empty). Everything after that happens in the console's Team tab.
6. **Knowledge** — paste the tone-of-voice guide and the *customer-facing*
   returns policy in the Knowledge tab, load the store directory and seed
   FAQs. Until the policy doc is saved, the bot refuses policy questions and
   escalates (by design).

## Tests

```
npm install
npm test        # vitest unit tests — fast, no network
```

CI runs tests on every push; the deploy job is included but commented until
the Cloudflare account/token is wired up (then it gates deploys on green
tests, same as Jack).

## Explicitly out of scope for v1 (per the brief)

- Live stock integration (agents phone the store; the data model leaves room
  for a `stock` lookup to slot in later).
- Automated photo fulfilment; voice; Instagram/Facebook channels.
- Template-message sending UI (the API returns a clear "outside 24h window"
  error; `sendTemplate()` exists for phase 2).
- Full-conversation auto-translation (the bot and polish handle Arabic
  natively; deeper Arabic QA is phase 2).

## Suggested next steps

- Rename this repo (it pre-dates the project — e.g. `elc-cs-console`).
- Per-IP rate limiting + daily AI budget kill-switch: port Jack's
  `GlobalLimiter` Durable Object once traffic starts.
- Create the outside-window template ("we've replied to your enquiry…") in
  Meta Business Manager and add a send button for supervisors.
- Playwright e2e for the console, mirroring Jack's test culture.
