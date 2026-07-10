// ─── Deterministic escalation triggers ───────────────────────────────────────
// These run BEFORE the model sees the message: certain categories must never
// depend on model judgment (legal exposure is why this project exists). The
// model's own escalate flag is a second, softer layer on top.

const HUMAN_REQUEST = [
  /\b(human|agent|real person|someone|staff|manager|supervisor)\b.*\b(talk|speak|chat|connect|transfer)\b/i,
  /\b(talk|speak|chat|connect|transfer)\b.*\b(human|agent|real person|someone|staff|manager|supervisor)\b/i,
  /\bno bots?\b/i,
  /موظف|شخص حقيقي|خدمة العملاء|مدير/, // Arabic: employee / real person / customer service / manager
];

const HARD_TRIGGERS = [
  { reason: 'complaint',    re: /\b(complain|complaint|disgusted|unacceptable|worst|furious|angry|terrible service)\b/i },
  { reason: 'complaint',    re: /شكوى|غير مقبول|سيء جدا/ },
  { reason: 'legal',        re: /\b(lawyer|legal|court|sue|suing|consumer (rights|protection)|police)\b/i },
  { reason: 'legal',        re: /محكمة|محامي|قانوني/ },
  { reason: 'safety',       re: /\b(injur(y|ed)|hurt|choking|choked|swallow(ed)?|hazard|dangerous|broken? (piece|part)|recall)\b/i },
  { reason: 'safety',       re: /إصابة|خطر|اختناق/ },
  { reason: 'refund_dispute', re: /\b(refund|money back|chargeback|charged twice|dispute)\b/i },
  { reason: 'refund_dispute', re: /استرداد|استرجاع المبلغ/ },
];

export const MAX_BOT_FAILURES = 2;

// Returns { escalate: boolean, reason: string|null }
export function deterministicEscalation(text, botFailures = 0) {
  const t = text || '';
  if (HUMAN_REQUEST.some(re => re.test(t))) return { escalate: true, reason: 'human_requested' };
  for (const { reason, re } of HARD_TRIGGERS) {
    if (re.test(t)) return { escalate: true, reason };
  }
  if (botFailures >= MAX_BOT_FAILURES) return { escalate: true, reason: 'bot_failed_twice' };
  return { escalate: false, reason: null };
}

// Backstop for the "never confirm stock" guardrail: even if the model slips,
// a bot reply that positively confirms availability is replaced before send.
// Judged per sentence: a sentence that hedges ("let me check if it's in
// stock") is safe; a flat confirmation ("yes, we have it in stock!") fires.
// (No \b around the Arabic patterns — JS word boundaries are ASCII-only.)
const STOCK_POSITIVE = /(we (do )?have (it|that|this|them|one|stock)|it'?s (in stock|available)|(is|are) (in stock|available now)|yes,? (it'?s|we have))/i;
const STOCK_POSITIVE_AR = /(متوفر لدينا|نعم متوفر)/;
const STOCK_HEDGE = /(check|confirm|verify|whether|\bif\b|can'?t|cannot|unable|not sure|سأتحقق|سوف نتحقق|هل)/i;

export function confirmsStock(reply) {
  for (const sentence of String(reply || '').split(/[.!?؟\n]+/)) {
    if ((STOCK_POSITIVE.test(sentence) || STOCK_POSITIVE_AR.test(sentence)) && !STOCK_HEDGE.test(sentence)) {
      return true;
    }
  }
  return false;
}
