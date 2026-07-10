// ─── Supabase REST helper ────────────────────────────────────────────────────
// Identical pattern to Jack's sb() so the two codebases stay familiar to the
// same maintainer. GETs: sb(env, 'table?select=...'). Writes: sb(env, path,
// { method, body, prefer }). Returns the raw fetch Response.
import { logErr } from './log.js';

export function sb(env, pathAndQuery, opts = {}) {
  const headers = {
    "apikey": env.SUPABASE_KEY,
    "Authorization": `Bearer ${env.SUPABASE_KEY}`,
    ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(opts.prefer ? { "Prefer": opts.prefer } : {}),
  };
  return fetch(`${env.SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

// GET + parse, throwing on non-2xx — for call sites that just want rows.
export async function sbRows(env, pathAndQuery) {
  const res = await sb(env, pathAndQuery);
  if (!res.ok) throw new Error(`supabase ${pathAndQuery} HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

// Insert one row and return it (Prefer: return=representation).
export async function sbInsert(env, table, row) {
  const res = await sb(env, table, { method: 'POST', body: row, prefer: 'return=representation' });
  if (!res.ok) throw new Error(`supabase insert ${table} HTTP ${res.status}: ${await res.text()}`);
  const rows = await res.json();
  return rows[0];
}

// Paged fetch-all — copied from Jack (aggregates over a growing table silently
// under-count if you rely on PostgREST's first page). Query MUST include
// order= and MUST NOT include limit=.
export async function sbFetchAll(env, pathAndQuery, { pageSize = 1000, maxRows = 200000 } = {}) {
  const rows = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const res = await sb(env, `${pathAndQuery}&limit=${pageSize}&offset=${offset}`);
    if (!res.ok) { logErr(`sbFetchAll ${pathAndQuery} HTTP ${res.status}`, res.statusText); break; }
    const page = await res.json();
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  if (rows.length >= maxRows) logErr('sbFetchAll cap hit', `${pathAndQuery}: stopped at ${maxRows} rows`);
  return rows;
}
