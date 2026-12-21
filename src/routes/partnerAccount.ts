import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { authenticate } from '../middleware/authenticate';
import { DEFAULT_RATE_LIMIT_PER_MINUTE, forgetApiKey, generateApiKey } from '../middleware/apiKey';
import { createJWT, generateOTP } from '../services/token';
import { sendOTPEmail } from '../services/email';

/**
 * Self-service for invited partners: sign in with an emailed code, then create,
 * list and revoke their own API keys. Admins invite partners (routes/adminPartners.ts).
 * Lives at /partner/account, outside /partner/v1 (which is the API-key-protected data API).
 */
export const partnerAccountRouter = Router();

export const MAX_KEYS_PER_PARTNER = parseInt(process.env.PARTNER_MAX_KEYS ?? '5', 10);
const MAX_NAME = 120;
const SESSION_SECONDS = 24 * 3600;

// ── Attempt limiting (in memory, per process) ──────────────────────────────
const WINDOW_MS = 15 * 60_000;
const attempts = new Map<string, { start: number; count: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (now - v.start >= WINDOW_MS) attempts.delete(k);
}, WINDOW_MS).unref();

/** Counts one attempt; returns false once `max` is exceeded within the window. */
function allow(key: string, max: number): boolean {
  const now = Date.now();
  let entry = attempts.get(key);
  if (!entry || now - entry.start >= WINDOW_MS) {
    entry = { start: now, count: 0 };
    attempts.set(key, entry);
  }
  entry.count++;
  return entry.count <= max;
}

function requirePartner(req: Request, res: Response, next: NextFunction): void {
  if (req.user?.role !== 'partner') {
    res.status(403).json({ error: 'Partner access required' });
    return;
  }
  next();
}

const KEY_COLUMNS = `k.id, k.name, k.key_prefix, k.rate_limit_per_minute, k.expires_at, k.revoked_at, k.last_used_at, k.created_at`;
const withEffectiveLimit = (r: Record<string, unknown>) => ({
  ...r,
  effective_rate_limit_per_minute: (r.rate_limit_per_minute as number | null) ?? DEFAULT_RATE_LIMIT_PER_MINUTE,
});

/**
 * @openapi
 * /partner/account/login:
 *   post:
 *     tags: [Partner Account]
 *     summary: Request a sign-in code
 *     description: Emails a 6-digit code to an invited partner. The response is the same whether or not the email is invited.
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email }
 *     responses:
 *       200: { description: "If the email is an invited partner, a code was sent" }
 *       400: { description: Email missing }
 *       429: { description: Too many requests }
 */
