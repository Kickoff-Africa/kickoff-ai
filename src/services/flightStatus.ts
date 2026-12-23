import { config } from '../config/env';

export const FR24_BASE_URL = 'https://fr24api.flightradar24.com/api';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_FLIGHTS_REPORTED = 8;
const LATEST_KNOWN_FLIGHTS = 5; // when the asked day has no schedule, only the most recent flights are shown
const MAX_AIRPORT_FLIGHTS_REPORTED = 30; // a whole airport has many more flights than one route

type ConversationMessage = { role: 'user' | 'assistant'; content: string };

// `asked` is set when the user asked about a day we have no data for (a future day): `date` is then the
// latest day we can show, used as a guide.
export type FlightStatusQuery = (
  | { kind: 'flight'; flightNumber: string; date: string }
  | { kind: 'route'; origin: string; destination: string; date: string; airline?: string }
  | { kind: 'airport'; airport: string; direction: 'departures' | 'arrivals'; date: string; airline?: string }
  | { kind: 'abroad'; city: string; direction: 'departures' | 'arrivals'; date: string; airline?: string }
) & {
  asked?: string;
  /** Several days of history, oldest first (the last one is `date`). */
  days?: string[];
  /** The user asked for more days than we look up. */
  historyCapped?: boolean;
};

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

  const relativeDate = text.match(/\b(today|tonight|tomorrow|yesterday)\b/i)?.[1]?.toLowerCase();
  if (relativeDate) {
    const date = new Date(`${localDate(now)}T00:00:00.000Z`);
    if (relativeDate === 'tomorrow') date.setUTCDate(date.getUTCDate() + 1);
    if (relativeDate === 'yesterday') date.setUTCDate(date.getUTCDate() - 1);
    addDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }

  return dates.sort();
}

export const MAX_HISTORY_DAYS = 7;

