// ─── Business hours: the after-hours auto-reply's clock ──────────────────────
// Pure function over the business_hours_json setting so it's trivially
// testable. Config shape (all fields optional, safe defaults):
//   { enabled: true, days: [0,1,2,3,4], open: "09:00", close: "18:00", utc_offset: 4 }
// days use 0=Sunday … 6=Saturday in LOCAL time at utc_offset (GST = +4).
// A malformed config fails OPEN (= "within hours"): a typo in Settings must
// never make every escalation tell customers the team is away.

function parseHm(s, fallbackMinutes) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return fallbackMinutes;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return mins >= 0 && mins < 24 * 60 ? mins : fallbackMinutes;
}

export function isWithinBusinessHours(cfg, now = new Date()) {
  if (!cfg || cfg.enabled === false) return true;         // feature off → always "open"
  const offset = Number.isFinite(Number(cfg.utc_offset)) ? Number(cfg.utc_offset) : 4;
  const local = new Date(now.getTime() + offset * 3600 * 1000);
  const day = local.getUTCDay();                          // 0=Sunday, in local time
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const days = Array.isArray(cfg.days) && cfg.days.length ? cfg.days.map(Number) : [0, 1, 2, 3, 4];
  if (!days.includes(day)) return false;
  const open = parseHm(cfg.open, 9 * 60);
  const close = parseHm(cfg.close, 18 * 60);
  if (open === close) return true;                        // degenerate config → open
  if (open < close) return minutes >= open && minutes < close;
  return minutes >= open || minutes < close;              // overnight window (e.g. 20:00–02:00)
}