partnerAccountRouter.post('/login', async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email) { res.status(400).json({ error: 'Email is required' }); return; }
  if (!allow(`login:ip:${req.ip}`, 20) || !allow(`login:${email}`, 3)) {
    res.status(429).json({ error: 'Too many requests. Try again in a few minutes.' });
    return;
  }
  try {
    const { rows } = await query(`SELECT id, email FROM users WHERE email = $1 AND role = 'partner'`, [email]);
    if (rows.length > 0) {
      const user = rows[0] as { id: string; email: string };
      const code = generateOTP();
      await query(
        `INSERT INTO magic_link_tokens (user_id, token, expires_at)
         VALUES ($1, $2, NOW() + ($3 || ' minutes')::INTERVAL)`,
        [user.id, code, config.magicLinkExpiryMinutes.toString()],
      );
      await sendOTPEmail(user.email, code, 'Partner');
      logger.info({ userId: user.id }, 'Partner sign-in code sent');
    }
    res.status(200).json({ message: 'If this email is registered as a partner, a sign-in code has been sent.' });
  } catch (err) {
    logger.error({ err }, 'POST /partner/account/login error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /partner/account/verify:
 *   post:
 *     tags: [Partner Account]
 *     summary: Sign in with the emailed code
 *     description: "Returns a token (valid 24 hours) to send as `Authorization: Bearer <token>` to the /partner/account/keys endpoints. After 5 wrong codes the email is locked for 15 minutes."
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, code]
 *             properties:
 *               email: { type: string, format: email }
 *               code: { type: string, example: "123456" }
 *     responses:
 *       200: { description: "Signed in. Returns { token, user }." }
 *       400: { description: Invalid or expired code }
 *       429: { description: Too many attempts }
 */
partnerAccountRouter.post('/verify', async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!email || !code) { res.status(400).json({ error: 'Email and code are required' }); return; }
  if (!allow(`verify:ip:${req.ip}`, 30) || !allow(`verify:${email}`, 5)) {
    res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    return;
  }
  try {
    const found = await query(
      `UPDATE magic_link_tokens t SET used_at = NOW()
       FROM users u
       WHERE t.user_id = u.id AND u.email = $1 AND u.role = 'partner'
         AND t.token = $2 AND t.used_at IS NULL AND t.expires_at > NOW()
       RETURNING u.id, u.email, u.role`,
      [email, code],
    );
    if (found.rows.length === 0) { res.status(400).json({ error: 'Invalid or expired code' }); return; }
    const user = found.rows[0] as { id: string; email: string; role: string };
    const { token, jti } = createJWT(user.id, user.email, user.role);
    await query(
      `INSERT INTO user_sessions (user_id, jwt_jti, expires_at) VALUES ($1, $2, NOW() + ($3 || ' seconds')::INTERVAL)`,
      [user.id, jti, SESSION_SECONDS.toString()],
    );
    logger.info({ userId: user.id }, 'Partner signed in');
    res.status(200).json({ token, user: { id: user.id, email: user.email, role: user.role } });
  } catch (err) {
    logger.error({ err }, 'POST /partner/account/verify error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

const ownKeys = Router();
ownKeys.use(authenticate, requirePartner);
partnerAccountRouter.use('/keys', ownKeys);

/**
 * @openapi
 * /partner/account/keys:
 *   get:
 *     tags: [Partner Account]
 *     summary: List your API keys
 *     description: Shows your keys with last use and 30-day request counts. Key values are never shown again after creation.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *       401: { description: Not signed in }
 *       403: { description: Not a partner account }
 */
ownKeys.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `SELECT ${KEY_COLUMNS},
              COALESCE(SUM(u.requests), 0)::int AS requests_30d,
              COALESCE(SUM(u.rate_limited), 0)::int AS rate_limited_30d
       FROM api_keys k
       LEFT JOIN api_key_usage u ON u.api_key_id = k.id AND u.day > CURRENT_DATE - 30
       WHERE k.created_by = $1
       GROUP BY k.id ORDER BY k.created_at DESC`,
      [req.user!.id],
    );
    res.status(200).json({ max_active_keys: MAX_KEYS_PER_PARTNER, keys: rows.map(withEffectiveLimit) });
  } catch (err) {
    logger.error({ err }, 'GET /partner/account/keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /partner/account/keys:
 *   post:
 *     tags: [Partner Account]
 *     summary: Create an API key
 *     description: The key is shown once. You can hold up to 5 active keys; revoke one to make room. Rate limit is the standard default; contact us to raise it.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string, example: Production app }
 *               expires_at: { type: string, format: date-time, description: Optional future expiry. }
 *     responses:
 *       201: { description: "Created. Includes the plaintext `key`, shown once." }
 *       400: { description: Invalid input }
 *       409: { description: Active key limit reached }
 */
ownKeys.post('/', async (req: Request, res: Response): Promise<void> => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > MAX_NAME) { res.status(400).json({ error: `name is required (max ${MAX_NAME} characters)` }); return; }
  let expiresAt: Date | null = null;
  if (req.body?.expires_at !== undefined && req.body?.expires_at !== null) {
    expiresAt = new Date(String(req.body.expires_at));
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
      res.status(400).json({ error: 'expires_at must be a future date-time' });
      return;
    }
  }
  try {
    const { key, prefix, hash } = generateApiKey();
    // The count and insert are one statement, so concurrent requests can't slip past the cap.
    const { rows } = await query(
      `INSERT INTO api_keys (name, key_prefix, key_hash, expires_at, created_by)
       SELECT $1, $2, $3, $4, $5
       WHERE (SELECT COUNT(*) FROM api_keys
              WHERE created_by = $5 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())) < $6
       RETURNING id, name, key_prefix, rate_limit_per_minute, expires_at, revoked_at, last_used_at, created_at`,
      [name, prefix, hash, expiresAt, req.user!.id, MAX_KEYS_PER_PARTNER],
    );
    if (rows.length === 0) {
      res.status(409).json({ error: `You already have ${MAX_KEYS_PER_PARTNER} active keys. Revoke one to create another.` });
      return;
    }
    res.status(201).json({ ...withEffectiveLimit(rows[0]), key, note: 'Store this key now. It cannot be shown again.' });
  } catch (err) {
    logger.error({ err }, 'POST /partner/account/keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /partner/account/keys/{id}:
 *   delete:
 *     tags: [Partner Account]
 *     summary: Revoke one of your API keys
 *     description: Takes effect within 30 seconds.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204: { description: Revoked }
 *       404: { description: Not found }
 */
ownKeys.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND created_by = $2 AND revoked_at IS NULL RETURNING key_hash`,
      [req.params.id, req.user!.id],
    ).catch((err: { code?: string }) => { if (err.code === '22P02') return { rows: [] }; throw err; });
    if (rows.length === 0) { res.status(404).json({ error: 'API key not found or already revoked' }); return; }
    forgetApiKey(String((rows[0] as { key_hash: string }).key_hash).trim());
    res.status(204).end();
  } catch (err) {
    logger.error({ err }, 'DELETE /partner/account/keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});