// "last week", "past 3 days", "flight history": a run of days ending today, oldest first.
function extractHistoryDays(text: string, now: Date): { days: string[]; capped: boolean } | undefined {
  const words: Record<string, number> = { couple: 2, few: 3, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
  let count: number | undefined;
  const numbered = text.match(/\b(?:last|past|previous)\s+(\d{1,2}|couple(?: of)?|few|two|three|four|five|six|seven)\s+days\b/i);
  if (numbered) count = Number(numbered[1]) || words[numbered[1].toLowerCase().split(' ')[0]];
  else if (/\b(?:last|past|previous)\s+(?:week|7\s+days)\b/i.test(text)) count = 7;
  else if (/\bthis\s+week\b/i.test(text)) {
    const day = new Date(`${localDate(now)}T00:00:00.000Z`).getUTCDay(); // 0 = Sunday
    count = day === 0 ? 7 : day;
  } else if (/\b(?:flight\s+)?history\b|\bhistorical\b|\brecent\s+(?:flights?|days)\b/i.test(text)) count = MAX_HISTORY_DAYS;
  if (!count || count < 2) return undefined;
  const capped = count > MAX_HISTORY_DAYS;
  const total = Math.min(count, MAX_HISTORY_DAYS);
  const today = localDate(now);
  return { days: Array.from({ length: total }, (_, i) => addDaysToDate(today, i - (total - 1))), capped };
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
  'delta state': 'ABB',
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
  london: 'LHR',
  heathrow: 'LHR',
  gatwick: 'LGW',
  dubai: 'DXB',
  doha: 'DOH',
  istanbul: 'IST',
  johannesburg: 'JNB',
  accra: 'ACC',
  atlanta: 'ATL',
  'new york': 'JFK',
  frankfurt: 'FRA',
  amsterdam: 'AMS',
  nairobi: 'NBO',
  kigali: 'KGL',
  cairo: 'CAI',
  casablanca: 'CMN',
  'addis ababa': 'ADD',
  paris: 'CDG',
  washington: 'IAD',
  lome: 'LFW',
  entebbe: 'EBB',
  luanda: 'LAD',
  freetown: 'FNA',
  dakar: 'DSS',
  cotonou: 'COO',
  douala: 'DLA',
  libreville: 'LBV',
  conakry: 'CKY',
  abidjan: 'ABJ',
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
  const toCity = text.match(new RegExp(`\\b(?:to|into|for|arriving (?:in|at)|arrives? (?:in|at)?|lands? (?:in|at)?|landing (?:in|at)?)\\s*(${CITY_PATTERN})\\b`, 'i'))?.[1];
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


// An airline named in the question narrows the answer to that airline.
const AIRLINE_ALIASES = [
  'virgin atlantic', 'british airways', 'emirates', 'qatar airways', 'turkish airlines', 'air peace', 'arik',
  'overland', 'green africa', 'rano', 'max air', 'umza', 'aero contractors', 'ibom air', 'enugu air', 'valuejet',
  'value jet', 'united nigeria', 'delta', 'lufthansa', 'klm', 'air france', 'ethiopian', 'egyptair', 'rwandair',
  'kenya airways', 'south african', 'asky', 'uganda airlines', 'avion express', 'flyyo',
];
function extractAirline(text: string): string | undefined {
  const lower = text.toLowerCase();
  const alias = AIRLINE_ALIASES.find((name) => new RegExp(`(?<![a-z])${name.replace(/\s+/g, '\\s*')}(?![a-z])`).test(lower));
  return alias?.replace('value jet', 'valuejet');
}

// "which flights are leaving Lagos today", "flights arriving in Abuja": one airport, no second city.
// A foreign city on its own ("flights to Dubai") is looked up against Nigeria's international airports.
const NIGERIAN_INTERNATIONAL_HUBS = ['LOS', 'ABV', 'PHC'];
const FOREIGN_CODES = new Set(['LHR', 'LGW', 'DXB', 'DOH', 'IST', 'JNB', 'ACC', 'ATL', 'JFK', 'FRA', 'AMS', 'NBO', 'KGL',
  'CAI', 'CMN', 'ADD', 'CDG', 'IAD', 'LFW', 'EBB', 'LAD', 'FNA', 'DSS', 'COO', 'DLA', 'LBV', 'CKY', 'ABJ']);

function extractAirportRequest(text: string): { airport: string; direction: 'departures' | 'arrivals'; foreign: boolean } | undefined {
  const city = (re: string): string | undefined =>
    text.match(new RegExp(`\\b(?:${re})\\s+(?:the\\s+)?(${CITY_PATTERN})\\b(?:\\s+(?:airport|state))?`, 'i'))?.[1];
  const out = city('leaving|leave|leaves|departing|departs?|taking off from|flying out of|out of|from');
  if (out) return { airport: CITY_CODES[out.toLowerCase()], direction: 'departures', foreign: FOREIGN_CODES.has(CITY_CODES[out.toLowerCase()]) };
  const into = city('arriving (?:in|at|into)|arrives? (?:in|at)|land(?:s|ing)? (?:in|at)|coming (?:in|into) (?:to )?|incoming (?:to|into)|into|to|at');
  if (into) return { airport: CITY_CODES[into.toLowerCase()], direction: 'arrivals', foreign: FOREIGN_CODES.has(CITY_CODES[into.toLowerCase()]) };
  return undefined;
}

// IATA designator (2 chars, at least one letter) + 1-4 digit number, e.g. "P4 7120", "QI301".
function extractFlightNumber(text: string): string | undefined {
  // Everyday words ("on 20 December", "at 10") are not airline designators.
  const notDesignators = new Set(['ON', 'IN', 'AT', 'TO', 'BY', 'OF', 'IS', 'IT', 'AS', 'OR', 'AN', 'IF', 'NO', 'SO', 'UP', 'MY', 'ME', 'WE', 'DO', 'GO', 'BE', 'HE']);
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9]|[A-Z0-9][A-Z])\s?(\d{2,4})\b/gi)) {
    if (!notDesignators.has(match[1].toUpperCase())) return `${match[1]}${match[2]}`.toUpperCase();
  }
  return undefined;
}

