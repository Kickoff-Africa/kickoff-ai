import { config } from '../config/env';

const FR24_BASE_URL = 'https://fr24api.flightradar24.com/api';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_FLIGHTS_REPORTED = 8;

type ConversationMessage = { role: 'user' | 'assistant'; content: string };

export type FlightStatusQuery =
  | { kind: 'flight'; flightNumber: string; date: string }
  | { kind: 'route'; origin: string; destination: string; date: string };

export type FlightStatusResults = {
  query: FlightStatusQuery;
  checkedAt: string;
  flights: string[];
  total: number;
};

export class FlightStatusError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
  }
}

export function isFlightStatusConfigured(): boolean {
  return Boolean(config.fr24ApiToken);
}

function validDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function localDate(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}

function extractDates(text: string, now: Date): string[] {
  const dates: string[] = [];
  const seen = new Set<string>();

  const addDate = (year: number, month: number, day: number): void => {
    const value = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (validDate(value) && !seen.has(value)) {
      seen.add(value);
      dates.push(value);
    }
  };

  for (const match of text.matchAll(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g)) {
    addDate(Number(match[1]), Number(match[2]), Number(match[3]));
  }

  for (const match of text.matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/g)) {
    addDate(Number(match[3]), Number(match[2]), Number(match[1]));
  }

  const monthNames = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const monthIndex = new Map([
    ['jan', 1], ['feb', 2], ['mar', 3], ['apr', 4], ['may', 5], ['jun', 6],
    ['jul', 7], ['aug', 8], ['sep', 9], ['oct', 10], ['nov', 11], ['dec', 12],
  ]);
  const monthPattern = new RegExp(`\\b(\\d{1,2})\\s+(${monthNames})\\s+(20\\d{2})\\b`, 'gi');
  for (const match of text.matchAll(monthPattern)) {
    const month = monthIndex.get(match[2].slice(0, 3).toLowerCase());
    if (month) addDate(Number(match[3]), month, Number(match[1]));
  }

  const ordinalMonthPattern = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthNames})(?:\\s+(20\\d{2}))?\\b`, 'gi');
  for (const match of text.matchAll(ordinalMonthPattern)) {
    const month = monthIndex.get(match[2].slice(0, 3).toLowerCase());
    const year = match[3] ? Number(match[3]) : Number(localDate(now).slice(0, 4));
    if (month) addDate(year, month, Number(match[1]));
  }

  const relativeDate = text.match(/\b(today|tomorrow)\b/i)?.[1]?.toLowerCase();
  if (relativeDate) {
    const date = new Date(`${localDate(now)}T00:00:00.000Z`);
    if (relativeDate === 'tomorrow') date.setUTCDate(date.getUTCDate() + 1);
    addDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }

  return dates.sort();
}

function extractAirportPair(text: string): { origin?: string; destination?: string } {
  const explicitPair = text.match(/\b([A-Z]{3})\s*(?:to|→|[-–])\s*([A-Z]{3})\b/i);
  if (explicitPair && !(explicitPair[1].toLowerCase() === 'one' && explicitPair[2].toLowerCase() === 'way')) {
    return { origin: explicitPair[1].toUpperCase(), destination: explicitPair[2].toUpperCase() };
  }

  const cityCodes: Record<string, string> = {
    abuja: 'ABV',
    lagos: 'LOS',
    'port harcourt': 'PHC',
    enugu: 'ENU',
    akure: 'AKR',
    kano: 'KAN',
    owerri: 'QOW',
    benin: 'BNI',
    edo: 'BNI',
    ilorin: 'ILR',
    kwara: 'ILR',
    sokoto: 'SKO',
    anambra: 'ANA',
    ibadan: 'IBA',
    maiduguri: 'MIU',
    kaduna: 'KAD',
  };
  const cityPattern = Object.keys(cityCodes).sort((a, b) => b.length - a.length).join('|');
  const namedPair = text.match(
    new RegExp(`\\b(?:from\\s+)?(${cityPattern})(?:\\s+state)?\\s+(?:to|→|[-–])\\s*(${cityPattern})(?:\\s+state)?\\b`, 'i'),
  );
  if (namedPair) {
    return {
      origin: cityCodes[namedPair[1].toLowerCase()],
      destination: cityCodes[namedPair[2].toLowerCase()],
    };
  }

  const origin = text.match(/\borigin\s*[:=]\s*([A-Z]{3})\b/i)
    ?? text.match(/\bfrom\s+([A-Z]{3})\b/i);
  const destination = text.match(/\bdestination\s*[:=]\s*([A-Z]{3})\b/i)
    ?? text.match(/\bto\s+([A-Z]{3})\b/i);
  return {
    origin: origin?.[1].toUpperCase(),
    destination: destination?.[1].toUpperCase(),
  };
}


// IATA designator (2 chars, at least one letter) + 1-4 digit number, e.g. "P4 7120", "QI301".
function extractFlightNumber(text: string): string | undefined {
  const match = text.match(/\b([A-Z][A-Z0-9]|[A-Z0-9][A-Z])\s?(\d{2,4})\b/i);
  return match ? `${match[1]}${match[2]}`.toUpperCase() : undefined;
}

function isFlightTopic(content: string): boolean {
  return /\b(flights?|fly(?:ing)?|landed|arriv\w*|depart\w*|delay\w*|cancel\w*|boarding|airline|status|on time|late|what time)\b/i.test(content);
}

function isPendingFlightConversation(messages: ConversationMessage[]): boolean {
  return messages
    .filter((message) => message.role === 'assistant')
    .slice(-2)
    .some((message) => message.content.includes('To look up flight status'));
}

export function getFlightRequestState(messages: ConversationMessage[], now = new Date()):
  | { kind: 'not-flight' }
  | { kind: 'clarification'; response: string }
  | { kind: 'ready'; query: FlightStatusQuery } {
  const latestUser = [...messages].reverse().find((message) => message.role === 'user');
  if (!latestUser) return { kind: 'not-flight' };

  const pendingFollowUp = isPendingFlightConversation(messages);
  const latestPair = extractAirportPair(latestUser.content);
  const latestFlightNumber = extractFlightNumber(latestUser.content);
  // A route plus any travel wording counts ("I want to travel from Lagos to Abuja today"),
  // not just the word "flight". A flight number still needs a flight-ish word to avoid false hits.
  const travelIntent = /\b(travel\w*|trip|go(?:ing)?|fly(?:ing)?|ticket|book\w*|schedules?|fares?|one[\s-]?way|return|round[\s-]?trip)\b/i
    .test(latestUser.content);
  const hasRoute = Boolean(latestPair.origin && latestPair.destination);
  const groundTransport = /\b(bus|buses|road|train|rail|drive|driving|car|taxi|uber|bolt)\b/i.test(latestUser.content);
  const explicit = (hasRoute && !groundTransport && (travelIntent || isFlightTopic(latestUser.content))) ||
    (Boolean(latestFlightNumber) && isFlightTopic(latestUser.content));
  const asksGenerally = /\b(flight status|status of (?:my |the )?flight|check (?:my |the )?flight|flight (?:delayed|cancelled)|has .* (?:landed|arrived)|is .*flight .* (?:on time|delayed))\b/i
    .test(latestUser.content);
  if (!explicit && !asksGenerally && !pendingFollowUp) return { kind: 'not-flight' };

  // Combine the user's recent messages so a follow-up ("ABV to LOS, today") works.
  const userText = messages
    .filter((message) => message.role === 'user')
    .slice(-3)
    .map((message) => message.content)
    .join('\n');

  const flightNumber = extractFlightNumber(userText);
  const pair = extractAirportPair(userText);
  const dates = extractDates(userText, now);
  const today = localDate(now);
  const date = dates[0] ?? today;

  if (!flightNumber && !(pair.origin && pair.destination)) {
    return {
      kind: 'clarification',
      response:
        'To look up flight status, please send the flight number (for example, P4 7120) ' +
        'or the route (for example, ABV to LOS), and the date if it is not today.',
    };
  }
  if (date > today) {
    return {
      kind: 'clarification',
      response:
        'I can only look up flights that have already operated or are in the air today, not future departures. ' +
        'Please send today’s date or a recent one, or check the airline directly for future schedules.',
    };
  }
  const oldest = new Date(`${today}T00:00:00.000Z`);
  oldest.setUTCDate(oldest.getUTCDate() - 14);
  if (new Date(`${date}T00:00:00.000Z`) < oldest) {
    return {
      kind: 'clarification',
      response: 'I can only look back 14 days. Please send a more recent date.',
    };
  }

  return flightNumber
    ? { kind: 'ready', query: { kind: 'flight', flightNumber, date } }
    : { kind: 'ready', query: { kind: 'route', origin: pair.origin!, destination: pair.destination!, date } };
}

// A Lagos calendar day (UTC+1, no DST) expressed as a UTC range for the API.
function dayRangeUtc(date: string): { from: string; to: string } {
  const start = new Date(`${date}T00:00:00.000Z`);
  start.setUTCHours(start.getUTCHours() - 1);
  const end = new Date(start.getTime() + 24 * 3600 * 1000 - 1000);
  const fmt = (d: Date): string => `${d.toISOString().slice(0, 19)}Z`; // YYYY-MM-DDTHH:MM:SSZ
  return { from: fmt(start), to: fmt(end) };
}

type Fr24Flight = Record<string, unknown>;

// The light summary only returns ICAO airport codes; show the IATA codes users know.
const ICAO_TO_IATA: Record<string, string> = {
  DNAA: 'ABV', DNMM: 'LOS', DNPO: 'PHC', DNEN: 'ENU', DNAK: 'AKR', DNKN: 'KAN',
  DNIM: 'QOW', DNBE: 'BNI', DNIL: 'ILR', DNSO: 'SKO', DNIB: 'IBA', DNMA: 'MIU',
  DNKA: 'KAD', DNCA: 'CBQ',
};
const airportCode = (icao: string | undefined): string => (icao ? ICAO_TO_IATA[icao] ?? icao : '?');

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function lagosTime(value: unknown): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  const date = new Date(raw.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

function formatFlight(item: Fr24Flight): string {
  const name = str(item.flight) ?? str(item.callsign) ?? 'Flight';
  const origin = airportCode(str(item.orig_icao));
  const destination = airportCode(str(item.dest_icao_actual) ?? str(item.dest_icao));
  const airline = str(item.operating_as) ?? str(item.painted_as);
  const takeoff = lagosTime(item.datetime_takeoff);
  const landed = lagosTime(item.datetime_landed);
  const ended = item.flight_ended === true;

  const status = landed ? `landed ${landed}`
    : takeoff && !ended ? `in the air, departed ${takeoff}`
      : takeoff ? `departed ${takeoff}`
        : 'no departure recorded yet';
  return `${name}${airline ? ` (${airline})` : ''}: ${origin} → ${destination} — ${status} (Lagos time)`;
}

export async function lookupFlightStatus(query: FlightStatusQuery): Promise<FlightStatusResults> {
  if (!config.fr24ApiToken) throw new FlightStatusError('FR24_API_TOKEN is not configured.');

  const { from, to } = dayRangeUtc(query.date);
  const params = new URLSearchParams({
    flight_datetime_from: from,
    flight_datetime_to: to,
    limit: '30',
    sort: 'desc',
  });
  if (query.kind === 'flight') params.set('flights', query.flightNumber);
  else params.set('routes', `${query.origin}-${query.destination}`);

  const response = await fetch(`${FR24_BASE_URL}/flight-summary/light?${params}`, {
    headers: {
      Accept: 'application/json',
      'Accept-Version': 'v1',
      Authorization: `Bearer ${config.fr24ApiToken}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw new FlightStatusError(`Flightradar24 returned HTTP ${response.status}: ${body}`, response.status);
  }

  const payload = await response.json().catch(() => null) as { data?: unknown } | null;
  if (!payload || !Array.isArray(payload.data)) {
    throw new FlightStatusError('Flightradar24 returned an unexpected response.');
  }

  const data = payload.data as Fr24Flight[];
  return {
    query,
    checkedAt: new Date().toISOString(),
    flights: data.slice(0, MAX_FLIGHTS_REPORTED).map(formatFlight),
    total: data.length,
  };
}

export function formatFlightStatusResults(results: FlightStatusResults): string {
  const q = results.query;
  const subject = q.kind === 'flight' ? `flight ${q.flightNumber}` : `${q.origin} to ${q.destination}`;
  if (results.flights.length === 0) {
    return [
      `No tracked flights were found for ${subject} on ${q.date}.`,
      'This may mean the flight did not operate, has not departed yet, or is not tracked. It is not confirmation that the flight is cancelled.',
      `Checked at: ${results.checkedAt}`,
    ].join('\n');
  }
  return [
    `Flight tracking data for ${subject} on ${q.date}, checked at ${results.checkedAt}${results.total > results.flights.length ? ` (showing ${results.flights.length} of ${results.total})` : ''}.`,
    ...results.flights.map((flight, index) => `${index + 1}. ${flight}`),
    'This data covers flights that have departed or are in the air. It has no fares, bookings, gates or scheduled times, and does not list flights that have not yet departed.',
  ].join('\n');
}
