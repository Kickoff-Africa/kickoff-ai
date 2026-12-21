import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { query } from '../config/database';
import { logger } from '../config/logger';

/**
 * API key authentication and rate limiting for the partner API (/partner/v1).
 * Used only by that router; the existing public and JWT endpoints don't touch it.
 *
 * Send the key as `X-API-Key: <key>` or `Authorization: Bearer <key>`.
 * Limits are per key, per minute. The counters live in this process's memory,
 * which is correct for a single container; with several replicas each would
 * enforce the limit separately.
 */

export const DEFAULT_RATE_LIMIT_PER_MINUTE = parseInt(process.env.PARTNER_API_RATE_LIMIT ?? '60', 10);
const WINDOW_MS = 60_000;
const KEY_CACHE_MS = 30_000; // how long a key lookup is reused, so revoking takes effect within this time
const BAD_KEY_LIMIT = 20; // wrong-key attempts allowed per IP per minute

export type ApiKeyRecord = { id: string; name: string; rateLimit: number };

declare global {
  namespace Express {
    interface Request {
      apiKey?: ApiKeyRecord;
    }
  }
}

export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const key = `kf_live_${crypto.randomBytes(32).toString('base64url')}`;
  return { key, prefix: key.slice(0, 12), hash: hashApiKey(key) };
}

function extractKey(req: Request): string | null {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim() || null;
  return null;
}

type Window = { start: number; count: number };
const windows = new Map<string, Window>();
const badKeyAttempts = new Map<string, Window>();
const keyCache = new Map<string, { record: ApiKeyRecord | null; until: number }>();

function hit(map: Map<string, Window>, id: string, now: number): Window {
  let w = map.get(id);
  if (!w || now - w.start >= WINDOW_MS) {
    w = { start: now, count: 0 };
    map.set(id, w);
  }
  w.count++;
  return w;
}

// Drop expired windows so the maps can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const map of [windows, badKeyAttempts]) {
    for (const [id, w] of map) if (now - w.start >= WINDOW_MS) map.delete(id);
  }
  for (const [hash, entry] of keyCache) if (entry.until <= now) keyCache.delete(hash);
}, WINDOW_MS).unref();

async function lookup(hash: string, now: number): Promise<ApiKeyRecord | null> {
  const cached = keyCache.get(hash);
  if (cached && cached.until > now) return cached.record;
  const { rows } = await query(
    `SELECT id, name, rate_limit_per_minute FROM api_keys
     WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`,
    [hash],
  );
  const row = rows[0] as { id: string; name: string; rate_limit_per_minute: number | null } | undefined;
  const record = row
    ? { id: row.id, name: row.name, rateLimit: row.rate_limit_per_minute ?? DEFAULT_RATE_LIMIT_PER_MINUTE }
    : null;
  keyCache.set(hash, { record, until: now + KEY_CACHE_MS });
  return record;
}

/** Evict a key from the lookup cache (used when it is revoked or its limit changes). */
export function forgetApiKey(hash: string): void {
  keyCache.delete(hash);
}

function recordUsage(id: string, limited: boolean): void {
  query(
    `INSERT INTO api_key_usage (api_key_id, day, requests, rate_limited)
     VALUES ($1, CURRENT_DATE, 1, $2)
     ON CONFLICT (api_key_id, day) DO UPDATE
       SET requests = api_key_usage.requests + 1, rate_limited = api_key_usage.rate_limited + $2`,
    [id, limited ? 1 : 0],
  )
    .then(() => query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [id]))
    .catch((err) => logger.warn({ err }, 'Failed to record API key usage'));
}

export async function apiKeyAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const now = Date.now();
  try {
    const supplied = extractKey(req);
    const record = supplied ? await lookup(hashApiKey(supplied), now) : null;

    if (!record) {
      const attempts = hit(badKeyAttempts, req.ip ?? 'unknown', now);
      if (attempts.count > BAD_KEY_LIMIT) {
        res.setHeader('Retry-After', Math.ceil((attempts.start + WINDOW_MS - now) / 1000));
        res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
        return;
      }
      res.status(401).json({ error: supplied ? 'Invalid or revoked API key' : 'API key required. Send it in the X-API-Key header.' });
      return;
    }

    const w = hit(windows, record.id, now);
    const resetSeconds = Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000));
    res.setHeader('RateLimit-Limit', record.rateLimit);
    res.setHeader('RateLimit-Remaining', Math.max(0, record.rateLimit - w.count));
    res.setHeader('RateLimit-Reset', resetSeconds);

    if (w.count > record.rateLimit) {
      recordUsage(record.id, true);
      res.setHeader('Retry-After', resetSeconds);
      res.status(429).json({ error: 'Rate limit exceeded', limit: record.rateLimit, window_seconds: 60, retry_after_seconds: resetSeconds });
      return;
    }

    recordUsage(record.id, false);
    req.apiKey = record;
    next();
  } catch (err) {
    logger.error({ err }, 'API key check failed');
    res.status(500).json({ error: 'Internal server error' });
  }
}
