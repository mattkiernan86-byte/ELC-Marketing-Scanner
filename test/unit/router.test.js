import { describe, it, expect } from 'vitest';
import { ROUTES, matchRoute } from '../../worker.js';

describe('route table', () => {
  it('registers the core endpoints', () => {
    const names = ROUTES.map(r => `${r.method} /${r.parts.join('/')}`);
    for (const expected of [
      'GET /health', 'GET /webhook', 'POST /webhook', 'POST /auth/login',
      'GET /agent/queue', 'POST /agent/polish', 'POST /agent/send',
      'GET /admin/reports', 'GET /admin/export',
    ]) expect(names).toContain(expected);
  });

  it('every /agent and /admin route requires auth; /admin requires supervisor', () => {
    for (const r of ROUTES) {
      const path = '/' + r.parts.join('/');
      if (path.startsWith('/agent/')) expect(r.auth, path).toBeTruthy();
      if (path.startsWith('/admin/')) expect(r.auth, path).toBe('supervisor');
    }
  });

  it('matches params and rejects unknown paths', () => {
    const m = matchRoute('GET', '/agent/conversations/abc-123');
    expect(m).toBeTruthy();
    expect(m.params.id).toBe('abc-123');
    expect(matchRoute('GET', '/nope')).toBeNull();
    expect(matchRoute('DELETE', '/agent/queue')).toBeNull();
  });
});
