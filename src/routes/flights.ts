import { Router, Request, Response } from 'express';
import { logger } from '../config/logger';
import {
  FEED_AIRPORTS, FeedAirportCode, FeedData, FeedError, FeedFlight, isFeedConfigured, loadFeed, nameAirlines,
} from '../services/flightFeed';
import { addDaysToDate, localDate } from '../services/flightStatus';

/**
 * Flight picture dashboard endpoints: arrivals and departures at Lagos (LOS),
 * Abuja (ABV) and Owerri (QOW), from the Flightradar24 API. Public: no authentication.
 *
 * Common query parameters (all optional):
 *   range    today | yesterday | 7d | 30d   (default 7d)
 *   from,to  YYYY-MM-DD inclusive, Africa/Lagos days; override range; max 30 days
 *   airport  all | LOS | ABV | QOW          (default all)
 */
export const flightsRouter = Router();

const MAX_RANGE_DAYS = 30; // Flightradar24 data may not be stored longer than 30 days
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TZ = 'Africa/Lagos';

class BadRequest extends Error {}

type Filters = {
  from: string;
  to: string;
  days: number;
  airports: FeedAirportCode[];
  airportFilter: string;
};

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
  const today = localDate(new Date());
  let from: string;
  let to: string;
  if (q('from') || q('to')) {
    from = q('from') ?? q('to')!;
    to = q('to') ?? from;
    if (!validDate(from) || !validDate(to)) throw new BadRequest('from and to must be valid YYYY-MM-DD dates');
  } else {
    switch (q('range') ?? '7d') {
      case 'today': from = to = today; break;
      case 'yesterday': from = to = addDaysToDate(today, -1); break;
      case '7d': from = addDaysToDate(today, -6); to = today; break;
      case '30d': from = addDaysToDate(today, -29); to = today; break;
      default: throw new BadRequest('range must be one of today, yesterday, 7d, 30d');
    }
  }
  if (from > to) throw new BadRequest('from must not be after to');
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_RANGE_DAYS) throw new BadRequest(`Date range cannot exceed ${MAX_RANGE_DAYS} days`);

  const airport = (q('airport') ?? 'all').toUpperCase();
  const codes = FEED_AIRPORTS.map((a) => a.code as string);
  if (airport !== 'ALL' && !codes.includes(airport)) {
    throw new BadRequest(`airport must be all or one of: ${codes.join(', ')}`);
  }
  return {
    from, to, days,
    airports: airport === 'ALL' ? FEED_AIRPORTS.map((a) => a.code) : [airport as FeedAirportCode],
    airportFilter: airport === 'ALL' ? 'all' : airport,
  };
}

const passengerOnly = (req: Request): boolean => req.query.passenger_only !== 'false';

async function load(req: Request, f: Filters): Promise<FeedData> {
  return loadFeed({ airports: f.airports, fromDay: f.from, toDay: f.to, passengerOnly: passengerOnly(req) });
}

const rangeBody = (f: Filters) => ({ from: f.from, to: f.to, days: f.days, timezone: TZ });

function count(flights: FeedFlight[]) {
  return {
    flights: flights.length,
    arrivals: flights.filter((x) => x.direction === 'arrival').length,
    departures: flights.filter((x) => x.direction === 'departure').length,
    not_departed: flights.filter((x) => x.status === 'not_departed').length,
    airborne: flights.filter((x) => x.status === 'airborne').length,
    landed: flights.filter((x) => x.status === 'landed').length,
  };
}

function getStatus() {
  return {
    connected: isFeedConfigured(),
    source: 'Flightradar24',
    airports: FEED_AIRPORTS.map(({ code, name, city }) => ({ code, name, city })),
  };
}

async function getSummary(req: Request, f: Filters) {
  const data = await load(req, f);
  const lagosDay = (iso: string | null): string | null =>
    iso ? new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(iso)) : null;

  const byDay = new Map<string, { arrivals: number; departures: number }>();
  for (let d = f.from; d <= f.to; d = addDaysToDate(d, 1)) byDay.set(d, { arrivals: 0, departures: 0 });
  for (const flight of data.flights) {
    const bucket = byDay.get(lagosDay(flight.first_seen_at) ?? '');
    if (bucket) bucket[flight.direction === 'arrival' ? 'arrivals' : 'departures']++;
  }

  return {
    range: rangeBody(f),
    generated_at: new Date().toISOString(),
    truncated: data.truncated,
    totals: count(data.flights),
    by_airport: f.airports.map((code) => {
      const airport = FEED_AIRPORTS.find((a) => a.code === code)!;
      return { code, city: airport.city, name: airport.name, ...count(data.flights.filter((x) => x.airport === code)) };
    }),
    by_day: [...byDay].map(([date, v]) => ({ date, ...v })),
  };
}

async function getFeed(req: Request, f: Filters) {
  const direction = typeof req.query.direction === 'string' ? req.query.direction : 'all';
  if (!['all', 'arrivals', 'departures'].includes(direction)) {
    throw new BadRequest('direction must be one of all, arrivals, departures');
  }
  const status = typeof req.query.status === 'string' ? req.query.status : 'all';
  if (!['all', 'not_departed', 'airborne', 'landed'].includes(status)) {
    throw new BadRequest('status must be one of all, not_departed, airborne, landed');
  }
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
  const pageSize = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? ''), 10) || 25, 1), 100);
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);

  const data = await load(req, f);
  // Airline names are needed up front only when searching by them; otherwise just the page is named.
  const all = search ? await nameAirlines(data.flights) : data.flights;
  const matches = all.filter((x) =>
    (direction === 'all' || x.direction === direction.slice(0, -1)) &&
    (status === 'all' || x.status === status) &&
    (!search || [x.flight_number, x.airline, x.origin.city, x.destination.city, x.registration]
      .some((v) => v?.toLowerCase().includes(search))));

  const pageSlice = matches.slice((page - 1) * pageSize, page * pageSize);
  const pageRows = search ? pageSlice : await nameAirlines(pageSlice);
  return {
    range: rangeBody(f),
    generated_at: new Date().toISOString(),
    truncated: data.truncated,
    data: pageRows,
    page,
    page_size: pageSize,
    total: matches.length,
  };
}

