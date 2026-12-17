# Flight Picture API

Read-only endpoints for the "Flight picture" dashboard screen: arrivals and departures at **Lagos (LOS), Abuja (ABV) and Owerri (QOW)**, from the Flightradar24 API.

- **Base path:** `/flights` (e.g. `https://api-faan.kickoff.africa/flights/feed`)
- **Auth:** none. No API key, bearer token or login; do not send an `Authorization` header. CORS is open.
- **Method:** `GET` only, JSON responses.
- **Time zone:** days are `Africa/Lagos`. All timestamps are ISO-8601 UTC; format them in Lagos time on screen.
- **Server setting:** needs `FR24_API_TOKEN`. Without it the data endpoints return `503` and `/status` reports `connected: false`.
- **Freshness:** results are cached for 5 minutes server-side, so the "Last updated" refresh button won't return newer data inside that window.

## Common query parameters

| Param | Values | Default | Notes |
|---|---|---|---|
| `range` | `today`, `yesterday`, `7d`, `30d` | `7d` | `7d` = today and the 6 days before |
| `from`, `to` | `YYYY-MM-DD` | – | Inclusive Lagos days; override `range`. Max span **30 days** |
| `airport` | `all`, `LOS`, `ABV`, `QOW` | `all` | |
| `passenger_only` | `true`, `false` | `true` | `false` also returns private jets, cargo and other non-airline traffic |

**Errors:** `{ "error": "..." }` with `400` (bad filter), `502` (Flightradar24 error), `503` (`{ "error": "Flight feed not connected", "connected": false }`), `500`.

**Flight `status` values:** `not_departed`, `airborne`, `landed`. **`direction`** is relative to the flight's `airport`: `arrival` or `departure`. A flight between two covered airports (e.g. LOS to ABV) appears twice: as a departure at LOS and an arrival at ABV. Counts therefore add up per airport, and `totals` counts such a flight once for each airport.

---

## `GET /flights/status`

Drives the "Flight feed not connected" state. No filters.

```json
{
  "connected": true,
  "source": "Flightradar24",
  "airports": [
    { "code": "LOS", "name": "Murtala Muhammed International Airport", "city": "Lagos" },
    { "code": "ABV", "name": "Nnamdi Azikiwe International Airport", "city": "Abuja" },
    { "code": "QOW", "name": "Sam Mbakwe International Airport", "city": "Owerri" }
  ]
}
```

## `GET /flights/airports`

The same `airports` array on its own.

## `GET /flights/summary`

Counts for the selected range. Takes the common filters.

```json
{
  "range": { "from": "2026-12-11", "to": "2026-12-17", "days": 7, "timezone": "Africa/Lagos" },
  "generated_at": "2026-12-17T15:37:36.915Z",
  "truncated": false,
  "totals": { "flights": 8, "arrivals": 4, "departures": 4, "not_departed": 2, "airborne": 2, "landed": 4 },
  "by_airport": [
    { "code": "ABV", "city": "Abuja", "name": "Nnamdi Azikiwe International Airport",
      "flights": 3, "arrivals": 1, "departures": 2, "not_departed": 1, "airborne": 1, "landed": 1 }
  ],
  "by_day": [
    { "date": "2026-12-11", "arrivals": 0, "departures": 0 },
    { "date": "2026-12-17", "arrivals": 12, "departures": 11 }
  ]
}
```

`by_day` is zero-filled and counted by the day the flight was first tracked. `truncated: true` means the provider's per-request cap was reached, so counts may be too low for a busy airport over a long range.

## `GET /flights/feed`

The flight list, newest first. Takes the common filters, plus:

| Param | Values | Default |
|---|---|---|
| `direction` | `all`, `arrivals`, `departures` | `all` |
| `status` | `all`, `not_departed`, `airborne`, `landed` | `all` |
| `search` | matches flight number, airline name, city or registration | – |
| `page` | integer ≥ 1 | `1` |
| `limit` | 1–100 | `25` |

```json
{
  "range": { "from": "2026-12-11", "to": "2026-12-17", "days": 7, "timezone": "Africa/Lagos" },
  "generated_at": "2026-12-17T15:37:36.915Z",
  "truncated": false,
  "data": [
    {
      "id": "391fdd79:LOS",
      "airport": "LOS",
      "direction": "arrival",
      "flight_number": "P4 7126",
      "airline": "Air Peace",
      "origin": { "code": "ABV", "city": "Abuja" },
      "destination": { "code": "LOS", "city": "Lagos" },
      "status": "not_departed",
      "takeoff_at": null,
      "landed_at": null,
      "first_seen_at": "2026-12-17T14:37:36.000Z",
      "aircraft_type": "B738",
      "registration": "5N-ABC"
    }
  ],
  "page": 1,
  "page_size": 25,
  "total": 1
}
```

`airline` is the airline's name when known, otherwise its code. `origin.code` / `destination.code` are IATA codes for the three covered airports and may be ICAO codes for others. Any field except `id`, `airport` and `direction` can be `null`.

## `GET /flights/dashboard`

Everything for the screen in one call. Takes the same parameters as `/summary` and `/feed`.

```json
{ "status": { }, "summary": { }, "feed": { } }
```

Each value has the same shape as its endpoint above.

---

## TypeScript types

```ts
type AirportCode = 'LOS' | 'ABV' | 'QOW';
type FlightStatus = 'not_departed' | 'airborne' | 'landed';

interface Airport { code: AirportCode; name: string; city: string }
interface FlightsStatus { connected: boolean; source: 'Flightradar24'; airports: Airport[] }

interface Counts {
  flights: number; arrivals: number; departures: number;
  not_departed: number; airborne: number; landed: number;
}
interface Range { from: string; to: string; days: number; timezone: 'Africa/Lagos' }

interface FlightsSummary {
  range: Range; generated_at: string; truncated: boolean;
  totals: Counts;
  by_airport: (Airport & Counts)[];
  by_day: { date: string; arrivals: number; departures: number }[];
}

interface Place { code: string | null; city: string }
interface Flight {
  id: string; airport: AirportCode; direction: 'arrival' | 'departure';
  flight_number: string | null; airline: string | null;
  origin: Place; destination: Place; status: FlightStatus;
  takeoff_at: string | null; landed_at: string | null; first_seen_at: string | null;
  aircraft_type: string | null; registration: string | null;
}
interface FlightsFeed {
  range: Range; generated_at: string; truncated: boolean;
  data: Flight[]; page: number; page_size: number; total: number;
}
interface FlightsDashboard { status: FlightsStatus; summary: FlightsSummary; feed: FlightsFeed }
```

## Example

```bash
curl "https://api-faan.kickoff.africa/flights/feed?airport=LOS&direction=arrivals&status=airborne"
```
