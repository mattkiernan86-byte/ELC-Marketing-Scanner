// ─── One PRICING source of truth (per MTok, USD) ─────────────────────────────
// Same lesson as Jack's audit: the cost formula, reporting, and any budget
// checks must all read from here, or the rates drift.
export const PRICING = {
  'claude-opus-4-8':  { in: 5.00, out: 25.00 },
  'claude-haiku-4-5': { in: 1.00, out: 5.00 },
};
const CACHE_READ_MULT = 0.1;
const CACHE_WRITE_MULT = 1.25;

export function turnCostUsd(model, usage) {
  const p = PRICING[model];
  if (!p) return 0;
  const inTok = usage.input_tokens || 0;
  const outTok = usage.output_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  return (inTok * p.in + outTok * p.out +
          cacheRead * p.in * CACHE_READ_MULT +
          cacheWrite * p.in * CACHE_WRITE_MULT) / 1e6;
}
