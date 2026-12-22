import crypto from 'crypto';
import { config } from '../config/env';
import { query } from '../config/database';
import { logger } from '../config/logger';
import { chatStream, getModelForComplexity } from './claude';
import { addUsage } from './access';
import { recordInteraction, whatsappUserKey } from './interactionAnalytics';
import { buildGrounding } from './chatGrounding';
import { getGuestUser } from '../middleware/authenticate';
import { SYSTEM_PROMPT, KB_EMPTY_NOTICE, truncateHistory } from '../routes/messages';

// WhatsApp allows up to 4096 characters per text message; stay well under it.
const MAX_LENGTH = 3500;

const WHATSAPP_PROMPT_ADDENDUM = `

CHANNEL
29. You are replying over WhatsApp. Keep answers short and conversational, ideally under 1000 characters. Use WhatsApp formatting only (*bold*, _italic_, simple "-" lists) — no markdown headings, tables, or links in [text](url) form.`;

export function isWhatsAppConfigured(): boolean {
  return Boolean(config.watiApiToken && config.watiWebhookSecret);
}

/** WATI doesn't sign webhooks, so the webhook URL carries a shared secret (?secret=...). */
export function verifyWebhookSecret(given: unknown): boolean {
  if (!config.watiWebhookSecret || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(config.watiWebhookSecret).digest();
  return crypto.timingSafeEqual(a, b);
}

function splitMessage(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_LENGTH) {
    let cut = rest.lastIndexOf('\n', MAX_LENGTH);
    if (cut < MAX_LENGTH / 2) cut = rest.lastIndexOf(' ', MAX_LENGTH);
    if (cut < MAX_LENGTH / 2) cut = MAX_LENGTH;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Sends a WhatsApp text through WATI. `to` is a phone number (digits only) or a WATI conversation id. */
export async function sendWhatsAppText(to: string, text: string): Promise<void> {
  const url = `${config.watiApiHost}/api/ext/v3/conversations/messages/text`;
  const target = config.watiSandbox && /^\d+$/.test(to) ? `sandbox:${to}` : to;
  for (const body of splitMessage(text)) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.watiApiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, text: body }),
    });
    if (!res.ok) {
      throw new Error(`WATI send failed: ${res.status} ${await res.text()}`);
    }
  }
}

export interface IncomingWhatsAppMessage {
  /** WhatsApp message id (wamid...), used to ignore redeliveries. */
  id: string;
  /** Stable key for this customer: their phone number (digits), or a short hash of their BSUID. */
  from: string;
  /** Where to send the reply: the phone number, or the WATI conversation id when there is no number. */
  replyTo: string;
  body: string;
  /** False for anything other than a plain text message (image, voice note, ...). */
  isText: boolean;
}

/**
 * Reads a WATI "Message Received" webhook (`message`, or `message_bsuid` where
 * WATI identifies users by BSUID and may leave out the phone number). Returns
 * null for anything that is not a message from a customer (our own sent
 * messages, status events, ...).
 */
export function parseWatiMessage(payload: unknown): IncomingWhatsAppMessage | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  if ((p.eventType !== 'message' && p.eventType !== 'message_bsuid') || p.owner === true) return null;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const id = str(p.whatsappMessageId) || str(p.id);
  const phone = str(p.waId).replace(/\D/g, '');
  const bsuid = str(p.bsuid);
  const conversationId = str(p.conversationId);
  if (!id) return null;

  let from: string;
  let replyTo: string;
  if (phone) {
    from = phone;
    replyTo = phone;
  } else if (bsuid && conversationId) {
    // No phone number: key the customer by a hash of their BSUID (fits the 20-character column).
    from = `b${crypto.createHash('sha256').update(bsuid).digest('hex').slice(0, 18)}`;
    replyTo = conversationId;
  } else {
    return null;
  }
  return { id, from, replyTo, body: str(p.text), isText: p.type === 'text' };
}

// Anyone can message the number, so cap how fast one number can use the model.
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_MAX_MESSAGES = 20;
const recent = new Map<string, number[]>();
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [number, times] of recent) if (times[times.length - 1] < cutoff) recent.delete(number);
}, RATE_WINDOW_MS).unref();

