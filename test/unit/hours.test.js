import { describe, it, expect } from 'vitest';
import { isWithinBusinessHours } from '../../src/lib/hours.js';

// Sun–Thu 09:00–18:00 at GST (UTC+4) — the seeded default.
const cfg = { enabled: true, days: [0, 1, 2, 3, 4], open: '09:00', close: '18:00', utc_offset: 4 };

// 2026-08-09 is a Sunday. 06:00Z = 10:00 GST.
const sundayMorningGst = new Date('2026-08-09T06:00:00Z');
const sundayNightGst = new Date('2026-08-09T18:00:00Z');   // 22:00 GST
const fridayNoonGst = new Date('2026-08-07T08:00:00Z');    // Friday 12:00 GST — closed day

describe('isWithinBusinessHours', () => {
  it('is open Sunday mid-morning GST', () => {
    expect(isWithinBusinessHours(cfg, sundayMorningGst)).toBe(true);
  });

  it('is closed Sunday late evening GST', () => {
    expect(isWithinBusinessHours(cfg, sundayNightGst)).toBe(false);
  });

  it('is closed on a non-working day (Friday)', () => {
    expect(isWithinBusinessHours(cfg, fridayNoonGst)).toBe(false);
  });

  it('the UTC offset decides the day: Saturday 22:00Z is already Sunday 02:00 GST (closed by time, right day)', () => {
    // 2026-08-08T22:00Z → Sunday 02:00 GST: correct local day, before open.
    expect(isWithinBusinessHours(cfg, new Date('2026-08-08T22:00:00Z'))).toBe(false);
    // Same instant with an open window that spans it:
    expect(isWithinBusinessHours({ ...cfg, open: '00:00', close: '08:00' }, new Date('2026-08-08T22:00:00Z'))).toBe(true);
  });

  it('handles an overnight window (20:00–02:00)', () => {
    const night = { ...cfg, open: '20:00', close: '02:00' };
    expect(isWithinBusinessHours(night, new Date('2026-08-09T17:00:00Z'))).toBe(true);  // 21:00 GST Sunday
    expect(isWithinBusinessHours(night, new Date('2026-08-09T08:00:00Z'))).toBe(false); // 12:00 GST Sunday
  });

  it('fails OPEN on missing, disabled or malformed config', () => {
    expect(isWithinBusinessHours(null, sundayNightGst)).toBe(true);
    expect(isWithinBusinessHours({ enabled: false }, sundayNightGst)).toBe(true);
    // Bad time strings fall back to the 09:00–18:00 defaults rather than throwing.
    expect(isWithinBusinessHours({ ...cfg, open: 'garbage', close: '' }, sundayMorningGst)).toBe(true);
    // Equal open/close is degenerate → treated as open.
    expect(isWithinBusinessHours({ ...cfg, open: '09:00', close: '09:00' }, sundayNightGst)).toBe(true);
  });
});
