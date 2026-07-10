import { describe, it, expect } from 'vitest';
import {
  withinServiceWindow, verifyWebhookSignature, parseInboundMessages, countryFromPhone,
} from '../../src/lib/whatsapp.js';

describe('24-hour service window', () => {
  const now = Date.parse('2026-07-10T12:00:00Z');
  it('is open just inside 24h', () => {
    expect(withinServiceWindow('2026-07-09T12:00:01Z', now)).toBe(true);
  });
  it('is closed at exactly 24h and beyond', () => {
    expect(withinServiceWindow('2026-07-09T12:00:00Z', now)).toBe(false);
    expect(withinServiceWindow('2026-07-08T12:00:00Z', now)).toBe(false);
  });
  it('is closed with no customer message at all', () => {
    expect(withinServiceWindow(null, now)).toBe(false);
    expect(withinServiceWindow('not-a-date', now)).toBe(false);
  });
});

describe('webhook signature', () => {
  const secret = 'app-secret';
  async function sign(body) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
    return 'sha256=' + [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  it('accepts a correctly signed body', async () => {
    const body = '{"entry":[]}';
    expect(await verifyWebhookSignature(body, await sign(body), secret)).toBe(true);
  });
  it('rejects a tampered body', async () => {
    const sig = await sign('{"entry":[]}');
    expect(await verifyWebhookSignature('{"entry":[1]}', sig, secret)).toBe(false);
  });
  it('rejects a missing/malformed header', async () => {
    expect(await verifyWebhookSignature('x', null, secret)).toBe(false);
    expect(await verifyWebhookSignature('x', 'md5=abc', secret)).toBe(false);
  });
  it('passes through when no app secret is configured (logged by caller)', async () => {
    expect(await verifyWebhookSignature('x', null, undefined)).toBe(true);
  });
});

describe('inbound payload parsing', () => {
  it('flattens text messages with profile names', () => {
    const payload = {
      entry: [{ changes: [{ value: {
        contacts: [{ wa_id: '971525243823', profile: { name: 'Fatima' } }],
        messages: [{ from: '971525243823', id: 'wamid.1', type: 'text', text: { body: 'hi' }, timestamp: '1752148800' }],
      }}]}],
    };
    const msgs = parseInboundMessages(payload);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      from: '971525243823', profileName: 'Fatima', waMessageId: 'wamid.1', type: 'text', text: 'hi',
    });
    expect(msgs[0].timestampMs).toBe(1752148800000);
  });

  it('marks non-text messages with text=null', () => {
    const payload = { entry: [{ changes: [{ value: { messages: [{ from: '9741234', id: 'wamid.2', type: 'image' }] } }] }] };
    expect(parseInboundMessages(payload)[0].text).toBeNull();
  });

  it('handles status-only webhooks (no messages)', () => {
    expect(parseInboundMessages({ entry: [{ changes: [{ value: { statuses: [{}] } }] }] })).toEqual([]);
  });
});

describe('country inference', () => {
  it('maps 971→AE, 974→QA, other→null', () => {
    expect(countryFromPhone('9715xxxxxxx')).toBe('AE');
    expect(countryFromPhone('9743xxxxxxx')).toBe('QA');
    expect(countryFromPhone('447700900000')).toBeNull();
  });
});
