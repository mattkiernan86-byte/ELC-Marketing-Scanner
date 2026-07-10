// ─── WhatsApp Business Platform (Cloud API) ──────────────────────────────────
// Inbound: webhook verification (GET hub.challenge) + X-Hub-Signature-256
// validation + payload parsing. Outbound: free-form text within the 24-hour
// customer-service window, template messages outside it.
import { logErr } from './log.js';

export const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Free-form replies are only allowed within 24h of the customer's last message.
export function withinServiceWindow(lastCustomerMessageAt, now = Date.now()) {
  if (!lastCustomerMessageAt) return false;
  const t = typeof lastCustomerMessageAt === 'number'
    ? lastCustomerMessageAt : Date.parse(lastCustomerMessageAt);
  if (!Number.isFinite(t)) return false;
  return now - t < SERVICE_WINDOW_MS;
}

// Meta signs the raw body with the app secret: X-Hub-Signature-256: sha256=<hex>.
export async function verifyWebhookSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret) return true; // not configured yet — allow, but the worker logs it
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const expected = 'sha256=' + [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (expected.length !== signatureHeader.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signatureHeader.charCodeAt(i);
  return diff === 0;
}

// Flattens a webhook payload into [{ from, profileName, waMessageId, type,
// text, timestampMs }]. Non-text messages come back with text=null so the
// caller can store a placeholder and escalate.
export function parseInboundMessages(payload) {
  const out = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const contacts = {};
      for (const c of value.contacts || []) contacts[c.wa_id] = c.profile?.name || null;
      for (const m of value.messages || []) {
        out.push({
          from: m.from,
          profileName: contacts[m.from] || null,
          waMessageId: m.id,
          type: m.type,
          text: m.type === 'text' ? (m.text?.body ?? '') : null,
          timestampMs: m.timestamp ? parseInt(m.timestamp, 10) * 1000 : Date.now(),
        });
      }
    }
  }
  return out;
}

// UAE numbers start 971, Qatar 974 — used only to prefill customer country.
export function countryFromPhone(waPhone) {
  if (/^971/.test(waPhone)) return 'AE';
  if (/^974/.test(waPhone)) return 'QA';
  return null;
}

// Send a free-form text message. Returns { ok, waMessageId, error }.
export async function sendText(env, to, body) {
  try {
    const res = await fetch(`${GRAPH_BASE}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logErr('sendText', `HTTP ${res.status} ${JSON.stringify(data.error || data)}`);
      return { ok: false, error: data.error?.message || `HTTP ${res.status}` };
    }
    return { ok: true, waMessageId: data.messages?.[0]?.id || null };
  } catch (e) { logErr('sendText', e); return { ok: false, error: e.message }; }
}

// Send an approved template message (required outside the 24h window).
// The template must be created + approved in Meta Business Manager first.
export async function sendTemplate(env, to, templateName, langCode = 'en') {
  try {
    const res = await fetch(`${GRAPH_BASE}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: { name: templateName, language: { code: langCode } },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data.error?.message || `HTTP ${res.status}` };
    return { ok: true, waMessageId: data.messages?.[0]?.id || null };
  } catch (e) { logErr('sendTemplate', e); return { ok: false, error: e.message }; }
}
