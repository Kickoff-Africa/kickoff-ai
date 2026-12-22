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

// Twilio rejects WhatsApp message bodies over 1600 characters.
const MAX_LENGTH = 1500;

const WHATSAPP_PROMPT_ADDENDUM = `

CHANNEL
29. You are replying over WhatsApp. Keep answers short and conversational, ideally under 1000 characters. Use WhatsApp formatting only (*bold*, _italic_, simple "-" lists) — no markdown headings, tables, or links in [text](url) form.`;

export function isWhatsAppConfigured(): boolean {
  return Boolean(config.twilioAccountSid && config.twilioAuthToken && config.twilioWhatsAppNumber);
}

/** The public URL Twilio calls; the request signature covers it, so it must match exactly. */
function webhookUrl(): string {
  return config.twilioWebhookUrl ?? `${config.appUrl}/whatsapp/webhook`;
}

/**
 * Verifies X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + each POST
 * parameter name and value, sorted by name)).
 */
export function verifyTwilioSignature(params: Record<string, unknown>, header: string | undefined): boolean {
  if (!config.twilioAuthToken || !header) return false;
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + String(params[key] ?? ''), webhookUrl());
  const expected = crypto.createHmac('sha1', config.twilioAuthToken).update(data).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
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

const asWhatsApp = (number: string): string => `whatsapp:+${number.replace(/\D/g, '')}`;

/** Sends a WhatsApp text through Twilio. `to` is digits only (E.164 without "+"). */
export async function sendWhatsAppText(to: string, text: string): Promise<void> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${config.twilioAccountSid}/Messages.json`;
  // An API key (SK... + secret) can send; the account SID stays in the URL. Otherwise use SID + Auth Token.
  const user = config.twilioApiKeySid && config.twilioApiKeySecret ? config.twilioApiKeySid : config.twilioAccountSid;
  const pass = config.twilioApiKeySid && config.twilioApiKeySecret ? config.twilioApiKeySecret : config.twilioAuthToken;
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');
  for (const body of splitMessage(text)) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: asWhatsApp(config.twilioWhatsAppNumber!), To: asWhatsApp(to), Body: body }),
    });
    if (!res.ok) {
      throw new Error(`Twilio send failed: ${res.status} ${await res.text()}`);
    }
  }
}

export interface IncomingWhatsAppMessage {
  /** Twilio MessageSid. */
  id: string;
  /** Sender as digits only, e.g. 2348012345678. */
  from: string;
  body: string;
  numMedia: number;
}

/** Reads a Twilio webhook body ("From" looks like "whatsapp:+2348012345678"). */
export function parseTwilioMessage(params: Record<string, unknown>): IncomingWhatsAppMessage | null {
  const id = typeof params.MessageSid === 'string' ? params.MessageSid : '';
  const from = typeof params.From === 'string' ? params.From.replace(/\D/g, '') : '';
  if (!id || !from) return null;
  return {
    id,
    from,
    body: typeof params.Body === 'string' ? params.Body : '',
    numMedia: Number.parseInt(String(params.NumMedia ?? '0'), 10) || 0,
  };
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
  // Idempotency: Twilio can redeliver a webhook.
  const dedupe = await query(
    `INSERT INTO whatsapp_processed_messages (wa_message_id) VALUES ($1) ON CONFLICT DO NOTHING`,
    [msg.id],
  );
  if (!dedupe.rowCount) return;

  if (rateLimited(msg.from)) {
    if (recent.get(msg.from)!.length === RATE_MAX_MESSAGES + 1) {
      await sendWhatsAppText(msg.from, "You're sending messages very quickly. Please wait a few minutes and try again.");
    }
    return;
  }

  const content = msg.body.trim();
  if (msg.numMedia > 0 || !content) {
    await sendWhatsAppText(msg.from, 'Sorry, I can only read text messages on WhatsApp for now.');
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

  await sendWhatsAppText(msg.from, answer);
  logger.info({ conversationId, tokensUsed }, 'WhatsApp message processed');
}
