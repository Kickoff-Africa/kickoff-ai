import { Router, Request, Response } from 'express';
import { query } from '../config/database';
import { logger } from '../config/logger';
import { authenticate, requireAdmin } from '../middleware/authenticate';
import { forgetApiKey } from '../middleware/apiKey';

/** Admin-only: invite and remove partners. Invited partners sign in at /partner/account. */
export const adminPartnersRouter = Router();
adminPartnersRouter.use(authenticate, requireAdmin);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * @openapi
 * /admin/partners:
 *   post:
 *     tags: [API Keys]
 *     summary: Invite a partner
 *     description: Registers the email as a partner so they can sign in at /partner/account/login and create their own API keys. Admin only. No email is sent; tell the partner to sign in.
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
 *       201: { description: Partner added }
 *       400: { description: Invalid email }
 *       409: { description: That email belongs to an admin }
 */
adminPartnersRouter.post('/', async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email) || email.length > 255) { res.status(400).json({ error: 'A valid email is required' }); return; }
  try {
    const { rows } = await query(
      `INSERT INTO users (email, role) VALUES ($1, 'partner')
       ON CONFLICT (email) DO UPDATE SET role = 'partner', updated_at = NOW() WHERE users.role <> 'admin'
       RETURNING id, email, role, created_at`,
      [email],
    );
    if (rows.length === 0) { res.status(409).json({ error: 'That email belongs to an admin account' }); return; }
    res.status(201).json(rows[0]);
  } catch (err) {
    logger.error({ err }, 'POST /admin/partners error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /admin/partners:
 *   get:
 *     tags: [API Keys]
 *     summary: List partners
 *     description: With their active key count and 30-day request count. Admin only.
 *     responses:
 *       200: { description: OK }
 */
adminPartnersRouter.get('/', async (_req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `SELECT u.id, u.email, u.created_at,
              COUNT(DISTINCT k.id) FILTER (WHERE k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > NOW()))::int AS active_keys,
              COALESCE(SUM(g.requests), 0)::int AS requests_30d
       FROM users u
       LEFT JOIN api_keys k ON k.created_by = u.id
       LEFT JOIN api_key_usage g ON g.api_key_id = k.id AND g.day > CURRENT_DATE - 30
       WHERE u.role = 'partner'
       GROUP BY u.id ORDER BY u.created_at DESC`,
    );
    res.status(200).json(rows);
  } catch (err) {
    logger.error({ err }, 'GET /admin/partners error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /admin/partners/{id}:
 *   delete:
 *     tags: [API Keys]
 *     summary: Remove a partner
 *     description: Revokes all of their API keys and sign-in sessions, and ends their partner access. Admin only.
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204: { description: Removed }
 *       404: { description: Not found }
 */
adminPartnersRouter.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `UPDATE users SET role = 'user', updated_at = NOW() WHERE id = $1 AND role = 'partner' RETURNING id`,
      [req.params.id],
    ).catch((err: { code?: string }) => { if (err.code === '22P02') return { rows: [] }; throw err; });
    if (rows.length === 0) { res.status(404).json({ error: 'Partner not found' }); return; }
    const keys = await query(
      `UPDATE api_keys SET revoked_at = NOW() WHERE created_by = $1 AND revoked_at IS NULL RETURNING key_hash`,
      [req.params.id],
    );
    for (const k of keys.rows as { key_hash: string }[]) forgetApiKey(k.key_hash.trim());
    await query(`UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, [req.params.id]);
    res.status(204).end();
  } catch (err) {
    logger.error({ err }, 'DELETE /admin/partners error');
    res.status(500).json({ error: 'Internal server error' });
  }
});
