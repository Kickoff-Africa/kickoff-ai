import { Router, Request, Response } from 'express';
import { query } from '../config/database';
import { logger } from '../config/logger';
import { authenticate, requireAdmin } from '../middleware/authenticate';
import { DEFAULT_RATE_LIMIT_PER_MINUTE, forgetApiKey, generateApiKey } from '../middleware/apiKey';

/** Admin-only management of API keys for the partner API. */
export const apiKeysRouter = Router();
apiKeysRouter.use(authenticate, requireAdmin);

const MAX_RATE_LIMIT = 10_000;
const KEY_COLUMNS = `k.id, k.name, k.key_prefix, k.rate_limit_per_minute, k.expires_at, k.revoked_at, k.last_used_at, k.created_at`;

function parseRateLimit(value: unknown): number | null | 'invalid' {
  if (value === undefined || value === null) return null;
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_RATE_LIMIT ? (value as number) : 'invalid';
}

function parseExpiry(value: unknown): Date | null | 'invalid' {
  if (value === undefined || value === null) return null;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) || d.getTime() <= Date.now() ? 'invalid' : d;
}

const present = (r: Record<string, unknown>) => ({
  ...r,
  effective_rate_limit_per_minute: (r.rate_limit_per_minute as number | null) ?? DEFAULT_RATE_LIMIT_PER_MINUTE,
});

/**
 * @openapi
 * /admin/api-keys:
 *   post:
 *     tags: [API Keys]
 *     summary: Create an API key for an partner service
 *     description: The key is returned once and cannot be retrieved again. Admin only.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string, example: Partner Airline App }
 *               rate_limit_per_minute: { type: integer, minimum: 1, maximum: 10000, description: "Defaults to the server default (60)." }
 *               expires_at: { type: string, format: date-time }
 *     responses:
 *       201: { description: "Created. Includes the plaintext `key`, shown once." }
 *       400: { description: Invalid input }
 */
apiKeysRouter.post('/', async (req: Request, res: Response): Promise<void> => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const rateLimit = parseRateLimit(req.body?.rate_limit_per_minute);
  const expiresAt = parseExpiry(req.body?.expires_at);
  if (!name || name.length > 120) { res.status(400).json({ error: 'name is required (max 120 characters)' }); return; }
  if (rateLimit === 'invalid') { res.status(400).json({ error: `rate_limit_per_minute must be an integer from 1 to ${MAX_RATE_LIMIT}` }); return; }
  if (expiresAt === 'invalid') { res.status(400).json({ error: 'expires_at must be a future date-time' }); return; }
  try {
    const { key, prefix, hash } = generateApiKey();
    const { rows } = await query(
      `INSERT INTO api_keys (name, key_prefix, key_hash, rate_limit_per_minute, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, key_prefix, rate_limit_per_minute, expires_at, revoked_at, last_used_at, created_at`,
      [name, prefix, hash, rateLimit, expiresAt, req.user!.id],
    );
    res.status(201).json({ ...present(rows[0]), key, note: 'Store this key now. It cannot be shown again.' });
  } catch (err) {
    logger.error({ err }, 'POST /admin/api-keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /admin/api-keys:
 *   get:
 *     tags: [API Keys]
 *     summary: List API keys with usage
 *     description: Includes the owner's email (partner or admin). Never returns key values. `requests_30d` counts the last 30 days. Admin only.
 *     responses:
 *       200: { description: OK }
 */
apiKeysRouter.get('/', async (_req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `SELECT ${KEY_COLUMNS}, o.email AS owner_email,
              COALESCE(SUM(u.requests), 0)::int AS requests_30d,
              COALESCE(SUM(u.rate_limited), 0)::int AS rate_limited_30d
       FROM api_keys k
       LEFT JOIN users o ON o.id = k.created_by
       LEFT JOIN api_key_usage u ON u.api_key_id = k.id AND u.day > CURRENT_DATE - 30
       GROUP BY k.id, o.email ORDER BY k.created_at DESC`,
    );
    res.status(200).json(rows.map(present));
  } catch (err) {
    logger.error({ err }, 'GET /admin/api-keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /admin/api-keys/{id}:
 *   patch:
 *     tags: [API Keys]
 *     summary: Rename a key or change its rate limit or expiry
 *     description: "Send rate_limit_per_minute as null to go back to the default. Admin only."
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               rate_limit_per_minute: { type: integer, nullable: true }
 *               expires_at: { type: string, format: date-time, nullable: true }
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Invalid input }
 *       404: { description: Not found }
 */
apiKeysRouter.patch('/:id', async (req: Request, res: Response): Promise<void> => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sets: string[] = [];
  const values: unknown[] = [];
  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) { res.status(400).json({ error: 'name must be 1 to 120 characters' }); return; }
    values.push(name); sets.push(`name = $${values.length}`);
  }
  if ('rate_limit_per_minute' in body) {
    const rl = parseRateLimit(body.rate_limit_per_minute);
    if (rl === 'invalid') { res.status(400).json({ error: `rate_limit_per_minute must be an integer from 1 to ${MAX_RATE_LIMIT}, or null` }); return; }
    values.push(rl); sets.push(`rate_limit_per_minute = $${values.length}`);
  }
  if ('expires_at' in body) {
    const ex = parseExpiry(body.expires_at);
    if (ex === 'invalid') { res.status(400).json({ error: 'expires_at must be a future date-time, or null' }); return; }
    values.push(ex); sets.push(`expires_at = $${values.length}`);
  }
  if (sets.length === 0) { res.status(400).json({ error: 'Nothing to update' }); return; }
  try {
    values.push(req.params.id);
    const { rows } = await query(
      `UPDATE api_keys k SET ${sets.join(', ')} WHERE k.id = $${values.length} AND k.revoked_at IS NULL
       RETURNING ${KEY_COLUMNS}, k.key_hash`,
      values,
    ).catch((err: { code?: string }) => { if (err.code === '22P02') return { rows: [] }; throw err; });
    if (rows.length === 0) { res.status(404).json({ error: 'API key not found or already revoked' }); return; }
    const { key_hash, ...row } = rows[0] as Record<string, unknown>;
    forgetApiKey(String(key_hash).trim());
    res.status(200).json(present(row));
  } catch (err) {
    logger.error({ err }, 'PATCH /admin/api-keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /admin/api-keys/{id}:
 *   delete:
 *     tags: [API Keys]
 *     summary: Revoke an API key
 *     description: Takes effect within 30 seconds. Admin only.
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204: { description: Revoked }
 *       404: { description: Not found }
 */
apiKeysRouter.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL RETURNING key_hash`,
      [req.params.id],
    ).catch((err: { code?: string }) => { if (err.code === '22P02') return { rows: [] }; throw err; });
    if (rows.length === 0) { res.status(404).json({ error: 'API key not found or already revoked' }); return; }
    forgetApiKey(String((rows[0] as { key_hash: string }).key_hash).trim());
    res.status(204).end();
  } catch (err) {
    logger.error({ err }, 'DELETE /admin/api-keys error');
    res.status(500).json({ error: 'Internal server error' });
  }
});
