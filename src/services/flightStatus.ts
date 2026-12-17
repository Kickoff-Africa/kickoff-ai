import { config } from '../config/env';

export const FR24_BASE_URL = 'https://fr24api.flightradar24.com/api';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_FLIGHTS_REPORTED = 8;

type ConversationMessage = { role: 'user' | 'assistant'; content: string };

export type FlightStatusQuery =
  | { kind: 'flight'; flightNumber: string; date: string }
  | { kind: 'route'; origin: string; destination: string; date: string }
  | { kind: 'airport'; airport: string; direction: 'departures' | 'arrivals'; date: string };

export type FlightStatusResults = {
  query: FlightStatusQuery;
  checkedAt: string;
  upcoming: string[];
  airborne: string[];
  landed: string[];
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

export function addDaysToDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function localDate(value: Date): string {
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

const CITY_CODES: Record<string, string> = {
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
  asaba: 'ABB',
  delta: 'ABB',
  warri: 'QRW',
  calabar: 'CBQ',
  'cross river': 'CBQ',
  uyo: 'QUO',
  'akwa ibom': 'QUO',
  yola: 'YOL',
  jos: 'JOS',
  minna: 'MXJ',
  gombe: 'GMO',
  bauchi: 'BCU',
  katsina: 'DKA',
  makurdi: 'MDI',
  yenagoa: 'BYO',
  bayelsa: 'BYO',
};

const CITY_PATTERN = Object.keys(CITY_CODES).sort((x, y) => y.length - x.length).join('|');

function extractAirportPair(text: string): { origin?: string; destination?: string } {
  const explicitPair = text.match(/\b([A-Z]{3})\s*(?:to|→|[-–])\s*([A-Z]{3})\b/i);
  if (explicitPair && !(explicitPair[1].toLowerCase() === 'one' && explicitPair[2].toLowerCase() === 'way')) {
    return { origin: explicitPair[1].toUpperCase(), destination: explicitPair[2].toUpperCase() };
  }

  const namedPair = text.match(
    new RegExp(`\\b(?:from\\s+)?(${CITY_PATTERN})(?:\\s+state)?\\s+(?:to|→|[-–])\\s*(${CITY_PATTERN})(?:\\s+state)?\\b`, 'i'),
  );
  if (namedPair) {
    return {
      origin: CITY_CODES[namedPair[1].toLowerCase()],
      destination: CITY_CODES[namedPair[2].toLowerCase()],
    };
  }

  // "from Lagos, going to Abuja" / "leaving Lagos for Abuja"
  const fromCity = text.match(new RegExp(`\\b(?:from|leaving|departing|out of)\\s+(${CITY_PATTERN})\\b`, 'i'))?.[1];
  const toCity = text.match(new RegExp(`\\b(?:to|into|for|arriving (?:in|at))\\s+(${CITY_PATTERN})\\b`, 'i'))?.[1];
  if (fromCity && toCity && CITY_CODES[fromCity.toLowerCase()] !== CITY_CODES[toCity.toLowerCase()]) {
    return { origin: CITY_CODES[fromCity.toLowerCase()], destination: CITY_CODES[toCity.toLowerCase()] };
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


// "which flights are leaving Lagos today", "flights arriving in Abuja": one airport, no second city.
function extractAirportRequest(text: string): { airport: string; direction: 'departures' | 'arrivals' } | undefined {
  const city = (re: string): string | undefined =>
    text.match(new RegExp(`\\b(?:${re})\\s+(?:the\\s+)?(${CITY_PATTERN})\\b(?:\\s+(?:airport|state))?`, 'i'))?.[1];
  const out = city('leaving|leave|leaves|departing|departs?|taking off from|flying out of|out of|from');
  if (out) return { airport: CITY_CODES[out.toLowerCase()], direction: 'departures' };
  const into = city('arriving (?:in|at|into)|arrives? (?:in|at)|landing (?:in|at)|coming (?:in|into) (?:to )?|incoming (?:to|into)|into|to|at');
  if (into) return { airport: CITY_CODES[into.toLowerCase()], direction: 'arrivals' };
  return undefined;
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
    .some((message) => message.content.includes('Which flight or route should I check?'));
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
  const airportRequest = !hasRoute && !latestFlightNumber && !groundTransport &&
    isFlightTopic(latestUser.content)
    ? extractAirportRequest(latestUser.content)
    : undefined;
  const explicit = Boolean(airportRequest) || (hasRoute && !groundTransport && (travelIntent || isFlightTopic(latestUser.content))) ||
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

  const airportQuery = !flightNumber && !(pair.origin && pair.destination) ? airportRequest : undefined;
  if (!flightNumber && !(pair.origin && pair.destination) && !airportQuery) {
    return {
      kind: 'clarification',
      response:
        'Which flight or route should I check? Tell me where it is going from and to ' +
        '(for example, Lagos to Abuja), or send the flight number if you have it.',
    };
  }
  // Live tracking only knows flights that have happened or are happening now. For future days
  // (or dates too far back) hand the question to the knowledge base, which holds route schedules.
  const oldest = new Date(`${today}T00:00:00.000Z`);
  oldest.setUTCDate(oldest.getUTCDate() - 14);
  if (date > today || new Date(`${date}T00:00:00.000Z`) < oldest) return { kind: 'not-flight' };

  if (airportQuery) return { kind: 'ready', query: { kind: 'airport', ...airportQuery, date } };
  return flightNumber
    ? { kind: 'ready', query: { kind: 'flight', flightNumber, date } }
    : { kind: 'ready', query: { kind: 'route', origin: pair.origin!, destination: pair.destination!, date } };
}

// A Lagos calendar day (UTC+1, no DST) expressed as a UTC range for the API.
export function dayRangeUtc(date: string): { from: string; to: string } {
  const start = new Date(`${date}T00:00:00.000Z`);
  start.setUTCHours(start.getUTCHours() - 1);
  const end = new Date(start.getTime() + 24 * 3600 * 1000 - 1000);
  const fmt = (d: Date): string => `${d.toISOString().slice(0, 19)}Z`; // YYYY-MM-DDTHH:MM:SSZ
  return { from: fmt(start), to: fmt(end) };
}

export type Fr24Flight = Record<string, unknown>;

// The light summary only returns ICAO airport codes; show city names people recognise.
const ICAO_TO_CITY: Record<string, string> = {
  DNAA: 'Abuja', DNMM: 'Lagos', DNPO: 'Port Harcourt', DNEN: 'Enugu', DNAK: 'Akure', DNKN: 'Kano',
  DNIM: 'Owerri', DNBE: 'Benin', DNIL: 'Ilorin', DNSO: 'Sokoto', DNIB: 'Ibadan', DNMA: 'Maiduguri',
  DNKA: 'Kaduna', DNCA: 'Calabar', DNYO: 'Yola', DNJO: 'Jos', DNMN: 'Minna', DNAI: 'Uyo',
  DNAS: 'Asaba', DNSU: 'Warri', DNGO: 'Gombe', DNBC: 'Bauchi', DNKT: 'Katsina', DNMK: 'Makurdi', DNBY: 'Yenagoa',
};
const IATA_TO_CITY: Record<string, string> = {
  ABV: 'Abuja', LOS: 'Lagos', PHC: 'Port Harcourt', ENU: 'Enugu', AKR: 'Akure', KAN: 'Kano',
  QOW: 'Owerri', BNI: 'Benin', ILR: 'Ilorin', SKO: 'Sokoto', IBA: 'Ibadan', MIU: 'Maiduguri',
  KAD: 'Kaduna', CBQ: 'Calabar', ANA: 'Anambra',
  ABB: 'Asaba', QRW: 'Warri', QUO: 'Uyo', YOL: 'Yola', JOS: 'Jos', MXJ: 'Minna', GMO: 'Gombe',
  BCU: 'Bauchi', DKA: 'Katsina', MDI: 'Makurdi', BYO: 'Yenagoa',
};
export const cityName = (icao: string | undefined): string => (icao ? ICAO_TO_CITY[icao] ?? icao : 'unknown');
const IATA_TO_ICAO: Record<string, string> = {
  ABV: 'DNAA', LOS: 'DNMM', PHC: 'DNPO', ENU: 'DNEN', AKR: 'DNAK', KAN: 'DNKN', QOW: 'DNIM', BNI: 'DNBE',
  ILR: 'DNIL', SKO: 'DNSO', IBA: 'DNIB', MIU: 'DNMA', KAD: 'DNKA', CBQ: 'DNCA',
};
const iataCity = (code: string): string => IATA_TO_CITY[code] ?? code;

export const str = (value: unknown): string | undefined =>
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

// Fallback only: names normally come from the Flightradar24 airlines endpoint.
export const AIRLINES: Record<string, string> = {
  P4: 'Air Peace', '4U': 'XEJet', UN: 'United Nigeria', QI: 'Ibom Air', W3: 'Arik Air',
  N2: 'Aero Contractors', EE: 'Enugu Air', '9J': 'Dana Air', VM: 'Max Air', OJ: 'Overland Airways',
};

type FlightState = 'upcoming' | 'airborne' | 'landed';
type ParsedFlight = { line: string; state: FlightState; sortKey: string };

// Returns undefined for non-passenger traffic (private jets, cargo, registrations as flight IDs).
function parseFlight(item: Fr24Flight, names: Map<string, string>): ParsedFlight | undefined {
  const number = str(item.flight);
  const match = number?.match(/^([A-Z0-9]{2})(\d{1,4})$/);
  if (!match || /^N\d/.test(match[1] + match[2])) return undefined;

  const operator = str(item.operating_as);
  const airline = (operator && names.get(operator)) || AIRLINES[match[1]];
  const name = airline ? `${airline} flight` : 'A flight';
  const origin = cityName(str(item.orig_icao));
  const destination = cityName(str(item.dest_icao_actual) ?? str(item.dest_icao));
  const takeoff = lagosTime(item.datetime_takeoff);
  const landed = lagosTime(item.datetime_landed);

  const state: FlightState = landed ? 'landed' : takeoff && item.flight_ended !== true ? 'airborne' : takeoff ? 'landed' : 'upcoming';
  const detail = state === 'landed'
    ? `${takeoff ? `left ${takeoff}, ` : ''}landed ${landed ?? 'recently'}`
    : state === 'airborne'
      ? `left ${takeoff}, now in the air`
      : 'not departed yet';
  return {
    line: `${name}, ${origin} to ${destination}: ${detail}`,
    state,
    sortKey: str(item.first_seen) ?? str(item.datetime_takeoff) ?? '',
  };
}

const AIRLINE_CACHE_MS = 7 * 24 * 3600 * 1000; // airline names rarely change; well under FR24's 30-day storage limit
const airlineNameCache = new Map<string, { name: string | null; at: number }>();

async function fetchAirlineName(icao: string): Promise<string | null> {
  const cached = airlineNameCache.get(icao);
  if (cached && Date.now() - cached.at < AIRLINE_CACHE_MS) return cached.name;
  try {
    const response = await fetch(`${FR24_BASE_URL}/static/airlines/${encodeURIComponent(icao)}/light`, {
      headers: {
        Accept: 'application/json',
        'Accept-Version': 'v1',
        Authorization: `Bearer ${config.fr24ApiToken}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null; // not cached, so a later request retries
    const body = await response.json() as { name?: unknown };
    const name = str(body.name) ?? null;
    airlineNameCache.set(icao, { name, at: Date.now() });
    return name;
  } catch {
    return null;
  }
}

// Looks up each operating airline's name once; failures just fall back to the built-in names.
export async function getAirlineNames(data: Fr24Flight[]): Promise<Map<string, string>> {
  const codes = [...new Set(data.map((item) => str(item.operating_as)).filter((c): c is string => Boolean(c)))].slice(0, 15);
  const names = new Map<string, string>();
  await Promise.all(codes.map(async (code) => {
    const name = await fetchAirlineName(code);
    if (name) names.set(code, name);
  }));
  return names;
}

function groupFlights(data: Fr24Flight[], names: Map<string, string>): Pick<FlightStatusResults, 'upcoming' | 'airborne' | 'landed'> {
  const parsed = data
    .map((item) => parseFlight(item, names))
    .filter((flight): flight is ParsedFlight => Boolean(flight))
    .sort((x, y) => x.sortKey.localeCompare(y.sortKey));
  const pick = (state: FlightState): string[] =>
    parsed.filter((flight) => flight.state === state).map((flight) => flight.line);
  return {
    upcoming: pick('upcoming').slice(0, MAX_FLIGHTS_REPORTED),
    airborne: pick('airborne').slice(0, MAX_FLIGHTS_REPORTED),
    landed: pick('landed').slice(-MAX_FLIGHTS_REPORTED),
  };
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
  else if (query.kind === 'airport') {
    params.set('airports', `${query.direction === 'departures' ? 'outbound' : 'inbound'}:${IATA_TO_ICAO[query.airport] ?? query.airport}`);
    params.set('limit', '100');
  } else params.set('routes', `${query.origin}-${query.destination}`);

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
    ...groupFlights(data, await getAirlineNames(data)),
  };
}

export function formatFlightStatusResults(results: FlightStatusResults): string {
  const q = results.query;
  const subject = q.kind === 'flight'
    ? 'the flight you asked about'
    : q.kind === 'airport'
      ? `flights ${q.direction === 'departures' ? 'leaving' : 'arriving at'} ${iataCity(q.airport)}`
      : `${iataCity(q.origin)} to ${iataCity(q.destination)}`;
  const sections: string[] = [];
  const add = (title: string, lines: string[]): void => {
    if (lines.length > 0) sections.push(`${title}\n${lines.map((line) => `- ${line}`).join('\n')}`);
  };
  add('Not departed yet (next ones out, earliest first):', results.upcoming);
  add('In the air now:', results.airborne);
  add('Already landed today:', results.landed);

  if (sections.length === 0) {
    return `I can't see any flights for ${subject} on ${q.date} right now. Checked at ${lagosTime(results.checkedAt) ?? 'just now'} (Lagos time).`;
  }
  return `Results for ${subject} on ${q.date} (Lagos time), checked at ${lagosTime(results.checkedAt) ?? 'just now'}:\n\n${sections.join('\n\n')}`;
}
