import { Router, Request, Response } from 'express';
import { query } from '../config/database';
import { logger } from '../config/logger';
import { ENQUIRY_CATEGORIES } from '../services/interactionAnalytics';

/**
 * FAAN Assist management dashboard endpoints. Public: no authentication.
 *
 * Common query parameters (all optional):
 *   range     today | yesterday | 7d | 30d      (default 7d)
 *   from, to  YYYY-MM-DD, inclusive, Africa/Lagos days — override `range`
 *   category  one of GET /analytics/categories → options
 *
 * Only metadata is returned, never conversation contents. The one exception is
 * the FAQ / unanswered widgets, which return PII-scrubbed question text.
 */
export const analyticsRouter = Router();

const TZ = 'Africa/Lagos';
const MAX_RANGE_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class BadRequest extends Error {}

type Range = { from: string; to: string; prevFrom: string; prevTo: string; days: number };
type Filters = { range: Range; category: string | null };

function lagosToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function validDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseFilters(req: Request): Filters {
  const q = (name: string): string | undefined => {
    const v = req.query[name];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };

  const today = lagosToday();
  let from: string;
  let to: string;

  if (q('from') || q('to')) {
    from = q('from') ?? q('to')!;
    to = q('to') ?? from;
    if (!validDate(from) || !validDate(to)) throw new BadRequest('from and to must be valid YYYY-MM-DD dates');
  } else {
    switch (q('range') ?? '7d') {
      case 'today': from = to = today; break;
      case 'yesterday': from = to = addDays(today, -1); break;
      case '7d': from = addDays(today, -6); to = today; break;
      case '30d': from = addDays(today, -29); to = today; break;
      default: throw new BadRequest('range must be one of today, yesterday, 7d, 30d');
    }
  }

  if (from > to) throw new BadRequest('from must not be after to');
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_RANGE_DAYS) throw new BadRequest(`Date range cannot exceed ${MAX_RANGE_DAYS} days`);

  const category = q('category') ?? null;
  if (category && category !== 'all' && !(ENQUIRY_CATEGORIES as readonly string[]).includes(category)) {
    throw new BadRequest(`category must be one of: ${ENQUIRY_CATEGORIES.join(', ')}`);
  }

  return {
    range: { from, to, days, prevFrom: addDays(from, -days), prevTo: addDays(from, -1) },
    category: category === 'all' ? null : category,
  };
}

// Day-aligned window in Lagos time: [from 00:00, to+1 00:00).
const inWindow = (alias: string, fromParam: string, toParam: string): string =>
  `${alias}.created_at >= (${fromParam}::date)::timestamp AT TIME ZONE '${TZ}'
   AND ${alias}.created_at < ((${toParam}::date + 1))::timestamp AT TIME ZONE '${TZ}'`;

const num = (value: unknown): number => Number(value ?? 0);
const pct = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
const changePct = (current: number | null, previous: number | null): number | null =>
  current === null || previous === null || previous === 0
    ? null
    : Math.round(((current - previous) / previous) * 1000) / 10;

