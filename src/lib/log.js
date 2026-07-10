// ─── Error logging ────────────────────────────────────────────────────────────
// Same convention as Jack: every swallowed error gets a label so `wrangler
// tail` shows where things fail instead of failing silently.
export function logErr(label, e) {
  console.error(`[cs] ${label}:`, e && e.message ? e.message : e);
}