function isFlightTopic(content: string): boolean {
  return /\b(flights?|fly(?:ing)?|flown|flew|landed|lands?|landing|arriv\w*|depart\w*|delay\w*|cancel\w*|boarding|airlines?|status|on time|late|what time)\b/i.test(content);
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
  // A short follow-up that only names a route ("What about Abuja to Lagos?") continues the flight
  // conversation when one of the user's recent messages was a flight question.
  const wordCount = latestUser.content.trim().split(/\s+/).length;
  const earlierUserMessages = messages.filter((message) => message.role === 'user').slice(-4, -1);
  const continuesFlightChat = wordCount <= 8 && (hasRoute || Boolean(latestFlightNumber)) && !groundTransport &&
    earlierUserMessages.some((message) => {
      const pair = extractAirportPair(message.content);
      const travel = /\b(travel\w*|trip|go(?:ing)?|fly(?:ing)?|ticket|book\w*|schedules?)\b/i.test(message.content);
      return (Boolean(pair.origin && pair.destination) && (travel || isFlightTopic(message.content))) ||
        (Boolean(extractFlightNumber(message.content)) && isFlightTopic(message.content));
    });
  // "What about KLM?" after a flight question: same trip, different airline.
  const airlineFollowUp = wordCount <= 8 && !hasRoute && !latestFlightNumber && !groundTransport &&
    Boolean(extractAirline(latestUser.content)) &&
    !/\b(terminals?|baggage|luggage|check[\s-]?in|counters?|offices?|contact|phone|numbers?|lounges?)\b/i.test(latestUser.content) &&
    earlierUserMessages.some((message) => {
      const pair = extractAirportPair(message.content);
      return Boolean(pair.origin && pair.destination);
    });
  // "What time are these flights leaving?" right after a flight answer: same airport or route, same day.
  const earlierFlightAsk = [...earlierUserMessages].reverse().find((message) => {
    const pair = extractAirportPair(message.content);
    return (Boolean(pair.origin && pair.destination) || Boolean(isFlightTopic(message.content) && extractAirportRequest(message.content))) &&
      !/\b(bus|buses|road|train|rail|drive|driving|taxi)\b/i.test(message.content);
  });
  const detailFollowUp = wordCount <= 10 && !hasRoute && !latestFlightNumber && !airportRequest && !groundTransport &&
    !airlineFollowUp && Boolean(earlierFlightAsk) &&
    /\b(flights?|these|those|them|they|leaves?|leaving|departing|landing|arriving)\b/i.test(latestUser.content) &&
    isFlightTopic(latestUser.content) &&
    !/\b(airport|terminals?|offices?|open|close|counters?|check[\s-]?in|baggage|luggage)\b/i.test(latestUser.content);
  const explicit = detailFollowUp || airlineFollowUp || continuesFlightChat || Boolean(airportRequest) || (hasRoute && !groundTransport && (travelIntent || isFlightTopic(latestUser.content) || Boolean(extractAirline(latestUser.content)) || wordCount <= 8)) ||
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

  // The newest message wins; older ones only fill in what it leaves out.
  // A new full route or airline question must not pick up an older flight number from the chat.
  const flightNumber = latestFlightNumber ?? (hasRoute || airlineFollowUp ? undefined : extractFlightNumber(userText));
  const pair = latestPair.origin && latestPair.destination ? latestPair : extractAirportPair(userText);
  const latestDates = extractDates(latestUser.content, now);
  const dates = latestDates.length > 0 ? latestDates : extractDates(userText, now);
  const today = localDate(now);
  const date = dates[0] ?? today;

  let airportQuery = !flightNumber && !(pair.origin && pair.destination) ? airportRequest : undefined;
  if (detailFollowUp && !(pair.origin && pair.destination) && !airportQuery && earlierFlightAsk) {
    airportQuery = extractAirportRequest(earlierFlightAsk.content);
  }
  if (airlineFollowUp && !airportQuery) {
    const earlier = extractAirportPair(userText);
    const nigerian = (code?: string): boolean => Boolean(code) && !FOREIGN_CODES.has(code!);
    if (nigerian(earlier.destination)) airportQuery = { airport: earlier.destination!, direction: 'arrivals', foreign: false };
    else if (nigerian(earlier.origin)) airportQuery = { airport: earlier.origin!, direction: 'departures', foreign: false };
  }
  if (!flightNumber && !(pair.origin && pair.destination) && !airportQuery) {
    return {
      kind: 'clarification',
      response:
        'Which flight or route should I check? Tell me where it is going from and to ' +
        '(for example, Lagos to Abuja), or send the flight number if you have it.',
    };
  }
  // Live tracking only knows flights that have happened or are happening now. Dates too far back go
  // to the knowledge base. For a future day, show the latest known flights (today's) as a guide.
  const oldest = new Date(`${today}T00:00:00.000Z`);
  oldest.setUTCDate(oldest.getUTCDate() - 14);
  if (new Date(`${date}T00:00:00.000Z`) < oldest) return { kind: 'not-flight' };
  const lookupDate = date > today ? today : date;
  const asked = date > today ? date : undefined;

  const airline = extractAirline(latestUser.content);
  const history = latestDates.length === 0 ? extractHistoryDays(latestUser.content, now) : undefined;
  const withHistory = <T extends { kind: 'ready'; query: FlightStatusQuery }>(result: T): T =>
    history
      ? { ...result, query: { ...result.query, days: history.days, date: history.days[history.days.length - 1], asked: undefined, historyCapped: history.capped } }
      : result;
  if (airportQuery) {
    const { foreign, airport, direction } = airportQuery;
    return withHistory(foreign
      ? { kind: 'ready', query: { kind: 'abroad', city: airport, direction, date: lookupDate, airline, asked } }
      : { kind: 'ready', query: { kind: 'airport', airport, direction, date: lookupDate, airline, asked } });
  }
  return withHistory(flightNumber
    ? { kind: 'ready', query: { kind: 'flight', flightNumber, date: lookupDate, asked } }
    : { kind: 'ready', query: { kind: 'route', origin: pair.origin!, destination: pair.destination!, date: lookupDate, airline, asked } });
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
  EGLL: 'London', EGKK: 'London', OMDB: 'Dubai', OTHH: 'Doha', LTFM: 'Istanbul', FAOR: 'Johannesburg',
  DGAA: 'Accra', KATL: 'Atlanta', KJFK: 'New York', KEWR: 'New York', EDDF: 'Frankfurt', EHAM: 'Amsterdam',
  HKJK: 'Nairobi', HRYR: 'Kigali', HECA: 'Cairo', GMMN: 'Casablanca', HAAB: 'Addis Ababa', LFPG: 'Paris',
  KIAD: 'Washington', DXXX: 'Lome', HUEN: 'Entebbe', FNLU: 'Luanda', GFLL: 'Freetown', GOBD: 'Dakar',
  GOOY: 'Dakar', DBBB: 'Cotonou', FKKD: 'Douala', FOOL: 'Libreville', GUCY: 'Conakry', DIAP: 'Abidjan',
  DNAS: 'Asaba', DNSU: 'Warri', DNGO: 'Gombe', DNBC: 'Bauchi', DNKT: 'Katsina', DNMK: 'Makurdi', DNBY: 'Yenagoa',
};
const IATA_TO_CITY: Record<string, string> = {
  ABV: 'Abuja', LOS: 'Lagos', PHC: 'Port Harcourt', ENU: 'Enugu', AKR: 'Akure', KAN: 'Kano',
  QOW: 'Owerri', BNI: 'Benin', ILR: 'Ilorin', SKO: 'Sokoto', IBA: 'Ibadan', MIU: 'Maiduguri',
  KAD: 'Kaduna', CBQ: 'Calabar', ANA: 'Anambra',
  LHR: 'London', LGW: 'London', DXB: 'Dubai', DOH: 'Doha', IST: 'Istanbul', JNB: 'Johannesburg', ACC: 'Accra',
  ATL: 'Atlanta', JFK: 'New York', FRA: 'Frankfurt', AMS: 'Amsterdam', NBO: 'Nairobi', KGL: 'Kigali', CAI: 'Cairo',
  CMN: 'Casablanca', ADD: 'Addis Ababa', CDG: 'Paris', IAD: 'Washington', LFW: 'Lome', EBB: 'Entebbe', LAD: 'Luanda',
  FNA: 'Freetown', DSS: 'Dakar', COO: 'Cotonou', DLA: 'Douala', LBV: 'Libreville', CKY: 'Conakry', ABJ: 'Abidjan',
  ABB: 'Asaba', QRW: 'Warri', QUO: 'Uyo', YOL: 'Yola', JOS: 'Jos', MXJ: 'Minna', GMO: 'Gombe',
  BCU: 'Bauchi', DKA: 'Katsina', MDI: 'Makurdi', BYO: 'Yenagoa',
};
export const cityName = (icao: string | undefined): string => (icao ? ICAO_TO_CITY[icao] ?? icao : 'unknown');
const IATA_TO_ICAO: Record<string, string> = {
  ABV: 'DNAA', LOS: 'DNMM', PHC: 'DNPO', ENU: 'DNEN', AKR: 'DNAK', KAN: 'DNKN', QOW: 'DNIM', BNI: 'DNBE',
  ILR: 'DNIL', SKO: 'DNSO', IBA: 'DNIB', MIU: 'DNMA', KAD: 'DNKA', CBQ: 'DNCA',
  LHR: 'EGLL', LGW: 'EGKK', DXB: 'OMDB', DOH: 'OTHH', JNB: 'FAOR', ACC: 'DGAA', ATL: 'KATL', JFK: 'KJFK',
  FRA: 'EDDF', AMS: 'EHAM', NBO: 'HKJK', KGL: 'HRYR', CAI: 'HECA', CMN: 'GMMN', ADD: 'HAAB', CDG: 'LFPG',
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
type ParsedFlight = { line: string; state: FlightState; sortKey: string; airline?: string };

// Returns undefined for non-passenger traffic (private jets, cargo, registrations as flight IDs).
function parseFlight(item: Fr24Flight, names: Map<string, string>): ParsedFlight | undefined {
  const number = str(item.flight);
  const match = number?.match(/^([A-Z0-9]{2})(\d{1,4})$/);
  if (!match || /^N\d/.test(match[1] + match[2])) return undefined;

  const operator = str(item.operating_as);
  const airline = (operator && names.get(operator)) || AIRLINES[match[1]];
  const name = airline ? `${airline} flight` : 'A flight';
  const chatCity = (icao: string | undefined): string => (icao && ICAO_TO_CITY[icao]) || 'another airport';
  const origin = chatCity(str(item.orig_icao));
  const destination = chatCity(str(item.dest_icao_actual) ?? str(item.dest_icao));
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
    airline,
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

// Keeps flights that matter for the asked day: landed that day, still in the air, or tracked that day.
// Long-haul flights are first tracked the day before they land, so the search window reaches back a day.
function relevantToDay(item: Fr24Flight, from: number, to: number): boolean {
  const at = (value: unknown): number | undefined => {
    const raw = str(value);
    if (!raw) return undefined;
    const t = new Date(raw.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`).getTime();
    return Number.isNaN(t) ? undefined : t;
  };
  const inDay = (t: number | undefined): boolean => t !== undefined && t >= from && t <= to;
  const landed = at(item.datetime_landed);
  const takeoff = at(item.datetime_takeoff);
  if (landed !== undefined) return inDay(landed);
  if (takeoff !== undefined) return item.flight_ended !== true || inDay(takeoff);
  return inDay(at(item.first_seen));
}

function groupFlights(
  data: Fr24Flight[],
  names: Map<string, string>,
  airline?: string,
  limit = MAX_FLIGHTS_REPORTED,
  latestOnly?: number,
): Pick<FlightStatusResults, 'upcoming' | 'airborne' | 'landed'> {
  let parsed = data
    .map((item) => parseFlight(item, names))
    .filter((flight): flight is ParsedFlight => Boolean(flight))
    .filter((flight) => !airline || flight.airline?.toLowerCase().includes(airline))
    .sort((x, y) => x.sortKey.localeCompare(y.sortKey));
  if (latestOnly) parsed = parsed.slice(-latestOnly);
  const pick = (state: FlightState): string[] =>
    parsed.filter((flight) => flight.state === state).map((flight) => flight.line);
  return {
    upcoming: pick('upcoming').slice(0, limit),
    airborne: pick('airborne').slice(0, limit),
    landed: pick('landed').slice(-limit),
  };
}

export async function lookupFlightStatus(query: FlightStatusQuery): Promise<FlightStatusResults> {
  if (!config.fr24ApiToken) throw new FlightStatusError('FR24_API_TOKEN is not configured.');

  const { from, to } = dayRangeUtc(query.date);
  const widen = query.kind !== 'flight';
  const searchFrom = widen ? `${new Date(new Date(from).getTime() - 24 * 3600 * 1000).toISOString().slice(0, 19)}Z` : from;
  const params = new URLSearchParams({
    flight_datetime_from: searchFrom,
    flight_datetime_to: to,
    limit: '30',
    sort: 'desc',
  });
  if (query.kind === 'flight') params.set('flights', query.flightNumber);
  else if (query.kind === 'airport') {
    params.set('airports', `${query.direction === 'departures' ? 'outbound' : 'inbound'}:${IATA_TO_ICAO[query.airport] ?? query.airport}`);
    params.set('limit', '100');
  } else if (query.kind === 'abroad') {
    params.set('routes', NIGERIAN_INTERNATIONAL_HUBS
      .map((hub) => (query.direction === 'arrivals' ? `${hub}-${query.city}` : `${query.city}-${hub}`))
      .join(','));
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

  const dayStart = new Date(from).getTime();
  const dayEnd = new Date(to).getTime();
  const data = (payload.data as Fr24Flight[]).filter((item) => !widen || relevantToDay(item, dayStart, dayEnd));
  return {
    query,
    checkedAt: new Date().toISOString(),
    ...groupFlights(data, await getAirlineNames(data), query.kind === 'flight' ? undefined : query.airline,
      query.kind === 'airport' || query.kind === 'abroad' ? MAX_AIRPORT_FLIGHTS_REPORTED : MAX_FLIGHTS_REPORTED,
      query.asked ? LATEST_KNOWN_FLIGHTS : undefined),
  };
}

export function formatFlightStatusResults(results: FlightStatusResults): string {
  const q = results.query;
  const subject = q.kind === 'flight'
    ? 'the flight you asked about'
    : q.kind === 'abroad'
      ? (q.direction === 'arrivals' ? `flights from Nigeria to ${iataCity(q.city)}` : `flights from ${iataCity(q.city)} to Nigeria`)
    : q.kind === 'airport'
      ? `flights ${q.direction === 'departures' ? 'leaving' : 'arriving at'} ${iataCity(q.airport)}`
      : `${iataCity(q.origin)} to ${iataCity(q.destination)}`;
  const airlineNote = q.kind !== 'flight' && q.airline ? ` (only ${q.airline} flights shown)` : '';
  const sections: string[] = [];
  const add = (title: string, lines: string[]): void => {
    if (lines.length > 0) sections.push(`${title}\n${lines.map((line) => `- ${line}`).join('\n')}`);
  };
  add('Not departed yet (next ones out, earliest first):', results.upcoming);
  add('In the air now:', results.airborne);
  add(q.date === localDate(new Date()) ? 'Already landed today:' : `Landed on ${q.date}:`, results.landed);

  if (sections.length === 0) {
    if (q.asked) return `NO SCHEDULE for ${q.asked}, and no flights tracked for ${subject} on ${q.date} either.`;
    return `I can't see any ${q.kind === 'airport' || q.kind === 'abroad' ? subject : `flights for ${subject}`} on ${q.date} right now. Checked at ${lagosTime(results.checkedAt) ?? 'just now'} (Lagos time).`;
  }
  if (q.asked) {
    return `NO SCHEDULE for ${q.asked}. Latest known flights for ${subject}${airlineNote}, from ${q.date} (Lagos time), checked at ${lagosTime(results.checkedAt) ?? 'just now'}, to use only as a guide:\n\n${sections.join('\n\n')}`;
  }
  return `Results for ${subject}${airlineNote} on ${q.date} (Lagos time), checked at ${lagosTime(results.checkedAt) ?? 'just now'}:\n\n${sections.join('\n\n')}`;
}
