import { describe, it, expect } from 'vitest';
import {
  issueSessionToken, verifySessionToken, pbkdf2Hex, randomSaltHex, verifyPassword,
} from '../../src/lib/auth.js';

const env = { SESSION_SECRET: 'test-secret' };
const user = { id: 'user-1', role: 'agent' };

describe('session tokens', () => {
  it('round-trips a valid token', async () => {
    const { token } = await issueSessionToken(env, user);
    const session = await verifySessionToken(token, env);
    expect(session).toEqual({ userId: 'user-1', role: 'agent' });
  });

  it('rejects an expired token', async () => {
    const { token } = await issueSessionToken(env, user, Date.now() - 20 * 60 * 60 * 1000);
    expect(await verifySessionToken(token, env)).toBeNull();
  });

  it('rejects a tampered role', async () => {
    const { token } = await issueSessionToken(env, user);
    const parts = token.split('.');
    parts[2] = 'supervisor';
    expect(await verifySessionToken(parts.join('.'), env)).toBeNull();
  });

  it('rejects a token signed with a different secret', async () => {
    const { token } = await issueSessionToken({ SESSION_SECRET: 'other' }, user);
    expect(await verifySessionToken(token, env)).toBeNull();
  });

  it('rejects garbage', async () => {
    expect(await verifySessionToken('nonsense', env)).toBeNull();
    expect(await verifySessionToken('', env)).toBeNull();
    expect(await verifySessionToken(null, env)).toBeNull();
  });
});

describe('passwords', () => {
  it('verifies a correct password and rejects a wrong one', async () => {
    const salt = randomSaltHex();
    const hash = await pbkdf2Hex('hunter2!', salt);
    expect(await verifyPassword('hunter2!', salt, hash)).toBe(true);
    expect(await verifyPassword('hunter3!', salt, hash)).toBe(false);
  });

  it('same password with different salts produces different hashes', async () => {
    const h1 = await pbkdf2Hex('pw', randomSaltHex());
    const h2 = await pbkdf2Hex('pw', randomSaltHex());
    expect(h1).not.toBe(h2);
  });
});
