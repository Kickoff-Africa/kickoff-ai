import { Router } from 'express';
import { logger } from '../config/logger';
import {
  handleIncomingMessage,
  isWhatsAppConfigured,
  parseWatiMessage,
  sendWhatsAppText,
  verifyWebhookSecret,
} from '../services/whatsapp';

export const whatsappRouter = Router();

/**
 * @openapi
 * /whatsapp/webhook:
 *   post:
 *     tags: [WhatsApp]
 *     summary: Incoming WhatsApp messages from WATI
 *     description: "In the WATI dashboard (Connectors, Webhooks) add this URL for the 'Message Received' event (and 'Message Received (BSUID)'), including the secret: /whatsapp/webhook?secret=<WATI_WEBHOOK_SECRET>. The reply is sent separately through WATI's API, so this endpoint answers 200 immediately (WATI retries until it gets a 200)."
 *     security: []
 *     parameters:
 *       - { in: query, name: secret, required: true, schema: { type: string }, description: "Must match WATI_WEBHOOK_SECRET." }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               eventType: { type: string, example: message }
 *               whatsappMessageId: { type: string }
 *               waId: { type: string, example: "2348012345678" }
 *               text: { type: string }
 *               type: { type: string, example: text }
 *               owner: { type: boolean }
 *     responses:
 *       200: { description: Accepted }
 *       401: { description: Wrong or missing secret }
 *       503: { description: WATI not configured }
 */
whatsappRouter.post('/webhook', (req, res) => {
  if (!isWhatsAppConfigured()) return res.sendStatus(503);
  if (!verifyWebhookSecret(req.query.secret)) return res.sendStatus(401);

  // Acknowledge immediately: generating a reply can take many seconds, and
  // WATI retries (up to 144 times) until it receives a 200.
  res.sendStatus(200);

  const msg = parseWatiMessage(req.body);
  if (!msg) return;
  handleIncomingMessage(msg).catch(async (err) => {
    logger.error({ err: { message: (err as Error).message, stack: (err as Error).stack } }, 'WhatsApp handler failed');
    try {
      await sendWhatsAppText(msg.replyTo, 'Sorry, something went wrong. Please try again shortly.');
    } catch {
      // nothing more we can do
    }
  });
});