function limitParam(req: Request, fallback: number, max: number): number {
  const n = Number.parseInt(String(req.query.limit ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

async function windowTotals(from: string, to: string, category: string | null) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS total,
            COUNT(DISTINCT user_key)::int AS users,
            COUNT(*) FILTER (WHERE response_status = 'successful')::int AS successful,
            COUNT(*) FILTER (WHERE response_status = 'fallback')::int AS fallback,
            COUNT(*) FILTER (WHERE response_status = 'cancelled')::int AS cancelled,
            AVG(response_time_ms) FILTER (WHERE response_status <> 'cancelled') AS avg_ms
       FROM ai_interactions i
      WHERE ${inWindow('i', '$1', '$2')} AND ($3::text IS NULL OR i.category = $3)`,
    [from, to, category],
  );
  const r = rows[0];
  return {
    total: num(r.total),
    users: num(r.users),
    successful: num(r.successful),
    fallback: num(r.fallback),
    cancelled: num(r.cancelled),
    avgMs: r.avg_ms === null ? null : Math.round(Number(r.avg_ms)),
  };
}

const rangeBody = (r: Range) => ({ from: r.from, to: r.to, days: r.days });

async function getOverview({ range, category }: Filters) {
  const [cur, prev] = await Promise.all([
    windowTotals(range.from, range.to, category),
    windowTotals(range.prevFrom, range.prevTo, category),
  ]);
  const metric = (value: number | null, previous: number | null) => ({
    value,
    previous,
    change_pct: changePct(value, previous),
  });
  return {
    range: rangeBody(range),
    previous_range: { from: range.prevFrom, to: range.prevTo },
    category,
    metrics: {
      ai_interactions: metric(cur.total, prev.total),
      unique_users: metric(cur.users, prev.users),
      successful_responses: metric(cur.successful, prev.successful),
      fallback_responses: metric(cur.fallback, prev.fallback),
      avg_response_time_ms: metric(cur.avgMs, prev.avgMs),
    },
  };
}

async function getTrend({ range, category }: Filters) {
  if (range.days === 1) {
    const { rows } = await query(
      `SELECT to_char(h, 'YYYY-MM-DD"T"HH24:MI') AS bucket,
              COUNT(i.id)::int AS interactions,
              COUNT(DISTINCT i.user_key)::int AS unique_users
         FROM generate_series(($1::date)::timestamp, ($1::date)::timestamp + INTERVAL '23 hours', INTERVAL '1 hour') h
         LEFT JOIN ai_interactions i
           ON date_trunc('hour', i.created_at AT TIME ZONE '${TZ}') = h
          AND ($2::text IS NULL OR i.category = $2)
        GROUP BY h ORDER BY h`,
      [range.from, category],
    );
    return { granularity: 'hour', timezone: TZ, points: rows };
  }

  const { rows } = await query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS bucket,
            COUNT(i.id)::int AS interactions,
            COUNT(DISTINCT i.user_key)::int AS unique_users
       FROM generate_series($1::date, $2::date, INTERVAL '1 day') d
       LEFT JOIN ai_interactions i
         ON (i.created_at AT TIME ZONE '${TZ}')::date = d::date
        AND ($3::text IS NULL OR i.category = $3)
      GROUP BY d ORDER BY d`,
    [range.from, range.to, category],
  );
  return { granularity: 'day', timezone: TZ, points: rows };
}

async function getResponsePerformance({ range, category }: Filters) {
  const t = await windowTotals(range.from, range.to, category);
  return {
    total: t.total,
    successful: { count: t.successful, percentage: pct(t.successful, t.total) },
    fallback: { count: t.fallback, percentage: pct(t.fallback, t.total) },
    cancelled: { count: t.cancelled, percentage: pct(t.cancelled, t.total) },
  };
}

async function getEngagement({ range, category }: Filters) {
  const t = await windowTotals(range.from, range.to, category);
  return {
    unique_users: t.users,
    interactions_per_user: t.users > 0 ? Math.round((t.total / t.users) * 100) / 100 : null,
    successful_responses: { count: t.successful, percentage: pct(t.successful, t.total) },
    avg_response_time_ms: t.avgMs,
  };
}

async function getQuestions(
  { range, category }: Filters,
  onlyFallback: boolean,
  limit: number,
) {
  const { rows } = await query(
    `SELECT MIN(question) AS question,
            COUNT(*)::int AS count,
            MODE() WITHIN GROUP (ORDER BY category) AS category,
            MAX(created_at) AS last_asked_at
       FROM (
         SELECT question, category, created_at,
                btrim(regexp_replace(regexp_replace(lower(question), '[^a-z0-9 ]+', ' ', 'g'), '\\s+', ' ', 'g')) AS norm
           FROM ai_interactions i
          WHERE ${inWindow('i', '$1', '$2')}
            AND ($3::text IS NULL OR i.category = $3)
            AND ($4::boolean = FALSE OR i.response_status = 'fallback')
       ) q
      WHERE length(norm) > 3
      GROUP BY norm
      ORDER BY count DESC, last_asked_at DESC
      LIMIT $5`,
    [range.from, range.to, category, onlyFallback, limit],
  );
  return rows.map((r) => ({
    question: r.question as string,
    count: r.count as number,
    category: r.category as string,
    last_asked_at: r.last_asked_at as string,
  }));
}

// Ignores the category filter on purpose: this widget shows the category split
// itself, and its list doubles as the options for the category dropdown.
async function getCategories({ range }: Filters) {
  const { rows } = await query(
    `SELECT category, COUNT(*)::int AS count
       FROM ai_interactions i
      WHERE ${inWindow('i', '$1', '$2')}
      GROUP BY category`,
    [range.from, range.to],
  );
  const counts = new Map(rows.map((r) => [r.category as string, r.count as number]));
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return {
    total,
    categories: ENQUIRY_CATEGORIES.map((name) => ({
      category: name,
      count: counts.get(name) ?? 0,
      percentage: pct(counts.get(name) ?? 0, total),
    })).sort((a, b) => b.count - a.count),
    options: ENQUIRY_CATEGORIES,
  };
}

async function getInteractions(req: Request, { range, category }: Filters) {
  const status = typeof req.query.status === 'string' ? req.query.status : 'all';
  if (!['all', 'successful', 'fallback', 'cancelled'].includes(status)) {
    throw new BadRequest('status must be one of all, successful, fallback, cancelled');
  }
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
  const pageSize = limitParam(req, 20, 100);
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);

  const where = `${inWindow('i', '$1', '$2')}
    AND ($3::text IS NULL OR i.category = $3)
    AND ($4::text = 'all' OR i.response_status = $4)
    AND ($5::text = '' OR position($5 in lower(i.id::text)) > 0 OR position($5 in lower(i.category)) > 0)`;
  const params = [range.from, range.to, category, status, search];

  const [data, count] = await Promise.all([
    query(
      `SELECT i.id, i.created_at, i.category, i.response_status, i.response_time_ms, i.channel
         FROM ai_interactions i
        WHERE ${where}
        ORDER BY i.created_at DESC
        LIMIT $6 OFFSET $7`,
      [...params, pageSize, (page - 1) * pageSize],
    ),
    query(`SELECT COUNT(*)::int AS total FROM ai_interactions i WHERE ${where}`, params),
  ]);

  return { data: data.rows, page, page_size: pageSize, total: num(count.rows[0].total) };
}

