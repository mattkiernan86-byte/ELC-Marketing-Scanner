// ─── AI layer: three prompt profiles over one shared knowledge context ──────
//   1. botReply       — tier-1 answers to customers (Haiku by default; override
//                       with the `bot_model` setting for a higher-quality model)
//   2. recommendReply — suggested agent replies in the console (same `bot_model`)
//   3. polishReply    — rewrite the agent's draft on-brand (fast model, <2s)
// All three call the Messages API directly with fetch() — same zero-dependency
// pattern as Jack's worker — with structured outputs (output_config.format)
// so responses are validated JSON, and prompt caching on the KB context block.
import { logErr } from './log.js';
import { turnCostUsd } from './pricing.js';
import { getKnowledgeContext, getSetting } from './kb.js';
import { confirmsStock } from './escalation.js';

const API_URL = 'https://api.anthropic.com/v1/messages';

const GUARDRAILS = `NON-NEGOTIABLE RULES:
1. NEVER confirm that an item is in stock or available. You have no stock data. A false "yes we have it" that wastes a customer's trip is the worst possible outcome. Offer to have the team check, share the store's phone number, or hand over to a colleague.
2. NEVER make policy exceptions: no refunds outside policy, no price matching, no discounts, no holds beyond what the policy document states. If the customer asks for an exception, hand over to the team.
3. Quote the returns & refunds policy accurately from the document provided. If the answer is not clearly in the documents, do NOT guess — hand over to the team.
4. Never invent store locations, phone numbers, opening hours, prices, or promotions that are not in the knowledge context.
5. Respond in the customer's language (English or Arabic). Use British English spelling.`;

async function callClaude(env, { model, profileInstructions, kbContext, messages, schema, maxTokens = 1024 }) {
  const system = [
    // Stable prefix first (profile + guardrails + KB) with a cache breakpoint;
    // per-conversation content follows in `messages`, uncached.
    { type: 'text', text: `${profileInstructions}\n\n${GUARDRAILS}\n\n=== KNOWLEDGE CONTEXT ===\n${kbContext}`,
      cache_control: { type: 'ephemeral' } },
  ];
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages,
      output_config: { format: { type: 'json_schema', schema } },
    }),
  });
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  if (data.stop_reason === 'refusal') throw new Error('Claude refused the request');
  const text = data.content?.find(b => b.type === 'text')?.text;
  if (!text) throw new Error('Claude returned no text block');
  const usage = data.usage || {};
  return {
    data: JSON.parse(text),
    model,
    tokensIn: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
    tokensOut: usage.output_tokens || 0,
    costUsd: turnCostUsd(model, usage),
  };
}

// Conversation rows -> Messages API turns. Consecutive same-role messages are
// fine (the API merges them), but we compact anyway for token economy.
export function historyToTurns(messages, maxTurns = 30) {
  const turns = [];
  for (const m of messages.slice(-maxTurns)) {
    const role = m.direction === 'inbound' ? 'user' : 'assistant';
    const prefix = m.sender_type === 'bot' ? '' : '';
    const text = `${prefix}${m.body}`;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content += `\n${text}`;
    else turns.push({ role, content: text });
  }
  // First turn must be user; drop a leading assistant turn (greeting etc.)
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return turns;
}

const BOT_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'The message to send to the customer, in their language.' },
    answered: { type: 'boolean', description: 'True only if the knowledge context clearly contained the answer.' },
    escalate: { type: 'boolean', description: 'True if a human must take over now.' },
    escalation_reason: { type: 'string' },
    category: { type: 'string', enum: ['availability', 'refund', 'complaint', 'hours', 'other'] },
    language: { type: 'string', enum: ['en', 'ar'] },
  },
  required: ['reply', 'answered', 'escalate', 'escalation_reason', 'category', 'language'],
  additionalProperties: false,
};

const BOT_INSTRUCTIONS = `You are the ELC (Early Learning Centre, UAE & Qatar) customer service assistant on our official WhatsApp number. You answer common questions warmly and hand anything else to the human team.

You CAN answer: returns/refunds policy questions (from the policy document), store locations, phone numbers and opening hours (from the store directory), and anything covered by the FAQs.
You MUST escalate (set escalate=true and write a short warm handover reply like "I'm passing you to our team — they'll reply here shortly."): requests to speak to a human, complaints, refund disputes, anything legal or safety related, upset customers, stock/availability confirmations, policy exceptions, and any question the knowledge context doesn't clearly answer.
If you could not answer the question from the knowledge context, set answered=false.
Keep replies short and WhatsApp-friendly. A single 👋 in a first greeting is fine; otherwise avoid emoji.`;

