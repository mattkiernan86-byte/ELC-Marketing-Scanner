import { describe, it, expect } from 'vitest';
import { deterministicEscalation, confirmsStock, MAX_BOT_FAILURES } from '../../src/lib/escalation.js';

describe('deterministic escalation', () => {
  it('escalates when the customer asks for a human', () => {
    expect(deterministicEscalation('Can I talk to a real person please').escalate).toBe(true);
    expect(deterministicEscalation('I want to speak to a manager').escalate).toBe(true);
    expect(deterministicEscalation('no bots please')).toMatchObject({ escalate: true, reason: 'human_requested' });
  });

  it('escalates complaints, legal, safety and refund disputes', () => {
    expect(deterministicEscalation('I want to make a complaint').reason).toBe('complaint');
    expect(deterministicEscalation('I will take this to court')).toMatchObject({ escalate: true, reason: 'legal' });
    expect(deterministicEscalation('my son swallowed a piece of the toy').reason).toBe('safety');
    expect(deterministicEscalation('I want my money back').reason).toBe('refund_dispute');
  });

  it('escalates Arabic triggers', () => {
    expect(deterministicEscalation('أريد التحدث مع موظف').escalate).toBe(true);
    expect(deterministicEscalation('أريد استرداد المبلغ').escalate).toBe(true);
  });

  it('escalates after repeated bot failures', () => {
    expect(deterministicEscalation('where is my order', MAX_BOT_FAILURES)).toMatchObject({ escalate: true, reason: 'bot_failed_twice' });
    expect(deterministicEscalation('where is my order', MAX_BOT_FAILURES - 1).escalate).toBe(false);
  });

  it('does not escalate ordinary questions', () => {
    expect(deterministicEscalation('what time does Dubai Mall open?').escalate).toBe(false);
    expect(deterministicEscalation('do you sell wooden train sets?').escalate).toBe(false);
  });
});

describe('stock-confirmation guard', () => {
  it('catches positive stock confirmations', () => {
    expect(confirmsStock('Yes, we have it in stock!')).toBe(true);
    expect(confirmsStock("It's available now at Dubai Mall")).toBe(true);
    expect(confirmsStock('نعم متوفر لدينا')).toBe(true);
  });

  it('does NOT catch safe availability language', () => {
    expect(confirmsStock("I can't check stock from here, but the store team can — shall I pass you over?")).toBe(false);
    expect(confirmsStock('Let me check with the store whether it is in stock')).toBe(false);
    expect(confirmsStock('Our team will confirm availability for you shortly.')).toBe(false);
  });
});
