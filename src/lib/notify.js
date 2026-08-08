// ─── Escalation notifications: make the queue loud ───────────────────────────
// Before this module, an escalated customer sat in a queue only a 5-second
// browser poll could see — no open console tab meant silence inside a 24-hour
// reply window. Now every escalation emails the CS team via Resend (the same
// provider Shift uses), best-effort and env-gated:
//   RESEND_KEY     — Resend API key (missing → quiet no-op)
//   CS_ALERT_TO    — comma-separated recipient list (missing → quiet no-op)
//   CS_ALERT_FROM  — verified sender, e.g. "ELC CS <cs-alerts@yourdomain.com>"
// Never throws: a notification failure must never break the escalation itself.
import { logErr } from './log.js';

const REASON_LABEL = {
  human_requested: 'Customer asked for a human',
  complaint: 'Complaint',
  legal: 'Legal mention',
  safety: 'Safety issue',
  refund_dispute: 'Refund dispute',
  unsupported_media: 'Sent media the bot can’t handle',
  bot_requested: 'Bot handed over',
  bot_failed_twice: 'Bot couldn’t answer twice',
  bot_error: 'Bot error',
  stock_guard: 'Stock question',
  daily_cap: 'Daily AI spend cap reached',
};

export async function sendEscalationAlert(env, { customerName, customerPhone, reason, summary, conversationId }) {
  if (!env.RESEND_KEY || !env.CS_ALERT_TO) return { ok: false, reason: 'not configured' };
  const to = String(env.CS_ALERT_TO).split(',').map(s => s.trim()).filter(Boolean);
  if (!to.length) return { ok: false, reason: 'not configured' };

  const who = customerName ? `${customerName} (+${customerPhone})` : `+${customerPhone}`;
  const label = REASON_LABEL[reason] || reason || 'Escalated';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const html =
    `<div style="font-family:sans-serif;font-size:14px;line-height:1.5">` +
    `<p><strong>${esc(label)}</strong> &mdash; a WhatsApp customer is waiting for a human.</p>` +
    `<p><strong>Customer:</strong> ${esc(who)}<br>` +
    `<strong>Reason:</strong> ${esc(reason || '-')}` +
    (summary ? `<br><strong>Summary:</strong> ${esc(summary)}` : '') + `</p>` +
    `<p>Open the console to claim it: <a href="https://elcapp-cs.netlify.app">elcapp-cs.netlify.app</a>` +
    (conversationId ? ` <span style="color:#888">(conversation ${esc(conversationId)})</span>` : '') + `</p>` +
    `<p style="color:#888;font-size:12px">The 24-hour WhatsApp reply window is ticking from the customer's last message.</p></div>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.RESEND_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.CS_ALERT_FROM || 'ELC CS <onboarding@resend.dev>',
        to,
        subject: `🔔 CS escalation — ${label} — ${who}`,
        html,
      }),
    });
    if (!res.ok) { logErr('escalation-alert', `Resend ${res.status}: ${await res.text()}`); return { ok: false }; }
    return { ok: true };
  } catch (e) { logErr('escalation-alert', e); return { ok: false }; }
}
