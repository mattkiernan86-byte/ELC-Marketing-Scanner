// ─── ELC Customer Service WhatsApp Console — Cloudflare Worker backend ───────
// Sibling app to Jack (same stack, same Supabase project, cs_* tables only).
// Holds all secrets; the static console (console.html) talks only to this.
//
// Secrets (npx wrangler secret put NAME [--env staging]):
//   ANTHROPIC_KEY, SUPABASE_URL, SUPABASE_KEY (service_role), SESSION_SECRET,
//   ADMIN_PASSWORD (first-user bootstrap only),
//   WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_VERIFY_TOKEN,
//   WHATSAPP_APP_SECRET, [CORS_EXTRA_ORIGINS]
// Optional (each feature is a quiet no-op without its secrets):
//   RESEND_KEY + CS_ALERT_TO [+ CS_ALERT_FROM] — escalation email alerts
//   CS_METRICS_KEY — enables the read-only /mc/costs + /mc/status endpoints
//                    that Mission Control and Jack pull from

export const APP_VERSION = '0.1.0';

import { corsFor } from './src/lib/cors.js';
import { logErr } from './src/lib/log.js';
import { sb, sbRows, sbInsert, sbFetchAll } from './src/lib/supabase.js';
import {
  issueSessionToken, sessionFromRequest, verifyPassword, pbkdf2Hex, randomSaltHex,
} from './src/lib/auth.js';
import {
  verifyWebhookSignature, parseInboundMessages, countryFromPhone,
  withinServiceWindow, sendText,
} from './src/lib/whatsapp.js';
import { deterministicEscalation, MAX_BOT_FAILURES } from './src/lib/escalation.js';
import { botReply, recommendReply, polishReply, summarizeConversation, historyToTurns } from './src/lib/ai.js';
import { getSetting, invalidateKbCache } from './src/lib/kb.js';
import { sendEscalationAlert } from './src/lib/notify.js';
import { isWithinBusinessHours } from './src/lib/hours.js';

// ── Route table ───────────────────────────────────────────────────────────────
// auth: null (public) | 'agent' (any logged-in user) | 'supervisor'
const ROUTES = [];
function route(method, path, auth, handler) { ROUTES.push({ method, parts: path.split('/').filter(Boolean), auth, handler }); }

