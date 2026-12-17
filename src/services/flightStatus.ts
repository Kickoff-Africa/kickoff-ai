import type PQueue from 'p-queue';
import { dynamicImport } from '../utils/dynamicImport';

const WAKANOW_FLIGHTS_URL = 'https://www.wakanow.com/flights/';
const WAKANOW_RESULTS_HOST = 'flights.wakanow.com';
const SEARCH_TIMEOUT_MS = 45_000;
const MAX_SEARCH_ATTEMPTS = 2;
const MAX_FLIGHTS_REPORTED = 5;

export type FlightSearchRequest = {
  origin: string;
  destination: string;
  departureDate: string;
  tripType: 'one-way' | 'round-trip';
  returnDate?: string;
  adults: number;
  children: number;
  infants: number;
  cabin: 'Economy' | 'Premium Economy' | 'Business' | 'First Class';
};

export type WakanowFlightResults = {
  url: string;
  checkedAt: string;
  flights: string[];
  noFlights: boolean;
  totalFound?: string;
};

type ConversationMessage = { role: 'user' | 'assistant'; content: string };

class WakanowApiError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
  ) {
    super(message);
  }
}

export function isWakanowAccessDeniedError(error: unknown): boolean {
  return error instanceof WakanowApiError && error.statusCode === 403;
}

let queuePromise: Promise<PQueue> | null = null;