function rateLimited(from: string): boolean {
  const now = Date.now();
  const times = (recent.get(from) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  times.push(now);
  recent.set(from, times);
  return times.length > RATE_MAX_MESSAGES;
}

export async function handleIncomingMessage(msg: IncomingWhatsAppMessage): Promise<void> {
  // Idempotency: WATI retries a webhook until it gets a 200, so the same message can arrive twice.
  const dedupe = await query(
    `INSERT INTO whatsapp_processed_messages (wa_message_id) VALUES ($1) ON CONFLICT DO NOTHING`,
    [msg.id],
  );
  if (!dedupe.rowCount) return;

  if (rateLimited(msg.from)) {
    if (recent.get(msg.from)!.length === RATE_MAX_MESSAGES + 1) {
      await sendWhatsAppText(msg.replyTo, "You're sending messages very quickly. Please wait a few minutes and try again.");
    }
    return;
  }

  const content = msg.body.trim();
  if (!msg.isText || !content) {
    await sendWhatsAppText(msg.replyTo, 'Sorry, I can only read text messages on WhatsApp for now.');
    return;
  }

  // Anyone may chat: numbers not linked to an account use the shared guest user.
  let contact = await query(`SELECT user_id, conversation_id FROM whatsapp_contacts WHERE phone_number = $1`, [msg.from]);
  if (contact.rows.length === 0) {
    const guest = await getGuestUser();
    await query(
      `INSERT INTO whatsapp_contacts (phone_number, user_id) VALUES ($1, $2) ON CONFLICT (phone_number) DO NOTHING`,
      [msg.from, guest.id],
    );
    contact = await query(`SELECT user_id, conversation_id FROM whatsapp_contacts WHERE phone_number = $1`, [msg.from]);
  }
  const userId: string = contact.rows[0].user_id;
  let conversationId: string | null = contact.rows[0].conversation_id;

  if (!conversationId) {
    const created = await query(`INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id`, [
      userId,
      'WhatsApp chat',
    ]);
    conversationId = created.rows[0].id as string;
    await query(`UPDATE whatsapp_contacts SET conversation_id = $1 WHERE phone_number = $2`, [conversationId, msg.from]);
  }

  await query(`INSERT INTO messages (conversation_id, role, content, user_prompt) VALUES ($1, 'user', $2, $2)`, [
    conversationId,
    content,
  ]);
  const historyResult = await query(
    `SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
    [conversationId],
  );
  const historyRows = historyResult.rows as Array<{ role: 'user' | 'assistant'; content: string }>;

  // Same grounding as the web chat: live flight lookup when asked about a flight, otherwise the knowledge base.
  const startedAt = Date.now();
  const grounding = await buildGrounding(historyRows, content, conversationId, KB_EMPTY_NOTICE);

  let answer: string;
  let tokensUsed = 0;
  let model: string | null = null;
  if (grounding.directReply) {
    answer = grounding.directReply;
  } else {
    const history = truncateHistory(historyRows, config.chatHistoryCharBudget);
    let chatHistory: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = history;
    if (grounding.contextBlocks.length > 0) {
      const last = history[history.length - 1];
      chatHistory = [
        ...history.slice(0, -1),
        { ...last, content: `${last.content}\n\n${grounding.contextBlocks.join('\n\n')}` },
      ];
    }
    chatHistory = [{ role: 'system', content: SYSTEM_PROMPT + WHATSAPP_PROMPT_ADDENDUM }, ...chatHistory];
    model = getModelForComplexity('moderate');
    const reply = await chatStream(chatHistory, model, () => {});
    tokensUsed = reply.tokensUsed;
    answer = reply.content.trim() || "Sorry, I couldn't come up with a reply. Please try again.";
  }

  await query(
    `INSERT INTO messages (conversation_id, role, content, model_used, tokens_used) VALUES ($1, 'assistant', $2, $3, $4)`,
    [conversationId, answer, model, tokensUsed],
  );
  await query(`UPDATE conversations SET updated_at = NOW() WHERE id = $1`, [conversationId]);
  await addUsage(userId, tokensUsed);

  recordInteraction({
    conversationId,
    channel: 'whatsapp',
    userKey: whatsappUserKey(msg.from),
    question: content,
    reply: answer,
    responseTimeMs: Date.now() - startedAt,
    usedKnowledgeBase: grounding.usedKnowledgeBase,
    usedWakanowSearch: grounding.usedFlightLookup,
    forceFallback: grounding.flightSearchFailed,
    tokensUsed,
  });

  await sendWhatsAppText(msg.replyTo, answer);
  logger.info({ conversationId, tokensUsed }, 'WhatsApp message processed');
}