function matchRoute(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  for (const r of ROUTES) {
    if (r.method !== method || r.parts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      if (r.parts[i].startsWith(':')) params[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (r.parts[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

// ── Health ────────────────────────────────────────────────────────────────────
route('GET', '/health', null, async (req, env) => json({
  ok: true, version: APP_VERSION,
  secrets: {
    anthropic: !!env.ANTHROPIC_KEY, supabase: !!(env.SUPABASE_URL && env.SUPABASE_KEY),
    session: !!env.SESSION_SECRET, whatsapp_token: !!env.WHATSAPP_TOKEN,
    whatsapp_phone: !!env.WHATSAPP_PHONE_NUMBER_ID, whatsapp_verify: !!env.WHATSAPP_VERIFY_TOKEN,
    whatsapp_app_secret: !!env.WHATSAPP_APP_SECRET, admin_password: !!env.ADMIN_PASSWORD,
  },
}));

// ── WhatsApp webhook ──────────────────────────────────────────────────────────
route('GET', '/webhook', null, async (req, env) => {
  const url = new URL(req.url);
  if (url.searchParams.get('hub.mode') === 'subscribe' &&
      url.searchParams.get('hub.verify_token') === env.WHATSAPP_VERIFY_TOKEN) {
    return new Response(url.searchParams.get('hub.challenge') || '', { status: 200 });
  }
  return new Response('forbidden', { status: 403 });
});

route('POST', '/webhook', null, async (req, env, ctx) => {
  const rawBody = await req.text();
  const sigOk = await verifyWebhookSignature(rawBody, req.headers.get('X-Hub-Signature-256'), env.WHATSAPP_APP_SECRET);
  if (!sigOk) return new Response('bad signature', { status: 401 });
  if (!env.WHATSAPP_APP_SECRET) logErr('webhook', 'WHATSAPP_APP_SECRET not set — signature NOT verified');
  let payload;
  try { payload = JSON.parse(rawBody); } catch { return new Response('bad json', { status: 400 }); }
  // Ack fast; process (AI calls etc.) after the response goes out.
  ctx.waitUntil(processInbound(env, payload).catch(e => logErr('processInbound', e)));
  return new Response('ok', { status: 200 });
});

async function processInbound(env, payload) {
  for (const msg of parseInboundMessages(payload)) {
    try { await handleInboundMessage(env, msg); }
    catch (e) { logErr(`inbound ${msg.waMessageId}`, e); }
  }
}

async function handleInboundMessage(env, msg) {
  // Dedupe: Meta retries webhooks; skip messages we've already stored.
  const dupe = await sbRows(env, `cs_messages?wa_message_id=eq.${encodeURIComponent(msg.waMessageId)}&select=id&limit=1`);
  if (dupe.length) return;

  // Upsert customer
  let customer = (await sbRows(env, `cs_customers?wa_phone=eq.${encodeURIComponent(msg.from)}&select=*&limit=1`))[0];
  if (!customer) {
    customer = await sbInsert(env, 'cs_customers', {
      wa_phone: msg.from, name: msg.profileName, country: countryFromPhone(msg.from),
    });
  } else if (msg.profileName && !customer.name) {
    await sb(env, `cs_customers?id=eq.${customer.id}`, { method: 'PATCH', body: { name: msg.profileName } });
  }

  // Find open conversation or start a new one (bot-first)
  let convo = (await sbRows(env,
    `cs_conversations?customer_id=eq.${customer.id}&status=neq.closed&select=*&order=created_at.desc&limit=1`))[0];
  if (!convo) convo = await sbInsert(env, 'cs_conversations', { customer_id: customer.id, status: 'bot' });

  const body = msg.text !== null ? msg.text : `[${msg.type} message — media is not supported yet]`;
  await sbInsert(env, 'cs_messages', {
    conversation_id: convo.id, direction: 'inbound', sender_type: 'customer',
    body, wa_message_id: msg.waMessageId,
  });
  await sb(env, `cs_conversations?id=eq.${convo.id}`, {
    method: 'PATCH', body: { last_customer_message_at: new Date(msg.timestampMs).toISOString() },
  });
  convo.last_customer_message_at = new Date(msg.timestampMs).toISOString();

  if (convo.status !== 'bot') return; // an agent owns it — console polling picks it up

  if (msg.text === null) {
    await escalateConversation(env, convo, 'unsupported_media');
    await sendBotMessage(env, customer.wa_phone, convo.id, await handoverText(env,
      "Thanks for sending that through! I'm passing you to our team — they'll take a look and reply here shortly."));
    return;
  }
  await runBotTurn(env, convo, customer, msg.text);
}

// Sum today's AI spend (UTC day) across BOTH ledgers: bot turns live on
// cs_messages, console AI (polish / recommend / handover summaries) on
// cs_ai_usage. Cheap at pilot volumes; `cost_usd=gt.0` keeps it to rows that
// actually hit a model.
async function todaySpendUsd(env) {
  const since = new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
  const [bot, console_] = await Promise.all([
    sbRows(env, `cs_messages?created_at=gte.${since}T00:00:00Z&cost_usd=gt.0&select=cost_usd&limit=20000`),
    sbRows(env, `cs_ai_usage?created_at=gte.${since}T00:00:00Z&cost_usd=gt.0&select=cost_usd&limit=20000`)
      .catch(() => []),   // table may predate migration 003 — never block the bot on it
  ]);
  return [...bot, ...console_].reduce((sum, r) => sum + (Number(r.cost_usd) || 0), 0);
}

// The one cap check every AI path shares. cap=0 disables. Previously only the
// bot path was guarded, so a supervisor clicking Suggest could spend past the
// ceiling all afternoon.
async function spendCapReached(env) {
  const cap = Number(await getSetting(env, 'daily_spend_cap_usd', 25)) || 0;
  if (cap <= 0) return { capped: false, cap };
  return { capped: (await todaySpendUsd(env)) >= cap, cap };
}

// Ledger row for every non-bot AI call (bot turns are recorded on the message
// itself in sendBotMessage). Best-effort: a ledger hiccup never fails the call.
async function recordAiUsage(env, path, aiResult, extras = {}) {
  try {
    await sbInsert(env, 'cs_ai_usage', {
      path, model: aiResult?.model || null,
      tokens_in: aiResult?.tokensIn || 0, tokens_out: aiResult?.tokensOut || 0,
      cost_usd: aiResult?.costUsd || 0,
      conversation_id: extras.conversationId || null, agent_id: extras.agentId || null,
    });
  } catch (e) { logErr(`recordAiUsage ${path}`, e); }
}

// The bot's handover line, business-hours aware: inside hours it says the team
// will reply shortly; outside hours it sends the supervisor-editable
// no_agent_message so the customer isn't promised a reply nobody will send.
async function handoverText(env, fallback) {
  try {
    const cfg = await getSetting(env, 'business_hours_json', null);
    if (!isWithinBusinessHours(cfg)) {
      const msg = await getSetting(env, 'no_agent_message', null);
      if (msg && String(msg).trim()) return String(msg);
    }
  } catch (e) { logErr('handoverText', e); }
  return fallback;
}

async function runBotTurn(env, convo, customer, text) {
  // Layer 1: deterministic triggers that must never depend on model judgment.
  const hard = deterministicEscalation(text, convo.bot_failures);
  if (hard.escalate) {
    await escalateConversation(env, convo, hard.reason);
    await sendBotMessage(env, customer.wa_phone, convo.id, await handoverText(env,
      "I'm passing you to our team now — they'll reply here shortly. Thank you for your patience!"));
    return;
  }

  // Layer 1.5: daily spend cap. If today's AI spend has hit the cap, stop
  // calling the model and hand to the team. The handover uses no AI (noAI
  // skips the summary), so it costs nothing — a hard ceiling that a spammer
  // or a runaway loop cannot push past. `daily_spend_cap_usd`=0 disables it;
  // change it from Admin → Settings.
  const { capped, cap } = await spendCapReached(env);
  if (capped) {
    logErr('daily-cap', `AI spend cap $${cap} reached — routing to a human`);
    await escalateConversation(env, convo, 'daily_cap', null, { noAI: true });
    await sendBotMessage(env, customer.wa_phone, convo.id, await handoverText(env,
      "Thanks for your message! I'm connecting you with our team, who'll reply here as soon as they can."));
    return;
  }

  // Layer 2: the model answers from the knowledge base, or asks to escalate.
  let result;
  try {
    const history = await sbRows(env,
      `cs_messages?conversation_id=eq.${convo.id}&select=direction,sender_type,body&order=created_at.asc`);
    result = await botReply(env, historyToTurns(history));
  } catch (e) {
    logErr('botReply', e);
    await escalateConversation(env, convo, 'bot_error');
    await sendBotMessage(env, customer.wa_phone, convo.id, await handoverText(env,
      "I'm passing you to our team — they'll reply here shortly."));
    return;
  }

  const d = result.data;
  const patch = { language: d.language };
  if (d.escalate) {
    await sendBotMessage(env, customer.wa_phone, convo.id, d.reply, result);
    await escalateConversation(env, convo, d.escalation_reason || 'bot_requested', d.category);
    return;
  }
  patch.bot_failures = d.answered ? 0 : (convo.bot_failures || 0) + 1;
  await sb(env, `cs_conversations?id=eq.${convo.id}`, { method: 'PATCH', body: patch });
  await sendBotMessage(env, customer.wa_phone, convo.id, d.reply, result);
  // Two consecutive no-answers → next turn escalates via deterministicEscalation.
  if (patch.bot_failures >= MAX_BOT_FAILURES) {
    await escalateConversation(env, { ...convo, ...patch }, 'bot_failed_twice');
    await sendBotMessage(env, customer.wa_phone, convo.id, await handoverText(env,
      "I don't want to keep you going in circles — I'm passing you to our team, they'll reply here shortly."));
  }
}

async function sendBotMessage(env, to, conversationId, body, aiResult = null) {
  const sent = await sendText(env, to, body);
  await sbInsert(env, 'cs_messages', {
    conversation_id: conversationId, direction: 'outbound', sender_type: 'bot', body,
    wa_message_id: sent.waMessageId || null, status: sent.ok ? 'ok' : 'send_failed',
    ai_model: aiResult?.model || null, tokens_in: aiResult?.tokensIn || 0,
    tokens_out: aiResult?.tokensOut || 0, cost_usd: aiResult?.costUsd || 0,
  });
  if (!sent.ok) await sbInsert(env, 'cs_events', {
    conversation_id: conversationId, type: 'send_failed', actor: 'bot', data: { error: sent.error },
  });
}

async function escalateConversation(env, convo, reason, category = null, opts = {}) {
  const patch = {
    status: 'queued', escalated_at: new Date().toISOString(), escalation_reason: reason,
    ...(category ? { category } : {}),
  };
  // Handover summary for the agent — best effort, never blocks the escalation.
  // opts.noAI skips it (the daily-cap handover must cost nothing).
  if (!opts.noAI) {
    try {
      const history = await sbRows(env,
        `cs_messages?conversation_id=eq.${convo.id}&select=direction,sender_type,body&order=created_at.asc`);
      if (history.length) {
        const s = await summarizeConversation(env, historyToTurns(history));
        patch.summary = s.data.summary;
        if (!patch.category) patch.category = s.data.category;
        await recordAiUsage(env, 'summary', s, { conversationId: convo.id });
      }
    } catch (e) { logErr('summarize', e); }
  }
  await sb(env, `cs_conversations?id=eq.${convo.id}`, { method: 'PATCH', body: patch });
  await sbInsert(env, 'cs_events', {
    conversation_id: convo.id, type: 'escalated', actor: 'bot', data: { reason },
  });
  // Make it loud: email the CS team (env-gated, best-effort — see notify.js).
  try {
    const cust = (await sbRows(env,
      `cs_customers?id=eq.${convo.customer_id}&select=wa_phone,name&limit=1`))[0] || {};
    await sendEscalationAlert(env, {
      customerName: cust.name || null, customerPhone: cust.wa_phone || '?',
      reason, summary: patch.summary || null, conversationId: convo.id,
    });
  } catch (e) { logErr('escalation-alert', e); }
}

// ── Auth ──────────────────────────────────────────────────────────────────────
route('POST', '/auth/login', null, async (req, env) => {
  const { email, password } = await req.json().catch(() => ({}));
  if (!email || !password) return json({ error: 'email and password required' }, 400);
  const users = await sbRows(env, `cs_users?email=eq.${encodeURIComponent(email.toLowerCase())}&active=eq.true&select=*&limit=1`);
  const user = users[0];
  if (!user || !(await verifyPassword(password, user.pw_salt, user.pw_hash))) {
    return json({ error: 'Invalid email or password' }, 401);
  }
  const { token, expiresAt } = await issueSessionToken(env, user);
  return json({ token, expiresAt, user: { id: user.id, email: user.email, name: user.name, role: user.role } });
});

// One-time first-supervisor creation, gated on ADMIN_PASSWORD + empty cs_users.
route('POST', '/auth/bootstrap', null, async (req, env) => {
  const { adminPassword, email, name, password } = await req.json().catch(() => ({}));
  if (!env.ADMIN_PASSWORD || adminPassword !== env.ADMIN_PASSWORD) return json({ error: 'forbidden' }, 403);
  const existing = await sbRows(env, 'cs_users?select=id&limit=1');
  if (existing.length) return json({ error: 'users already exist — ask a supervisor to add you' }, 409);
  if (!email || !name || !password) return json({ error: 'email, name, password required' }, 400);
  const salt = randomSaltHex();
  const user = await sbInsert(env, 'cs_users', {
    email: email.toLowerCase(), name, role: 'supervisor',
    pw_salt: salt, pw_hash: await pbkdf2Hex(password, salt),
  });
  return json({ ok: true, user: { id: user.id, email: user.email, role: user.role } });
});

// ── Agent console ─────────────────────────────────────────────────────────────
route('GET', '/agent/queue', 'agent', async (req, env) => {
  const convos = await sbRows(env,
    'cs_conversations?status=neq.closed&select=*,cs_customers(wa_phone,name,country)&order=escalated_at.desc.nullslast,created_at.desc&limit=200');
  return json({ conversations: convos });
});

route('GET', '/agent/conversations/:id', 'agent', async (req, env, ctx, params) => {
  const convos = await sbRows(env,
    `cs_conversations?id=eq.${params.id}&select=*,cs_customers(wa_phone,name,country)&limit=1`);
  if (!convos.length) return json({ error: 'not found' }, 404);
  const messages = await sbRows(env,
    `cs_messages?conversation_id=eq.${params.id}&select=*&order=created_at.asc`);
  return json({
    conversation: convos[0], messages,
    withinWindow: withinServiceWindow(convos[0].last_customer_message_at),
  });
});

route('POST', '/agent/conversations/:id/claim', 'agent', async (req, env, ctx, params, session) => {
  await sb(env, `cs_conversations?id=eq.${params.id}`, {
    method: 'PATCH', body: { status: 'assigned', assigned_agent_id: session.userId },
  });
  await sbInsert(env, 'cs_events', {
    conversation_id: params.id, type: 'claimed', actor: session.userId, data: {},
  });
  return json({ ok: true });
});

route('POST', '/agent/conversations/:id/recommend', 'agent', async (req, env, ctx, params, session) => {
  const { capped, cap } = await spendCapReached(env);
  if (capped) return json({ error: `Daily AI spend cap ($${cap}) reached — suggestions are paused. A supervisor can raise it in Settings.` }, 429);
  const history = await sbRows(env,
    `cs_messages?conversation_id=eq.${params.id}&select=direction,sender_type,body&order=created_at.asc`);
  const turns = historyToTurns(history);
  if (!turns.length) return json({ error: 'no customer messages yet' }, 400);
  const result = await recommendReply(env, turns);
  await recordAiUsage(env, 'recommend', result, { conversationId: params.id, agentId: session.userId });
  return json({ reply: result.data.reply, notes: result.data.notes, model: result.model });
});

route('POST', '/agent/polish', 'agent', async (req, env, ctx, params, session) => {
  const { draft, conversationId } = await req.json().catch(() => ({}));
  if (!draft || !draft.trim()) return json({ error: 'draft required' }, 400);
  const { capped, cap } = await spendCapReached(env);
  if (capped) return json({
    error: `Daily AI spend cap ($${cap}) reached — polish is paused, but you can still send your draft as-is.`,
    capReached: true,
  }, 429);
  let lastCustomer = null;
  if (conversationId) {
    const rows = await sbRows(env,
      `cs_messages?conversation_id=eq.${conversationId}&direction=eq.inbound&select=body&order=created_at.desc&limit=1`);
    lastCustomer = rows[0]?.body || null;
  }
  const result = await polishReply(env, draft, lastCustomer);
  await recordAiUsage(env, 'polish', result, { conversationId: conversationId || null, agentId: session.userId });
  return json({ ...result.data, model: result.model });
});

route('POST', '/agent/send', 'agent', async (req, env, ctx, params, session) => {
  const { conversationId, body, draftOriginal, draftPolished, recommendationText, recommendationAction } =
    await req.json().catch(() => ({}));
  if (!conversationId || !body || !body.trim()) return json({ error: 'conversationId and body required' }, 400);

  const convos = await sbRows(env,
    `cs_conversations?id=eq.${conversationId}&select=*,cs_customers(wa_phone)&limit=1`);
  const convo = convos[0];
  if (!convo) return json({ error: 'conversation not found' }, 404);
  if (convo.status === 'closed') return json({ error: 'conversation is closed' }, 409);
  if (!withinServiceWindow(convo.last_customer_message_at)) {
    return json({ error: 'Outside the 24-hour service window — a template message is required. Ask your supervisor.', outsideWindow: true }, 409);
  }

  const sent = await sendText(env, convo.cs_customers.wa_phone, body.trim());
  const message = await sbInsert(env, 'cs_messages', {
    conversation_id: conversationId, direction: 'outbound', sender_type: 'agent',
    agent_id: session.userId, body: body.trim(),
    draft_original: draftOriginal || null, draft_polished: draftPolished || null,
    recommendation_text: recommendationText || null, recommendation_action: recommendationAction || null,
    wa_message_id: sent.waMessageId || null, status: sent.ok ? 'ok' : 'send_failed',
  });
  const patch = {};
  if (!convo.first_agent_reply_at) patch.first_agent_reply_at = new Date().toISOString();
  if (convo.status === 'queued') { patch.status = 'assigned'; patch.assigned_agent_id = session.userId; }
  if (Object.keys(patch).length) await sb(env, `cs_conversations?id=eq.${conversationId}`, { method: 'PATCH', body: patch });
  if (!sent.ok) return json({ error: `WhatsApp send failed: ${sent.error}`, message }, 502);
  return json({ ok: true, message });
});

route('POST', '/agent/conversations/:id/close', 'agent', async (req, env, ctx, params, session) => {
  const { category } = await req.json().catch(() => ({}));
  if (!['availability', 'refund', 'complaint', 'hours', 'other'].includes(category)) {
    return json({ error: 'valid category required' }, 400);
  }
  await sb(env, `cs_conversations?id=eq.${params.id}`, {
    method: 'PATCH', body: { status: 'closed', category, closed_at: new Date().toISOString() },
  });
  await sbInsert(env, 'cs_events', {
    conversation_id: params.id, type: 'closed', actor: session.userId, data: { category },
  });
  return json({ ok: true });
});

route('GET', '/agent/stores', 'agent', async (req, env) => {
  const q = new URL(req.url).searchParams.get('q');
  let path = 'cs_stores?active=eq.true&select=*&order=country.asc,name.asc';
  if (q) path += `&or=(name.ilike.*${encodeURIComponent(q)}*,mall.ilike.*${encodeURIComponent(q)}*,city.ilike.*${encodeURIComponent(q)}*)`;
  return json({ stores: await sbRows(env, path) });
});

route('GET', '/agent/canned', 'agent', async (req, env) =>
  json({ flows: await sbRows(env, 'cs_canned_flows?active=eq.true&select=*&order=sort_order.asc') }));

// ── Supervisor admin ──────────────────────────────────────────────────────────
function crud(name, table, orderBy) {
  route('GET', `/admin/${name}`, 'supervisor', async (req, env) =>
    json({ rows: await sbRows(env, `${table}?select=*&order=${orderBy}`) }));
  route('POST', `/admin/${name}`, 'supervisor', async (req, env) => {
    const body = await req.json().catch(() => null);
    if (!body) return json({ error: 'body required' }, 400);
    invalidateKbCache();
    return json({ row: await sbInsert(env, table, body) });
  });
  route('PUT', `/admin/${name}/:id`, 'supervisor', async (req, env, ctx, params) => {
    const body = await req.json().catch(() => null);
    if (!body) return json({ error: 'body required' }, 400);
    delete body.id;
    const res = await sb(env, `${table}?id=eq.${params.id}`, { method: 'PATCH', body });
    invalidateKbCache();
    return res.ok ? json({ ok: true }) : json({ error: await res.text() }, 500);
  });
  route('DELETE', `/admin/${name}/:id`, 'supervisor', async (req, env, ctx, params) => {
    const res = await sb(env, `${table}?id=eq.${params.id}`, { method: 'DELETE' });
    invalidateKbCache();
    return res.ok ? json({ ok: true }) : json({ error: await res.text() }, 500);
  });
}
crud('stores', 'cs_stores', 'country.asc,name.asc');
crud('faqs', 'cs_faqs', 'created_at.asc');
crud('canned', 'cs_canned_flows', 'sort_order.asc');

// Knowledge docs are versioned: saving appends a new version, never overwrites.
route('GET', '/admin/kb', 'supervisor', async (req, env) => {
  const docs = {};
  for (const key of ['tone', 'returns_policy']) {
    const rows = await sbRows(env, `cs_kb_docs?key=eq.${key}&select=content,version,updated_by,created_at&order=version.desc&limit=1`);
    docs[key] = rows[0] || null;
  }
  return json({ docs });
});
route('PUT', '/admin/kb', 'supervisor', async (req, env, ctx, params, session) => {
  const { key, content } = await req.json().catch(() => ({}));
  if (!['tone', 'returns_policy'].includes(key) || typeof content !== 'string') {
    return json({ error: 'key (tone|returns_policy) and content required' }, 400);
  }
  const rows = await sbRows(env, `cs_kb_docs?key=eq.${key}&select=version&order=version.desc&limit=1`);
  const users = await sbRows(env, `cs_users?id=eq.${session.userId}&select=email&limit=1`);
  const row = await sbInsert(env, 'cs_kb_docs', {
    key, version: (rows[0]?.version || 0) + 1, content, updated_by: users[0]?.email || null,
  });
  invalidateKbCache();
  return json({ row });
});

route('GET', '/admin/users', 'supervisor', async (req, env) =>
  json({ users: await sbRows(env, 'cs_users?select=id,email,name,role,active,created_at&order=created_at.asc') }));
route('POST', '/admin/users', 'supervisor', async (req, env) => {
  const { email, name, role, password } = await req.json().catch(() => ({}));
  if (!email || !name || !password || !['agent', 'supervisor'].includes(role)) {
    return json({ error: 'email, name, role (agent|supervisor), password required' }, 400);
  }
  const salt = randomSaltHex();
  const user = await sbInsert(env, 'cs_users', {
    email: email.toLowerCase(), name, role, pw_salt: salt, pw_hash: await pbkdf2Hex(password, salt),
  });
  return json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
});
route('PUT', '/admin/users/:id', 'supervisor', async (req, env, ctx, params) => {
  const { active, password, role } = await req.json().catch(() => ({}));
  const patch = {};
  if (typeof active === 'boolean') patch.active = active;
  if (role && ['agent', 'supervisor'].includes(role)) patch.role = role;
  if (password) { patch.pw_salt = randomSaltHex(); patch.pw_hash = await pbkdf2Hex(password, patch.pw_salt); }
  if (!Object.keys(patch).length) return json({ error: 'nothing to update' }, 400);
  const res = await sb(env, `cs_users?id=eq.${params.id}`, { method: 'PATCH', body: patch });
  return res.ok ? json({ ok: true }) : json({ error: await res.text() }, 500);
});

route('GET', '/admin/settings', 'supervisor', async (req, env) =>
  json({ settings: await sbRows(env, 'cs_settings?select=*&order=key.asc') }));
route('PUT', '/admin/settings', 'supervisor', async (req, env) => {
  const { key, value } = await req.json().catch(() => ({}));
  if (!key) return json({ error: 'key required' }, 400);
  const res = await sb(env, `cs_settings?key=eq.${encodeURIComponent(key)}`, { method: 'PATCH', body: { value } });
  return res.ok ? json({ ok: true }) : json({ error: await res.text() }, 500);
});

// ── Costs ─────────────────────────────────────────────────────────────────────
// One breakdown used by both the supervisor console and the /mc pulls: bot
// turns from cs_messages, console AI (polish/recommend/summary) from cs_ai_usage.
async function spendBreakdown(env, sinceIso, untilIso = null) {
  const range = `created_at=gte.${sinceIso}${untilIso ? `&created_at=lt.${untilIso}` : ''}`;
  const [bot, console_] = await Promise.all([
    sbFetchAll(env, `cs_messages?${range}&cost_usd=gt.0&select=cost_usd,tokens_in,tokens_out,ai_model`),
    sbFetchAll(env, `cs_ai_usage?${range}&select=cost_usd,tokens_in,tokens_out,model,path`).catch(() => []),
  ]);
  const byPath = { bot: { calls: 0, cost_usd: 0 }, polish: { calls: 0, cost_usd: 0 }, recommend: { calls: 0, cost_usd: 0 }, summary: { calls: 0, cost_usd: 0 } };
  for (const r of bot) { byPath.bot.calls++; byPath.bot.cost_usd += Number(r.cost_usd) || 0; }
  for (const r of console_) {
    const p = byPath[r.path] || (byPath[r.path] = { calls: 0, cost_usd: 0 });
    p.calls++; p.cost_usd += Number(r.cost_usd) || 0;
  }
  let total = 0;
  for (const k of Object.keys(byPath)) { byPath[k].cost_usd = Math.round(byPath[k].cost_usd * 10000) / 10000; total += byPath[k].cost_usd; }
  return { total_usd: Math.round(total * 10000) / 10000, by_path: byPath };
}

route('GET', '/admin/costs', 'supervisor', async (req, env) => {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  const [todayB, monthB, cap] = await Promise.all([
    spendBreakdown(env, `${today}T00:00:00Z`),
    spendBreakdown(env, `${monthStart}T00:00:00Z`),
    getSetting(env, 'daily_spend_cap_usd', 25),
  ]);
  return json({ today: todayB, month: monthB, daily_cap_usd: Number(cap) || 0 });
});

// ── /mc — read-only pulls for Mission Control + Jack ─────────────────────────
// Gated on a shared secret, NOT a console session: the callers are sibling
// workers, and this key can't read conversations — only aggregates. With
// CS_METRICS_KEY unset the endpoints don't exist (404), so nothing changes
// until the secret is deliberately created on both sides.
function mcAuthorized(req, env) {
  return !!env.CS_METRICS_KEY && req.headers.get('X-CS-Metrics-Key') === env.CS_METRICS_KEY;
}

route('GET', '/mc/costs', null, async (req, env) => {
  if (!env.CS_METRICS_KEY) return json({ error: 'not found' }, 404);
  if (!mcAuthorized(req, env)) return json({ error: 'unauthorised' }, 401);
  const m = /^(\d{4})-(\d{2})$/.exec(new URL(req.url).searchParams.get('month') || '');
  const now = new Date();
  const y = m ? Number(m[1]) : now.getUTCFullYear();
  const mm = m ? Number(m[2]) : now.getUTCMonth() + 1;
  const start = new Date(Date.UTC(y, mm - 1, 1)).toISOString();
  const end = new Date(Date.UTC(y, mm, 1)).toISOString();
  const breakdown = await spendBreakdown(env, start, end);
  return json({ ok: true, month: `${y}-${String(mm).padStart(2, '0')}`, amount_usd: breakdown.total_usd, by_path: breakdown.by_path });
});

route('GET', '/mc/status', null, async (req, env) => {
  if (!env.CS_METRICS_KEY) return json({ error: 'not found' }, 404);
  if (!mcAuthorized(req, env)) return json({ error: 'unauthorised' }, 401);
  const today = new Date().toISOString().slice(0, 10);
  const [queued, open, events, todaySpend] = await Promise.all([
    sbRows(env, 'cs_conversations?status=eq.queued&select=id,escalated_at,escalation_reason&order=escalated_at.asc&limit=200'),
    sbRows(env, 'cs_conversations?status=neq.closed&select=id&limit=1000'),
    sbRows(env, `cs_events?type=eq.escalated&created_at=gte.${today}T00:00:00Z&select=data&limit=1000`).catch(() => []),
    todaySpendUsd(env),
  ]);
  const reasons = {};
  for (const e of events) { const r = e.data?.reason || 'unknown'; reasons[r] = (reasons[r] || 0) + 1; }
  const oldest = queued[0]?.escalated_at || null;
  return json({
    ok: true,
    queue_depth: queued.length,
    oldest_waiting_minutes: oldest ? Math.round((Date.now() - Date.parse(oldest)) / 60000) : null,
    open_conversations: open.length,
    escalations_today: events.length,
    escalations_today_by_reason: reasons,
    ai_spend_today_usd: Math.round(todaySpend * 10000) / 10000,
  });
});

// ── Reports & export ──────────────────────────────────────────────────────────
function rangeFilter(url) {
  const from = url.searchParams.get('from') || '1970-01-01';
  const to = url.searchParams.get('to') || '2100-01-01';
  return { from, to, filter: `created_at=gte.${from}&created_at=lte.${to}T23:59:59` };
}

route('GET', '/admin/reports', 'supervisor', async (req, env) => {
  const { from, to, filter } = rangeFilter(new URL(req.url));
  const convos = await sbFetchAll(env, `cs_conversations?${filter}&select=id,status,category,escalated_at,first_agent_reply_at,created_at&order=created_at.asc`);
  // Agent messages are ranged by their own created_at, not the conversation's.
  const agentMsgs = await sbFetchAll(env,
    `cs_messages?${filter}&sender_type=eq.agent&select=conversation_id,draft_original,draft_polished,recommendation_action,body&order=created_at.asc`);

  const total = convos.length;
  const escalated = convos.filter(c => c.escalated_at).length;
  const categories = {};
  for (const c of convos) categories[c.category || 'uncategorised'] = (categories[c.category || 'uncategorised'] || 0) + 1;

  const responseTimes = convos
    .filter(c => c.escalated_at && c.first_agent_reply_at)
    .map(c => Date.parse(c.first_agent_reply_at) - Date.parse(c.escalated_at))
    .filter(ms => Number.isFinite(ms) && ms >= 0);
  const avgFirstReplyMins = responseTimes.length
    ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length / 60000) : null;

  const polished = agentMsgs.filter(m => m.draft_polished && m.draft_original && m.draft_polished !== m.draft_original).length;
  const recActions = { sent: 0, edited: 0, ignored: 0 };
  for (const m of agentMsgs) if (m.recommendation_action) recActions[m.recommendation_action]++;
  const recTotal = recActions.sent + recActions.edited + recActions.ignored;

  return json({
    range: { from, to },
    conversations: { total, escalated, botHandledPct: total ? Math.round(((total - escalated) / total) * 100) : null },
    avgFirstHumanReplyMins: avgFirstReplyMins,
    categories,
    polishing: {
      agentMessages: agentMsgs.length, aiEdited: polished,
      aiEditedPct: agentMsgs.length ? Math.round((polished / agentMsgs.length) * 100) : null,
      recommendations: recActions,
      recommendationAcceptancePct: recTotal ? Math.round(((recActions.sent + recActions.edited) / recTotal) * 100) : null,
    },
  });
});

// Legal-review export: full conversations (with complete message lineage) for
// a date range, optionally filtered to one phone number. JSON or CSV.
route('GET', '/admin/export', 'supervisor', async (req, env) => {
  const url = new URL(req.url);
  const { from, to, filter } = rangeFilter(url);
  const phone = url.searchParams.get('phone');

  let convos = await sbFetchAll(env,
    `cs_conversations?${filter}&select=*,cs_customers(wa_phone,name,country)&order=created_at.asc`);
  if (phone) convos = convos.filter(c => c.cs_customers?.wa_phone === phone.replace(/^\+/, ''));

  const out = [];
  for (const c of convos) {
    const messages = await sbRows(env, `cs_messages?conversation_id=eq.${c.id}&select=*&order=created_at.asc`);
    out.push({ conversation: c, messages });
  }

  if (url.searchParams.get('format') === 'csv') {
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['conversation_id,customer_phone,timestamp,direction,sender,body,draft_original,draft_polished,recommendation_action'];
    for (const { conversation, messages } of out) {
      for (const m of messages) {
        lines.push([conversation.id, conversation.cs_customers?.wa_phone, m.created_at, m.direction,
          m.sender_type, m.body, m.draft_original, m.draft_polished, m.recommendation_action].map(esc).join(','));
      }
    }
    return new Response(lines.join('\n'), {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': `attachment; filename="elc-cs-export-${from}-to-${to}.csv"`,
      },
    });
  }
  return json({ range: { from, to }, exportedAt: new Date().toISOString(), conversations: out });
});

// ── Dispatch ──────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsFor(request.headers.get('Origin'), env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const match = matchRoute(request.method, url.pathname);
    if (!match) return json({ error: 'not found' }, 404, cors);

    try {
      if (match.route.auth) {
        const session = await sessionFromRequest(request, env);
        if (!session) return json({ error: 'unauthorised' }, 401, cors);
        if (match.route.auth === 'supervisor' && session.role !== 'supervisor') {
          return json({ error: 'supervisor role required' }, 403, cors);
        }
        var res = await match.route.handler(request, env, ctx, match.params, session);
      } else {
        var res = await match.route.handler(request, env, ctx, match.params, null);
      }
      // Layer CORS headers onto whatever the handler returned.
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(cors)) headers.set(k, v);
      return new Response(res.body, { status: res.status, headers });
    } catch (e) {
      logErr(`${request.method} ${url.pathname}`, e);
      return json({ error: 'internal error' }, 500, cors);
    }
  },
};

export { ROUTES, matchRoute }; // exported for unit tests
