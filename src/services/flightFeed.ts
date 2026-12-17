import { config } from '../config/env';
import {
  AIRLINES, FR24_BASE_URL, Fr24Flight, addDaysToDate, cityName, getAirlineNames, dayRangeUtc, str,
} from './flightStatus';

export const FEED_AIRPORTS = [
  { code: 'LOS', icao: 'DNMM', name: 'Murtala Muhammed International Airport', city: 'Lagos' },
  { code: 'ABV', icao: 'DNAA', name: 'Nnamdi Azikiwe International Airport', city: 'Abuja' },
  { code: 'QOW', icao: 'DNIM', name: 'Sam Mbakwe International Airport', city: 'Owerri' },
] as const;

export type FeedAirportCode = (typeof FEED_AIRPORTS)[number]['code'];
export type FlightStatus = 'not_departed' | 'airborne' | 'landed';
export type Direction = 'arrival' | 'departure';

export type FeedFlight = {
  id: string;
  airport: FeedAirportCode;
  direction: Direction;
  flight_number: string | null;
  airline: string | null;
  origin: { code: string | null; city: string };
  destination: { code: string | null; city: string };
  status: FlightStatus;
  takeoff_at: string | null;
  landed_at: string | null;
  first_seen_at: string | null;
  aircraft_type: string | null;
  registration: string | null;
};

const WINDOW_DAYS = 14; // Flightradar24's maximum range per request
const PER_WINDOW_LIMIT = 3000;
const CACHE_MS = 5 * 60 * 1000; // keeps API credit use down; well under FR24's 30-day storage limit
const REQUEST_TIMEOUT_MS = 30_000;

export function isFeedConfigured(): boolean {
  return Boolean(config.fr24ApiToken);
}

export class FeedError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
  }
}

type RawResult = { flights: Fr24Flight[]; truncated: boolean };
const cache = new Map<string, { at: number; value: Promise<RawResult> }>();

async function fetchWindow(icao: string, from: string, to: string): Promise<RawResult> {
  const params = new URLSearchParams({
    airports: `both:${icao}`,
    flight_datetime_from: from,
    flight_datetime_to: to,
    sort: 'desc',
    limit: String(PER_WINDOW_LIMIT),
  });
  const response = await fetch(`${FR24_BASE_URL}/flight-summary/light?${params}`, {
    headers: {
      Accept: 'application/json',
      'Accept-Version': 'v1',
      Authorization: `Bearer ${config.fr24ApiToken}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    throw new FeedError(`Flightradar24 returned HTTP ${response.status}: ${body}`, response.status);
  }
  const payload = await response.json().catch(() => null) as { data?: unknown } | null;
  if (!payload || !Array.isArray(payload.data)) throw new FeedError('Flightradar24 returned an unexpected response.');
  return { flights: payload.data as Fr24Flight[], truncated: payload.data.length >= PER_WINDOW_LIMIT };
}

function cachedWindow(icao: string, from: string, to: string): Promise<RawResult> {
  const key = `${icao}|${from}|${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = fetchWindow(icao, from, to);
  cache.set(key, { at: Date.now(), value });
  value.catch(() => cache.delete(key)); // never cache a failure
  return value;
}

async function fetchRange(icao: string, fromDay: string, toDay: string): Promise<RawResult> {
  const windows: Array<[string, string]> = [];
  for (let start = fromDay; start <= toDay; start = addDaysToDate(start, WINDOW_DAYS)) {
    const end = addDaysToDate(start, WINDOW_DAYS - 1) < toDay ? addDaysToDate(start, WINDOW_DAYS - 1) : toDay;
    windows.push([dayRangeUtc(start).from, dayRangeUtc(end).to]);
  }
  const results = await Promise.all(windows.map(([from, to]) => cachedWindow(icao, from, to)));
  return { flights: results.flatMap((r) => r.flights), truncated: results.some((r) => r.truncated) };
}

function isoOrNull(value: unknown): string | null {
  const raw = str(value);
  if (!raw) return null;
  const date = new Date(raw.endsWith('Z') ? raw : `${raw}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function statusOf(item: Fr24Flight): FlightStatus {
  if (isoOrNull(item.datetime_landed)) return 'landed';
  if (isoOrNull(item.datetime_takeoff)) return item.flight_ended === true ? 'landed' : 'airborne';
  return 'not_departed';
}

const ICAO_TO_IATA = Object.fromEntries(FEED_AIRPORTS.map((a) => [a.icao, a.code]));

function endpoint(icao: string | undefined): { code: string | null; city: string } {
  return { code: icao ? ICAO_TO_IATA[icao] ?? icao : null, city: cityName(icao) };
}

// Passenger services have an IATA-style number like "P47134"; skips private jets and registrations.
function flightNumber(item: Fr24Flight): string | null {
  const match = str(item.flight)?.match(/^([A-Z0-9]{2})(\d{1,4})$/);
  return match && !/^N\d/.test(match[0]) ? `${match[1]} ${match[2]}` : null;
}

export type FeedQuery = { airports: readonly FeedAirportCode[]; fromDay: string; toDay: string; passengerOnly: boolean };

export type FeedData = { flights: FeedFlight[]; truncated: boolean };

// Unnamed airline: fall back to the airline lookup the chat uses; names are resolved later, per page.
export async function loadFeed(query: FeedQuery): Promise<FeedData> {
  if (!config.fr24ApiToken) throw new FeedError('FR24_API_TOKEN is not configured.');

  const perAirport = await Promise.all(
    query.airports.map(async (code) => {
      const airport = FEED_AIRPORTS.find((a) => a.code === code)!;
      const raw = await fetchRange(airport.icao, query.fromDay, query.toDay);
      return { airport, raw };
    }),
  );

  const flights: FeedFlight[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const { airport, raw } of perAirport) {
    truncated ||= raw.truncated;
    for (const item of raw.flights) {
      const number = flightNumber(item);
      if (query.passengerOnly && !number) continue;
      const origin = str(item.orig_icao);
      const destination = str(item.dest_icao_actual) ?? str(item.dest_icao);
      const direction: Direction | null =
        destination === airport.icao ? 'arrival' : origin === airport.icao ? 'departure' : null;
      if (!direction) continue;

      const id = `${str(item.fr24_id) ?? `${number}-${str(item.first_seen)}`}:${airport.code}`;
      if (seen.has(id)) continue;
      seen.add(id);
      flights.push({
        id,
        airport: airport.code,
        direction,
        flight_number: number,
        airline: str(item.operating_as) ?? null, // replaced with the airline's name per page
        origin: endpoint(origin),
        destination: endpoint(destination),
        status: statusOf(item),
        takeoff_at: isoOrNull(item.datetime_takeoff),
        landed_at: isoOrNull(item.datetime_landed),
        first_seen_at: isoOrNull(item.first_seen),
        aircraft_type: str(item.type) ?? null,
        registration: str(item.reg) ?? null,
      });
    }
  }
  flights.sort((a, b) => (b.first_seen_at ?? '').localeCompare(a.first_seen_at ?? ''));
  return { flights, truncated };
}

// Swaps each flight's airline ICAO code for its name (Flightradar24 airlines endpoint, cached).
export async function nameAirlines(flights: FeedFlight[]): Promise<FeedFlight[]> {
  const asRaw = flights.map((f) => ({ operating_as: f.airline }));
  const names = await getAirlineNames(asRaw);
  return flights.map((f) => {
    const prefix = f.flight_number?.split(' ')[0];
    return { ...f, airline: (f.airline && names.get(f.airline)) || (prefix ? AIRLINES[prefix] : undefined) || f.airline };
  });
}
