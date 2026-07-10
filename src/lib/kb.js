// ─── Customer-facing knowledge context ───────────────────────────────────────
// One shared context powers three things identically: bot answers, agent
// recommended replies, and polish consistency. It is built ONLY from cs_*
// tables — never from Jack's internal policy corpus (policy_chunks etc.),
// which contains staff-only HR content that must never reach a customer.
import { sbRows } from './supabase.js';
import { logErr } from './log.js';

const KB_TTL = 5 * 60 * 1000;
let kbCache = null;
let kbCacheTime = 0;

export function invalidateKbCache() { kbCache = null; }

async function latestDoc(env, key) {
  const rows = await sbRows(env, `cs_kb_docs?key=eq.${key}&select=content,version&order=version.desc&limit=1`);
  return rows[0]?.content || null;
}

export async function getSetting(env, key, fallback = null) {
  try {
    const rows = await sbRows(env, `cs_settings?key=eq.${key}&select=value`);
    return rows.length ? rows[0].value : fallback;
  } catch (e) { logErr(`getSetting ${key}`, e); return fallback; }
}

// Assembles the full knowledge context string. Cached in-isolate for 5 min;
// admin saves call invalidateKbCache().
export async function getKnowledgeContext(env) {
  const now = Date.now();
  if (kbCache && (now - kbCacheTime) < KB_TTL) return kbCache;

  const [tone, policy, stores, faqs] = await Promise.all([
    latestDoc(env, 'tone').catch(e => { logErr('kb tone', e); return null; }),
    latestDoc(env, 'returns_policy').catch(e => { logErr('kb policy', e); return null; }),
    sbRows(env, 'cs_stores?active=eq.true&select=name,mall,city,country,phone,hours&order=country.asc,name.asc').catch(e => { logErr('kb stores', e); return []; }),
    sbRows(env, 'cs_faqs?active=eq.true&select=question,answer,language&order=created_at.asc').catch(e => { logErr('kb faqs', e); return []; }),
  ]);

  let ctx = '';
  ctx += `TONE OF VOICE GUIDE:\n${tone || '(No tone document uploaded yet — default to warm, helpful, family-friendly British English; use "we"; no slang; light emoji only in greetings.)'}\n\n`;
  ctx += `RETURNS & REFUNDS POLICY (quote accurately; NEVER improvise or extend this policy — if the answer is not clearly here, escalate):\n${policy || '(No policy document uploaded yet — do NOT answer policy questions; escalate them to the team.)'}\n\n`;

  ctx += 'STORE DIRECTORY:\n';
  if (stores.length === 0) ctx += '(No stores loaded yet.)\n';
  for (const s of stores) {
    ctx += `- ${s.name}${s.mall ? `, ${s.mall}` : ''}${s.city ? `, ${s.city}` : ''} (${s.country})` +
           `${s.phone ? ` — phone ${s.phone}` : ''}${s.hours ? ` — hours: ${s.hours}` : ''}\n`;
  }
  ctx += '\nFAQs:\n';
  if (faqs.length === 0) ctx += '(No FAQs loaded yet.)\n';
  for (const f of faqs) ctx += `Q [${f.language}]: ${f.question}\nA: ${f.answer}\n\n`;

  kbCache = ctx;
  kbCacheTime = now;
  return ctx;
}