export async function botReply(env, historyTurns) {
  const [kb, model] = await Promise.all([
    getKnowledgeContext(env),
    getSetting(env, 'bot_model', 'claude-haiku-4-5'),
  ]);
  const result = await callClaude(env, {
    model, profileInstructions: BOT_INSTRUCTIONS, kbContext: kb,
    messages: historyTurns, schema: BOT_SCHEMA,
  });
  // Backstop: the bot must never positively confirm stock, even if the model slips.
  if (confirmsStock(result.data.reply)) {
    logErr('botReply stock-guard', `replaced reply: ${result.data.reply.slice(0, 120)}`);
    result.data.reply = "I can't confirm stock from here, but our team can check with the store for you — I'm passing you to them now and they'll reply here shortly.";
    result.data.escalate = true;
    result.data.escalation_reason = result.data.escalation_reason || 'stock_guard';
    result.data.category = 'availability';
  }
  return result;
}

const RECOMMEND_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'The suggested reply the agent can send as-is.' },
    notes: { type: 'string', description: 'One short internal note for the agent (e.g. "policy says 30 days — confirm receipt"). Empty string if none.' },
  },
  required: ['reply', 'notes'],
  additionalProperties: false,
};

const RECOMMEND_INSTRUCTIONS = `You draft suggested replies for ELC customer service agents handling WhatsApp conversations. The agent will review before sending — but write every suggestion as if it goes out verbatim: warm, professional, on-brand, in the customer's language.

You may reference the policy document, store directory and FAQs. Where the agent must do something offline first (e.g. phone a store to check stock), draft the reply that is safe to send NOW (e.g. "Let me check with the store team and come back to you shortly") and put the action in notes. Never confirm stock in the reply itself.`;

export async function recommendReply(env, historyTurns) {
  const [kb, model] = await Promise.all([
    getKnowledgeContext(env),
    getSetting(env, 'bot_model', 'claude-haiku-4-5'),
  ]);
  return callClaude(env, {
    model, profileInstructions: RECOMMEND_INSTRUCTIONS, kbContext: kb,
    messages: historyTurns, schema: RECOMMEND_SCHEMA,
  });
}

const POLISH_SCHEMA = {
  type: 'object',
  properties: {
    polished: { type: 'string', description: 'The rewritten message, ready to send. Empty string if needs_clarification is true.' },
    needs_clarification: { type: 'boolean', description: 'True if the draft is too ambiguous to rewrite without guessing facts.' },
    clarification_question: { type: 'string', description: 'Question for the AGENT (not the customer) when needs_clarification is true. Empty string otherwise.' },
  },
  required: ['polished', 'needs_clarification', 'clarification_question'],
  additionalProperties: false,
};

const POLISH_INSTRUCTIONS = `You polish draft replies written by ELC customer service agents (most speak English as a second language) into professional, warm, on-brand messages — like autocomplete, not correction.

STRICT RULES:
- Preserve the agent's meaning and factual claims EXACTLY. Never add facts the agent did not state: no hold policies, prices, stock confirmations, timeframes or promises the draft doesn't contain.
- If the draft is genuinely ambiguous (you cannot tell what the agent means without guessing a fact), set needs_clarification=true and ask the agent one short question instead of rewriting.
- Correct grammar, register and structure; apply the ELC tone of voice; British English spelling.
- Keep the customer's language: an Arabic draft stays Arabic, an English draft stays English.
- Keep it WhatsApp-length; do not pad.`;

export async function polishReply(env, draft, lastCustomerMessage) {
  const [kb, model] = await Promise.all([
    getKnowledgeContext(env),
    getSetting(env, 'polish_model', 'claude-haiku-4-5'),
  ]);
  const messages = [{
    role: 'user',
    content: `Customer's last message (context only):\n"""${lastCustomerMessage || '(none)'}"""\n\nAgent's draft to polish:\n"""${draft}"""`,
  }];
  return callClaude(env, {
    model, profileInstructions: POLISH_INSTRUCTIONS, kbContext: kb,
    messages, schema: POLISH_SCHEMA, maxTokens: 600,
  });
}

const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '2-3 sentence handover summary for the agent.' },
    category: { type: 'string', enum: ['availability', 'refund', 'complaint', 'hours', 'other'] },
  },
  required: ['summary', 'category'],
  additionalProperties: false,
};

export async function summarizeConversation(env, historyTurns) {
  const model = await getSetting(env, 'polish_model', 'claude-haiku-4-5');
  const transcript = historyTurns.map(t => `${t.role === 'user' ? 'Customer' : 'ELC'}: ${t.content}`).join('\n');
  return callClaude(env, {
    model,
    profileInstructions: 'You write 2-3 sentence handover summaries of WhatsApp conversations for the ELC customer service agent about to take over. State what the customer wants, anything already promised, and their mood.',
    kbContext: '(not needed for summaries)',
    messages: [{ role: 'user', content: `Summarise this conversation:\n${transcript}` }],
    schema: SUMMARY_SCHEMA, maxTokens: 400,
  });
}