async function getStatus() {
  const { rows } = await query(`SELECT COUNT(*)::int AS total, MAX(created_at) AS last_at FROM ai_interactions`);
  return {
    connected: true,
    total_interactions: num(rows[0].total),
    last_interaction_at: rows[0].last_at ?? null,
  };
}

function handler(name: string, fn: (req: Request, filters: Filters) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      res.status(200).json(await fn(req, parseFilters(req)));
    } catch (err) {
      if (err instanceof BadRequest) {
        res.status(400).json({ error: err.message });
        return;
      }
      logger.error({ err }, `GET /analytics/${name} error`);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

/**
 * @openapi
 * /analytics/status:
 *   get:
 *     tags: [Analytics]
 *     summary: Dashboard connection status
 *     description: |
 *       Drives the Connected / Not connected badge. No filters. Returns `connected: false` (still HTTP 200) if the database query fails.
 *     security: []
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsStatus' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/status', async (_req, res) => {
  try {
    res.status(200).json(await getStatus());
  } catch (err) {
    logger.error({ err }, 'GET /analytics/status error');
    res.status(200).json({ connected: false, total_interactions: 0, last_interaction_at: null });
  }
});

/**
 * @openapi
 * /analytics/dashboard:
 *   get:
 *     tags: [Analytics]
 *     summary: Every dashboard widget in one response
 *     description: |
 *       Overview, trend, response performance, FAQs, unanswered questions, engagement, categories and the first page of interactions for the selected filters. FAQ and unanswered lists are fixed at 10 items.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *       - $ref: '#/components/parameters/AnalyticsInteractionStatus'
 *       - $ref: '#/components/parameters/AnalyticsInteractionSearch'
 *       - $ref: '#/components/parameters/AnalyticsPage'
 *       - $ref: '#/components/parameters/AnalyticsPageSize'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsDashboard' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/dashboard', handler('dashboard', async (req, f) => {
  const [status, overview, trend, performance, faqs, unanswered, engagement, categories, interactions] =
    await Promise.all([
      getStatus(),
      getOverview(f),
      getTrend(f),
      getResponsePerformance(f),
      getQuestions(f, false, 10),
      getQuestions(f, true, 10),
      getEngagement(f),
      getCategories(f),
      getInteractions(req, f),
    ]);
  return {
    generated_at: new Date().toISOString(),
    status, overview, trend, response_performance: performance,
    frequently_asked_questions: faqs, unanswered_questions: unanswered,
    user_engagement: engagement, categories, interactions,
  };
}));

/**
 * @openapi
 * /analytics/overview:
 *   get:
 *     tags: [Analytics]
 *     summary: AI interaction overview
 *     description: |
 *       Interactions, unique users, successful and fallback responses and average response time, each compared with the previous period of equal length.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsOverview' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/overview', handler('overview', (_req, f) => getOverview(f)));

/**
 * @openapi
 * /analytics/trend:
 *   get:
 *     tags: [Analytics]
 *     summary: Interaction trend
 *     description: |
 *       Interactions and unique users per day (per hour when the range is a single day), zero-filled.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsTrend' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/trend', handler('trend', (_req, f) => getTrend(f)));

/**
 * @openapi
 * /analytics/response-performance:
 *   get:
 *     tags: [Analytics]
 *     summary: Response performance
 *     description: |
 *       How interactions were answered: successful, fallback or cancelled, with counts and percentages.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsResponsePerformance' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/response-performance', handler('response-performance', (_req, f) => getResponsePerformance(f)));

/**
 * @openapi
 * /analytics/faqs:
 *   get:
 *     tags: [Analytics]
 *     summary: Frequently asked questions
 *     description: |
 *       Most common questions, matched after lower-casing and stripping punctuation. Question text is PII-scrubbed.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *       - $ref: '#/components/parameters/AnalyticsQuestionLimit'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { type: array, items: { $ref: '#/components/schemas/AnalyticsQuestion' } }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/faqs', handler('faqs', (req, f) => getQuestions(f, false, limitParam(req, 10, 50))));

/**
 * @openapi
 * /analytics/unanswered:
 *   get:
 *     tags: [Analytics]
 *     summary: Unanswered questions
 *     description: |
 *       Questions that received a fallback response, most frequent first.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *       - $ref: '#/components/parameters/AnalyticsQuestionLimit'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { type: array, items: { $ref: '#/components/schemas/AnalyticsQuestion' } }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/unanswered', handler('unanswered', (req, f) => getQuestions(f, true, limitParam(req, 10, 50))));

/**
 * @openapi
 * /analytics/engagement:
 *   get:
 *     tags: [Analytics]
 *     summary: User engagement
 *     description: |
 *       Unique users, interactions per user, successful responses and average response time. Anonymous visitors are counted by a non-reversible IP hash.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsEngagement' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/engagement', handler('engagement', (_req, f) => getEngagement(f)));

/**
 * @openapi
 * /analytics/categories:
 *   get:
 *     tags: [Analytics]
 *     summary: Common enquiry categories
 *     description: |
 *       Interaction count and share per category, plus `options` for the category dropdown. Ignores the `category` filter.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsCategories' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/categories', handler('categories', (_req, f) => getCategories(f)));

/**
 * @openapi
 * /analytics/interactions:
 *   get:
 *     tags: [Analytics]
 *     summary: Interactions table (metadata only)
 *     description: |
 *       Paginated, newest first. No message contents or personal information.
 *     security: []
 *     parameters:
 *       - $ref: '#/components/parameters/AnalyticsRange'
 *       - $ref: '#/components/parameters/AnalyticsFrom'
 *       - $ref: '#/components/parameters/AnalyticsTo'
 *       - $ref: '#/components/parameters/AnalyticsCategory'
 *       - $ref: '#/components/parameters/AnalyticsInteractionStatus'
 *       - $ref: '#/components/parameters/AnalyticsInteractionSearch'
 *       - $ref: '#/components/parameters/AnalyticsPage'
 *       - $ref: '#/components/parameters/AnalyticsPageSize'
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AnalyticsInteractions' }
 *       400:
 *         description: Invalid filter
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
analyticsRouter.get('/interactions', handler('interactions', (req, f) => getInteractions(req, f)));
