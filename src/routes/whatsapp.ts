import express, { Router } from 'express';
import { logger } from '../config/logger';
import {
  handleIncomingMessage,
  isWhatsAppConfigured,
  parseTwilioMessage,
  sendWhatsAppText,
  verifyTwilioSignature,
} from '../services/whatsapp';

export const whatsappRouter = Router();

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

/**
 * @openapi
 * /whatsapp/webhook:
 *   post:
 *     tags: [WhatsApp]
 *     summary: Incoming WhatsApp messages from Twilio
 *     description: "Set this URL as the WhatsApp sender's (or sandbox's) 'When a message comes in' webhook in the Twilio console. Requests are verified with the X-Twilio-Signature header. The reply is sent separately through Twilio's API, so this endpoint answers immediately."
 *     security: []
 *     requestBody:
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               MessageSid: { type: string }
 *               From: { type: string, example: "whatsapp:+2348012345678" }
 *               Body: { type: string }
 *               NumMedia: { type: string }
 *     responses:
 *       200: { description: Accepted }
 *       403: { description: Invalid Twilio signature }
 *       503: { description: Twilio not configured }
 */
whatsappRouter.post('/webhook', express.urlencoded({ extended: false }), (req, res) => {
  if (!isWhatsAppConfigured()) return res.sendStatus(503);
  const params = (req.body ?? {}) as Record<string, unknown>;
  if (!verifyTwilioSignature(params, req.get('x-twilio-signature'))) return res.sendStatus(403);

  // Acknowledge immediately: Twilio gives up after 15 seconds, and generating
  // a reply can take longer. The reply goes out through Twilio's REST API.
  res.status(200).type('text/xml').send(EMPTY_TWIML);

  const msg = parseTwilioMessage(params);
  if (!msg) return;
  handleIncomingMessage(msg).catch(async (err) => {
    logger.error({ err: { message: (err as Error).message, stack: (err as Error).stack } }, 'WhatsApp handler failed');
    try {
      await sendWhatsAppText(msg.from, 'Sorry, something went wrong. Please try again shortly.');
    } catch {
      // nothing more we can do
    }
  });
});