function handler(name: string, fn: (req: Request, filters: Filters) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const filters = parseFilters(req);
      if (!isFeedConfigured()) {
        res.status(503).json({ error: 'Flight feed not connected', connected: false });
        return;
      }
      res.status(200).json(await fn(req, filters));
    } catch (err) {
      if (err instanceof BadRequest) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof FeedError) {
        logger.error({ err: err.message }, `GET /flights/${name} upstream error`);
        res.status(502).json({ error: 'Flight data provider error', connected: true });
        return;
      }
      logger.error({ err }, `GET /flights/${name} error`);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

/**
 * @openapi
 * /flights/status:
 *   get:
 *     tags: [Flights]
 *     summary: Flight feed connection status
 *     description: Drives the Flight feed connected / not connected state.
 *     security: []
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/FlightsStatus' }
 */
flightsRouter.get('/status', (_req, res) => { res.status(200).json(getStatus()); });
/**
 * @openapi
 * /flights/airports:
 *   get:
 *     tags: [Flights]
 *     summary: Airports covered
 *     description: Lagos, Abuja and Owerri.
 *     security: []
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { type: array, items: { $ref: '#/components/schemas/FlightsAirport' } }
 */
flightsRouter.get('/airports', (_req, res) => { res.status(200).json(getStatus().airports); });
/**
 * @openapi
 * /flights/summary:
 *   get:
 *     tags: [Flights]
 *     summary: Arrivals and departures summary
 *     description: Counts per airport and per day for the selected range.
 *     security: []
 *     parameters:
 *       - { in: query, name: range, schema: { type: string, enum: [today, yesterday, 7d, 30d], default: 7d } }
 *       - { in: query, name: from, schema: { type: string, format: date }, description: "Inclusive Lagos day; overrides range. Max span 30 days." }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *       - { in: query, name: airport, schema: { type: string, enum: [all, LOS, ABV, QOW], default: all } }
 *       - { in: query, name: passenger_only, schema: { type: boolean, default: true }, description: "Set false to include private/cargo traffic." }
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/FlightsSummary' }
 *       400: { description: Invalid filter }
 *       502: { description: Flight data provider error }
 *       503: { description: "Flight feed not connected (FR24_API_TOKEN not set)" }
 */
flightsRouter.get('/summary', handler('summary', getSummary));
/**
 * @openapi
 * /flights/feed:
 *   get:
 *     tags: [Flights]
 *     summary: Flight feed
 *     description: Paginated arrivals and departures, newest first.
 *     security: []
 *     parameters:
 *       - { in: query, name: range, schema: { type: string, enum: [today, yesterday, 7d, 30d], default: 7d } }
 *       - { in: query, name: from, schema: { type: string, format: date }, description: "Inclusive Lagos day; overrides range. Max span 30 days." }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *       - { in: query, name: airport, schema: { type: string, enum: [all, LOS, ABV, QOW], default: all } }
 *       - { in: query, name: passenger_only, schema: { type: boolean, default: true }, description: "Set false to include private/cargo traffic." }
 *       - { in: query, name: direction, schema: { type: string, enum: [all, arrivals, departures], default: all } }
 *       - { in: query, name: status, schema: { type: string, enum: [all, not_departed, airborne, landed], default: all } }
 *       - { in: query, name: search, schema: { type: string }, description: "Matches flight number, airline, city or registration." }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/FlightsFeed' }
 *       400: { description: Invalid filter }
 *       502: { description: Flight data provider error }
 *       503: { description: "Flight feed not connected (FR24_API_TOKEN not set)" }
 */
flightsRouter.get('/feed', handler('feed', getFeed));
/**
 * @openapi
 * /flights/dashboard:
 *   get:
 *     tags: [Flights]
 *     summary: Status, summary and first feed page in one call
 *     description: Takes the same parameters as /summary and /feed.
 *     security: []
 *     parameters:
 *       - { in: query, name: range, schema: { type: string, enum: [today, yesterday, 7d, 30d], default: 7d } }
 *       - { in: query, name: from, schema: { type: string, format: date }, description: "Inclusive Lagos day; overrides range. Max span 30 days." }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *       - { in: query, name: airport, schema: { type: string, enum: [all, LOS, ABV, QOW], default: all } }
 *       - { in: query, name: passenger_only, schema: { type: boolean, default: true }, description: "Set false to include private/cargo traffic." }
 *       - { in: query, name: direction, schema: { type: string, enum: [all, arrivals, departures], default: all } }
 *       - { in: query, name: status, schema: { type: string, enum: [all, not_departed, airborne, landed], default: all } }
 *       - { in: query, name: search, schema: { type: string }, description: "Matches flight number, airline, city or registration." }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *     responses:
 *       200:
 *         description: OK
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/FlightsDashboard' }
 *       400: { description: Invalid filter }
 *       502: { description: Flight data provider error }
 *       503: { description: "Flight feed not connected (FR24_API_TOKEN not set)" }
 */
flightsRouter.get('/dashboard', handler('dashboard', async (req, f) => {
  const [summary, feed] = await Promise.all([getSummary(req, f), getFeed(req, f)]);
  return { status: getStatus(), summary, feed };
}));
