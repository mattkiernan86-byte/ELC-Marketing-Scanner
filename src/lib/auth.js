// ─── Agent/supervisor auth ───────────────────────────────────────────────────
// Email + password login for a small team. Passwords are PBKDF2-SHA256 hashed
// with a per-user salt; sessions are HMAC-signed tokens (same scheme as Jack's
// admin tokens, but keyed on a dedicated SESSION_SECRET and carrying the user
// id + role so the Worker can enforce roles per route).
//
// Token format: `<expiryMs>.<userId>.<role>.<hex sig>`
// crypto.subtle / TextEncoder are Workers + Node 20 globals — no imports.

const SESSION_TTL = 10 * 60 * 60 * 1000; // one shift + margin

export async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function pbkdf2Hex(password, saltHex, iterations = 100000) {
  const salt = new Uint8Array(saltHex.match(/.{2}/g).map(h => parseInt(h, 16)));
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, keyMaterial, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function randomSaltHex() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyPassword(password, saltHex, expectedHashHex) {
  const hash = await pbkdf2Hex(password, saltHex);
  return timingSafeEqual(hash, expectedHashHex);
}

export async function issueSessionToken(env, user, now = Date.now()) {
  const exp = now + SESSION_TTL;
  const payload = `${exp}.${user.id}.${user.role}`;
  const sig = await hmacHex(env.SESSION_SECRET, 'cs-session:' + payload);
  return { token: `${payload}.${sig}`, expiresAt: exp };
}

// Returns { userId, role } or null.
export async function verifySessionToken(token, env, now = Date.now()) {
  if (!token || !env.SESSION_SECRET) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [expStr, userId, role, sig] = parts;
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp) || now > exp) return null;
  if (role !== 'agent' && role !== 'supervisor') return null;
  const expected = await hmacHex(env.SESSION_SECRET, `cs-session:${expStr}.${userId}.${role}`);
  if (!timingSafeEqual(sig, expected)) return null;
  return { userId, role };
}

// Reads `Authorization: Bearer <token>`; returns session or null.
export async function sessionFromRequest(request, env) {
  const h = request.headers.get('Authorization') || '';
  if (!h.startsWith('Bearer ')) return null;
  return verifySessionToken(h.slice(7), env);
}
