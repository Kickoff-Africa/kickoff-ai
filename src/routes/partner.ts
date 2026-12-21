import { Router } from 'express';
import { apiKeyAuth } from '../middleware/apiKey';
import { flightsRouter } from './flights';

/**
 * Partner API for partner services. Every route needs an API key and is
 * rate limited per key. Separate from the public routes: nothing here changes
 * how /flights, /analytics or the chat endpoints behave.
 */
export const partnerRouter = Router();
partnerRouter.use(apiKeyAuth);

/**
 * @openapi
 * /partner/v1/me:
 *   get:
 *     tags: [Partner API]
 *     summary: Check your API key and rate limit
 *     description: |
 *       All `/partner/v1` endpoints need an API key, sent as `X-API-Key: <key>` (or `Authorization: Bearer <key>`).
 *       Every response carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds) headers.
 *       Going over the limit returns 429 with `Retry-After`.
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 name: { type: string }
 *                 rate_limit_per_minute: { type: integer }
 *       401: { description: Missing, invalid, expired or revoked key }
 *       429: { description: Rate limit exceeded }
 */
partnerRouter.get('/me', (req, res) => {
  res.status(200).json({ name: req.apiKey!.name, rate_limit_per_minute: req.apiKey!.rateLimit });
});

/**
 * @openapi
 * /partner/v1/flights/status:
 *   get:
 *     tags: [Partner API]
 *     summary: Flight feed connection status
 *     security: [{ apiKeyAuth: [] }]
 *     responses: { 200: { description: OK }, 401: { description: Invalid key }, 429: { description: Rate limit exceeded } }
 * /partner/v1/flights/airports:
 *   get:
 *     tags: [Partner API]
 *     summary: Airports covered
 *     security: [{ apiKeyAuth: [] }]
 *     responses: { 200: { description: OK }, 401: { description: Invalid key }, 429: { description: Rate limit exceeded } }
 * /partner/v1/flights/summary:
 *   get:
 *     tags: [Partner API]
 *     summary: Arrivals and departures summary
 *     description: Same parameters and response as the public `/flights/summary`.
 *     security: [{ apiKeyAuth: [] }]
 *     parameters:
 *       - { in: query, name: range, schema: { type: string, enum: [today, yesterday, 7d, 30d], default: 7d } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *       - { in: query, name: airport, schema: { type: string, enum: [all, LOS, ABV, QOW], default: all } }
 *       - { in: query, name: passenger_only, schema: { type: boolean, default: true } }
 *     responses: { 200: { description: OK }, 400: { description: Invalid filter }, 401: { description: Invalid key }, 429: { description: Rate limit exceeded }, 502: { description: Provider error } }
 * /partner/v1/flights/feed:
 *   get:
 *     tags: [Partner API]
 *     summary: Flight feed
 *     description: Same parameters and response as the public `/flights/feed`.
 *     security: [{ apiKeyAuth: [] }]
 *     parameters:
 *       - { in: query, name: range, schema: { type: string, enum: [today, yesterday, 7d, 30d], default: 7d } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *       - { in: query, name: airport, schema: { type: string, enum: [all, LOS, ABV, QOW], default: all } }
 *       - { in: query, name: direction, schema: { type: string, enum: [all, arrivals, departures], default: all } }
 *       - { in: query, name: status, schema: { type: string, enum: [all, not_departed, airborne, landed], default: all } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *     responses: { 200: { description: OK }, 400: { description: Invalid filter }, 401: { description: Invalid key }, 429: { description: Rate limit exceeded }, 502: { description: Provider error } }
 */
partnerRouter.use('/flights', flightsRouter);