function isFlightSearchPrompt(content: string): boolean {
  return content.includes('To search live flight options') ||
    (/\b(fares?|flight options|fare search)\b/i.test(content) &&
      /\b(departure date|travel date|one-way|return|number of adults)\b/i.test(content) &&
      /\b(search|need|provide|share|tell me|give me|what date|to do that|if you'd like)\b/i.test(content));
}

async function getSearchQueue(): Promise<PQueue> {
  if (!queuePromise) {
    queuePromise = dynamicImport('p-queue').then(
      ({ default: PQueueCtor }) => new PQueueCtor({ concurrency: 1 }),
    );
  }
  return queuePromise;
}

function isPendingFlightConversation(messages: ConversationMessage[]): boolean {
  return messages
    .filter((message) => message.role === 'assistant')
    .slice(-3)
    .some((message) => isFlightSearchPrompt(message.content));
}

function isFlightStatusQuestion(content: string): boolean {
  return /\b(flight status|status of (?:my |the )?flight|check (?:my |the )?flight|delayed flight|flight delayed|has .* landed|has .* arrived|flight cancelled)\b/i.test(content);
}

export function isLiveFlightRequest(
  content: string,
  messages: ConversationMessage[],
): boolean {
  if (isFlightStatusQuestion(content)) {
    return false;
  }

  const explicitRequest =
    /\b(live|current|today|tomorrow|latest|available|availability|fare|fares|price|prices|book|booking|search|compare)\b.{0,40}\bflight(s)?\b/i.test(content) ||
    /\bflight(s)?\b.{0,40}\b(info|information|fare|fares|price|prices|availability|available)\b/i.test(content) ||
    /\b(find|need|want|show|get|looking for)\b.{0,30}\bflight(s)?\b/i.test(content) ||
    (() => {
      const pair = extractAirportPair(content);
      return Boolean(pair.origin && pair.destination);
    })();

  return explicitRequest || isPendingFlightConversation(messages);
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

export function getFlightRequestState(messages: ConversationMessage[], now = new Date()):
  | { kind: 'not-flight' }
  | { kind: 'status-request' }
  | { kind: 'clarification'; response: string }
  | { kind: 'ready'; request: FlightSearchRequest } {
  const latestUser = [...messages].reverse().find((message) => message.role === 'user');
  if (!latestUser) return { kind: 'not-flight' };

  if (isFlightStatusQuestion(latestUser.content)) {
    return { kind: 'status-request' };
  }

  if (!isLiveFlightRequest(latestUser.content, messages)) return { kind: 'not-flight' };

  const latestPromptIndex = messages.reduce(
    (found, message, index) =>
      message.role === 'assistant' && isFlightSearchPrompt(message.content)
        ? index
        : found,
    -1,
  );
  const latestRequestIndex = messages.reduce(
    (found, message, index) =>
      message.role === 'user' &&
      ((/\b(flight|airfare|ticket)\b/i.test(message.content) &&
        isLiveFlightRequest(message.content, [])) ||
        (() => {
          const pair = extractAirportPair(message.content);
          return Boolean(pair.origin && pair.destination);
        })() ||
        isFlightStatusQuestion(message.content))
        ? index
        : found,
    -1,
  );
  const start = latestPromptIndex >= 0
    ? Math.max(0, latestRequestIndex)
    : messages.length - 1;
  const userText = messages
    .slice(start)
    .filter((message) => message.role === 'user')
    .map((message) => message.content)
    .join('\n');

  const pair = extractAirportPair(userText);
  const dates = extractDates(userText, now);
  const roundTrip = /\b(round[\s-]?trip|return(?:ing)?)\b/i.test(userText);
  const oneWay = /\bone[\s-]?way\b/i.test(userText);
  const adultsMatch = userText.match(/\b(\d+)\s*adults?\b/i)
    ?? userText.match(/\badults?\s*[:=]?\s*(\d+)\b/i);
  const wordAdultsMatch = userText.match(/\b(one|two|three|four|five|six|seven|eight|nine)\s+adults?\b/i);
  const adultCountWords: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  };
  const soloTraveler = /\b(?:alone|by myself|myself|solo|just me|traveling\s+(?:a\s+)?lone|travelling\s+(?:a\s+)?lone|only one (?:person )?traveling|only one (?:person )?travelling)\b/i.test(userText);
  const adults = adultsMatch
    ? Number(adultsMatch[1])
    : wordAdultsMatch
      ? adultCountWords[wordAdultsMatch[1].toLowerCase()]
      : soloTraveler ? 1 : undefined;
  const childrenMatch = userText.match(/\b(\d+)\s*children?\b/i);
  const infantsMatch = userText.match(/\b(\d+)\s*infants?\b/i);
  const cabinMatch = userText.match(/\b(premium economy|business|first class|ecomony|economy)\b/i);
  const cabinValue = cabinMatch?.[1].toLowerCase();
  const cabin = cabinValue === 'premium economy' ? 'Premium Economy'
    : cabinValue === 'business' ? 'Business'
      : cabinValue === 'first class' ? 'First Class'
        : 'Economy';

  const missing: string[] = [];
  if (!pair.origin || !pair.destination) missing.push('departure and destination airport codes (for example, ABV to LOS)');
  if (dates.length === 0) missing.push('departure date (YYYY-MM-DD)');
  if (!roundTrip && !oneWay) missing.push('whether the trip is one-way or return');
  if (roundTrip && dates.length < 2) missing.push('return date (YYYY-MM-DD)');
  if (!adults) missing.push('number of adults');

  const today = localDate(now);
  if (dates.some((date) => date < today)) missing.push('future travel dates');

  if (missing.length > 0) {
    const optionalDefaults = [
      childrenMatch ? null : 'children: 0',
      infantsMatch ? null : 'infants: 0',
      cabinMatch ? null : 'cabin: economy',
    ].filter(Boolean).join(', ');
    return {
      kind: 'clarification',
      response:
        `To search live flight options, I need ${missing.join('; ')}. ` +
        `Please send the details together. I’ll use ${optionalDefaults} unless you specify otherwise.`,
    };
  }

  const request: FlightSearchRequest = {
    origin: pair.origin!,
    destination: pair.destination!,
    departureDate: dates[0],
    tripType: roundTrip ? 'round-trip' : 'one-way',
    ...(roundTrip ? { returnDate: dates[1] } : {}),
    adults: adults ?? 0,
    children: Number(childrenMatch?.[1] ?? 0),
    infants: Number(infantsMatch?.[1] ?? 0),
    cabin,
  };

  if (
    request.origin === request.destination ||
    request.adults < 1 ||
    request.adults > 9 ||
    request.children < 0 ||
    request.infants < 0 ||
    request.infants > request.adults ||
    request.adults + request.children + request.infants > 9
  ) {
    return {
      kind: 'clarification',
      response: 'Please check the airport codes and traveller counts. The origin and destination must differ, and the total party size must be between 1 and 9.',
    };
  }

  if (request.tripType === 'round-trip' && request.returnDate! <= request.departureDate) {
    return {
      kind: 'clarification',
      response: 'The return date must be after the departure date. Please send the corrected dates in YYYY-MM-DD format.',
    };
  }

  return { kind: 'ready', request };
}

function buildResultsPageUrl(searchId: string, request: FlightSearchRequest): string {
  const airportNames: Record<string, string> = {
    ABV: 'Nnamdi Azikwe International Airport',
    AKR: 'Akure Airport',
    ANA: 'Anambra',
    BNI: 'Benin Airport',
    ENU: 'Akanu Ibiam International Airport',
    IBA: 'Ibadan Airport',
    ILR: 'Ilorin Airport',
    KAD: 'Kaduna Airport',
    KAN: 'Mallam Aminu Kano International Airport',
    LOS: 'Murtala Muhammed International Airport',
    MIU: 'Maiduguri Airport',
    PHC: 'Port Harcourt International Airport',
    QOW: 'Sam Mbakwe Airport',
    SKO: 'Sultan Saddik Abubakar Airport',
  };
  const params = new URLSearchParams({
    origin: request.origin,
    originName: airportNames[request.origin] ?? request.origin,
    destination: request.destination,
    destinationName: airportNames[request.destination] ?? request.destination,
    tripType: request.tripType,
    cabin: request.cabin.toLowerCase().replace(/\s+/g, '-'),
    departureDate: request.departureDate,
    returnDate: request.tripType === 'round-trip' ? request.returnDate ?? '' : '',
    adults: String(request.adults),
    children: String(request.children),
    infants: String(request.infants),
  });
  return `https://www.wakanow.com/flights/results/${encodeURIComponent(searchId)}?${params}`;
}

async function selectAirport(page: any, fieldIndex: number, code: string): Promise<void> {
  const field = page.locator('.wk-location').nth(fieldIndex);
  await field.locator('.wk-location__input').fill(code);
  const matchingOption = field.locator('[role="option"]', {
    hasText: new RegExp(`^${code}`),
  });
  await matchingOption.waitFor({ state: 'visible', timeout: 15_000 });
  await matchingOption.click({ force: true });
  const airportSelected = (): Promise<unknown> => page.waitForFunction(
    ({ index, code: expected }: { index: number; code: string }) => {
      const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('.wk-location__input'));
      return inputs[index]?.value.toUpperCase().startsWith(`${expected} -`);
    },
    { index: fieldIndex, code },
    { timeout: 5_000 },
  );
  try {
    await airportSelected();
  } catch {
    // The click may not have registered; retry once with a synthetic click if the option is still there.
    if (await matchingOption.count()) await matchingOption.dispatchEvent('click', undefined, { timeout: 5_000 });
    await airportSelected();
  }
}

async function selectCalendarDate(page: any, label: 'Departure' | 'Return', value: string): Promise<void> {
  const date = new Date(`${value}T00:00:00.000Z`);
  const monthName = new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(date);
  const monthTitle = `${monthName} ${date.getUTCFullYear()}`;

  const dateField = page.locator('.wk-datepicker__field').filter({ hasText: label });
  await dateField.click({ force: true });
  const calendar = page.locator('.wk-datepicker__dropdown');
  if (!(await calendar.isVisible())) await dateField.dispatchEvent('click');
  await calendar.waitFor({ state: 'visible', timeout: 10_000 });
  const monthLabel = calendar.locator('.wk-datepicker__month-label');
  for (let attempt = 0; attempt < 24; attempt++) {
    const currentTitle = (await monthLabel.innerText()).trim();
    if (currentTitle === monthTitle) break;

    const currentMatch = currentTitle.match(/^([A-Za-z]+) (\d{4})$/);
    if (!currentMatch) throw new Error(`Unexpected Wakanow calendar month: ${currentTitle}`);
    const currentDate = new Date(`${currentMatch[1]} 1, ${currentMatch[2]}`);
    const currentMonth = currentDate.getUTCFullYear() * 12 + currentDate.getUTCMonth();
    const targetMonth = date.getUTCFullYear() * 12 + date.getUTCMonth();
    const direction = targetMonth < currentMonth ? 'Previous month' : 'Next month';
    const monthButton = page.getByRole('button', { name: direction });
    await monthButton.click({ force: true });
    if ((await monthLabel.innerText()).trim() === currentTitle) {
      await monthButton.dispatchEvent('click');
    }
    await page.waitForFunction(
      (previousTitle: string) =>
        document.querySelector('.wk-datepicker__month-label')?.textContent?.trim() !== previousTitle,
      currentTitle,
      { timeout: 5_000 },
    );
  }

  if ((await monthLabel.innerText()).trim() !== monthTitle) {
    throw new Error(`Wakanow calendar did not reach ${monthTitle}`);
  }

  const day = String(date.getUTCDate());
  const dayButton = calendar.locator('.wk-datepicker__day').filter({
    hasText: new RegExp(`^\\s*${day}\\s*$`),
  });
  await dayButton.waitFor({ state: 'visible', timeout: 10_000 });
  await dayButton.click({ force: true });
  const selectedDate = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
  const selectedDateText = dateField.getByText(selectedDate, { exact: true });
  if (!(await selectedDateText.isVisible())) await dayButton.dispatchEvent('click');
  await selectedDateText.waitFor({ state: 'visible', timeout: 10_000 });
}

async function setTravellerCount(page: any, label: 'adult' | 'child' | 'infant', count: number): Promise<void> {
  const buttonName = label === 'adult' ? 'Add adult' : label === 'child' ? 'Add child' : 'Add infant';
  for (let i = 0; i < count; i++) {
    await page.getByRole('button', { name: buttonName }).click({ force: true });
  }
}

async function runWakanowSearch(request: FlightSearchRequest): Promise<WakanowFlightResults> {
  const { chromium } = await dynamicImport('playwright');
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({
      locale: 'en-NG',
      timezoneId: 'Africa/Lagos',
      viewport: { width: 1440, height: 1100 },
    });
    const trace: string[] = [];
    const note = (entry: string): void => {
      if (trace.length < 20) trace.push(entry);
    };
    let rejectBlocked: (error: WakanowApiError) => void = () => {};
    const blocked = new Promise<never>((_, reject) => { rejectBlocked = reject; });
    blocked.catch(() => {}); // avoid unhandled rejection if nothing is racing it
    page.on('requestfailed', (req: any) => {
      if (!req.url().includes(WAKANOW_RESULTS_HOST)) return;
      const pathname = new URL(req.url()).pathname;
      const reason = req.failure()?.errorText ?? '';
      note(`FAILED ${req.method()} ${pathname} ${reason}`);
      if (req.method() === 'POST' && pathname === '/api/flights/Search') {
        // No HTTP response at all: the search request was refused at network level.
        // Waiting longer or retrying will not help, so fail immediately.
        rejectBlocked(new WakanowApiError(
          `Flight search request was refused at network level (${reason}).`,
          false,
          403,
        ));
      }
    });
    page.on('response', (res: any) => {
      if (res.url().includes(WAKANOW_RESULTS_HOST)) {
        note(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
      }
    });
    await page.goto(WAKANOW_FLIGHTS_URL, {
      waitUntil: 'networkidle',
      timeout: SEARCH_TIMEOUT_MS,
    });

    await page.getByRole('radio', {
      name: request.tripType === 'round-trip' ? 'Round trip' : 'One way',
    }).check({ force: true });
    await page.locator('select').first().selectOption({ label: request.cabin });
    await selectAirport(page, 0, request.origin);
    await selectAirport(page, 1, request.destination);
    await selectCalendarDate(page, 'Departure', request.departureDate);
    if (request.tripType === 'round-trip' && request.returnDate) {
      await selectCalendarDate(page, 'Return', request.returnDate);
    }

    await page.getByRole('button', { name: /Adult/ }).click({ force: true });
    await setTravellerCount(page, 'adult', request.adults - 1);
    await setTravellerCount(page, 'child', request.children);
    await setTravellerCount(page, 'infant', request.infants);
    await page.getByRole('button', { name: 'Done' }).click({ force: true });

    // Step 1: run the search in the browser and capture the search ID, either from
    // the page navigating to /flights/results/{id} or from the SearchV2 API call.
    const idFromUrl = page
      .waitForURL(/\/flights\/results\/[^/?]+/, { timeout: SEARCH_TIMEOUT_MS, waitUntil: 'commit' })
      .then(() => {
        const match = new URL(page.url()).pathname.match(/\/flights\/results\/([^/]+)/);
        if (!match) throw new WakanowApiError('Results page URL did not include a search ID.', false);
        return decodeURIComponent(match[1]);
      });
    const idFromApi = page
      .waitForResponse(
        (response: any) => {
          const url = new URL(response.url());
          if (url.hostname !== WAKANOW_RESULTS_HOST) return false;
          if (/^\/api\/flights\/SearchV2\/[^/]+\/NGN$/i.test(url.pathname)) return true;
          return url.pathname === '/api/flights/Search' &&
            response.request().method() === 'POST' &&
            !response.ok();
        },
        { timeout: SEARCH_TIMEOUT_MS },
      )
      .then(async (response: any) => {
        const pathname = new URL(response.url()).pathname;
        if (!response.ok()) {
          const status = response.status();
          const endpointType = pathname === '/api/flights/Search' ? 'Flight search' : 'Flight results';
          const body = await response.text().catch(() => '');
          throw new WakanowApiError(
            status === 403
              ? `${endpointType} endpoint denied the browser search (HTTP 403).`
              : `${endpointType} endpoint returned HTTP ${status}: ${body.replace(/\s+/g, ' ').slice(0, 500)}`,
            status === 429 || status >= 500,
            status,
          );
        }
        const match = pathname.match(/\/SearchV2\/([^/]+)\/NGN$/i);
        if (!match) throw new WakanowApiError('Flight results request did not include a search ID.', false);
        return decodeURIComponent(match[1]);
      });

    let searchId: string;
    try {
      [searchId] = await Promise.all([
        Promise.race([idFromUrl, idFromApi, blocked]),
        page.getByRole('button', { name: 'Search flights' }).click({ force: true }),
      ]);
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        const alerts = await page
          .locator('[role="alert"], .wk-error, .error')
          .allInnerTexts()
          .catch(() => [] as string[]);
        throw new WakanowApiError(
          `Timed out waiting for Wakanow search ID. page=${page.url()} ` +
          `alerts=${JSON.stringify(alerts.slice(0, 3))} traffic=${JSON.stringify(trace)}`,
          false,
        );
      }
      throw error;
    }

    // Step 2: open the generated results page and scrape it.
    const resultsUrl = buildResultsPageUrl(searchId, request);
    await page.goto(resultsUrl, { waitUntil: 'domcontentloaded', timeout: SEARCH_TIMEOUT_MS });
    try {
      await page.waitForFunction(
        () => Boolean(document.querySelector('.wk-flight-card')) ||
          /\bno (?:flights?|results?)\b/i.test(document.body.innerText),
        undefined,
        { timeout: SEARCH_TIMEOUT_MS },
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new WakanowApiError(
          `Timed out waiting for flight cards on the results page. page=${page.url()} traffic=${JSON.stringify(trace)}`,
          false,
        );
      }
      throw error;
    }

    const scraped = await page.evaluate(`(() => {
      const max = ${MAX_FLIGHTS_REPORTED};
      const text = (node) => ((node && node.textContent) || '').replace(/\\s+/g, ' ').trim();
      const cards = Array.from(document.querySelectorAll('.wk-flight-card')).slice(0, max);
      return {
        countText: text(document.querySelector('.wk-results__count')),
        cards: cards.map((card) => ({
          airline: text(card.querySelector('.wk-flight-card__airline-name')),
          price: text(card.querySelector('.wk-flight-card__pane-price')),
          legs: Array.from(card.querySelectorAll('.wk-flight-card__leg-col')).map((leg) =>
            leg.innerText.split('\\n').map((line) => line.trim()).filter(Boolean).join(' · ')),
          baggage: Array.from(card.querySelectorAll('.wk-flight-card__bag-item')).map(text),
          refund: text(card.querySelector('.wk-flight-card__refund-label')),
        })),
      };
    })()`) as {
      countText: string;
      cards: { airline: string; price: string; legs: string[]; baggage: string[]; refund: string }[];
    };

    const flights = scraped.cards
      .filter((card) => card.airline || card.legs.length > 0)
      .map((card) => {
        const itinerary = card.legs.join(' | ');
        const extras = card.refund;
        return `${[card.airline, itinerary].filter(Boolean).join(': ')}` +
          `${card.price ? ` — ${card.price}` : ''}${extras ? ` (${extras})` : ''}`;
      });
    if (scraped.cards.length > 0 && flights.length === 0) {
      throw new WakanowApiError('Flight results page had an unrecognized structure.', false);
    }

    return {
      url: resultsUrl,
      checkedAt: new Date().toISOString(),
      flights,
      noFlights: flights.length === 0,
      ...(scraped.countText ? { totalFound: scraped.countText } : {}),
    };
  } finally {
    await browser.close();
  }
}

export async function searchWakanowFlights(request: FlightSearchRequest): Promise<WakanowFlightResults> {
  const queue = await getSearchQueue();
  return queue.add(async () => {
    for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
      try {
        return await runWakanowSearch(request);
      } catch (error) {
        const retryable = error instanceof WakanowApiError
          ? error.retryable
          : error instanceof TypeError ||
            (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
        if (!retryable || attempt === MAX_SEARCH_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
    throw new Error('Flight search ended without a result.');
  }) as Promise<WakanowFlightResults>;
}

export function formatWakanowResults(results: WakanowFlightResults): string {
  if (results.noFlights) {
    return [
      'No flight results were returned for this search.',
      `View the search page: [flight results](${results.url})`,
      `Checked at: ${results.checkedAt}`,
    ].join('\n');
  }

  return [
    `Live flight options checked at ${results.checkedAt}${results.totalFound ? ` (${results.totalFound}; cheapest shown first)` : ''}.`,
    ...results.flights.map((flight, index) => `${index + 1}. ${flight}`),
    `To continue, open [these flight results](${results.url}), choose an itinerary, review the fare and passenger details, then follow the booking steps shown there.`,
    'These are booking results and fares, not confirmation of operational status, delays, or cancellations.',
  ].join('\n');
}
