# FAAN Assist Analytics API

Read-only endpoints that power the FAAN Assist management dashboard.

- **Base path:** `/analytics` (e.g. `https://api-faan.kickoff.africa/analytics/overview`)
- **Auth:** none. No API key, bearer token or login is needed, and no `Authorization` header should be sent. CORS is open to all origins.
- **Method:** `GET` only. All responses are JSON.
- **Time zone:** all days and hours are `Africa/Lagos`. Timestamps (`created_at`, `last_asked_at`, …) are ISO-8601 UTC.
- **Data source:** one row per AI reply, recorded by the web chat and WhatsApp bot. There is no history before the `010_ai_interactions` migration was deployed.

## Common query parameters

Accepted by every endpoint except `/status`.

| Param | Values | Default | Notes |
|---|---|---|---|
| `range` | `today`, `yesterday`, `7d`, `30d` | `7d` | `7d` = today and the 6 days before; `30d` likewise |
| `from`, `to` | `YYYY-MM-DD` | – | Inclusive Lagos days. Override `range`. `to` defaults to `from`. Max span 366 days |
| `category` | one of the categories below, or `all` | all | Not applied by `/categories` |

**Categories:** `Flight information`, `Lost & found`, `Baggage`, `Parking & transport`, `Facilities & cleanliness`, `Special assistance`, `Security screening`, `Staff conduct`, `Charges & refunds`, `Other`.

**Response statuses:** `successful`, `fallback` (the AI said it doesn't know or couldn't confirm), `cancelled` (the user stopped generation).

**Errors**

```json
{ "error": "range must be one of today, yesterday, 7d, 30d" }
```

`400` for an invalid filter, `500` `{ "error": "Internal server error" }` otherwise.

**Conventions:** a `null` number means "no data", so show "Unavailable". `percentage` is `0–100` with one decimal, and is `null` when there are no interactions. `change_pct` is `null` when the previous period was `0`.

---

## `GET /analytics/status`

Drives the "Connected / Not connected" badge. Takes no filters.

```json
{
  "connected": true,
  "total_interactions": 1284,
  "last_interaction_at": "2026-12-16T14:59:31.571Z"
}
```

`last_interaction_at` is `null` when nothing has been recorded. `connected` is `false` (still HTTP 200) if the database query fails.

## `GET /analytics/overview`

The "AI interaction overview" cards. Each metric includes the previous period of equal length.

```json
{
  "range": { "from": "2026-12-10", "to": "2026-12-16", "days": 7 },
  "previous_range": { "from": "2026-12-03", "to": "2026-12-09" },
  "category": null,
  "metrics": {
    "ai_interactions":      { "value": 50,   "previous": 70,   "change_pct": -28.6 },
    "unique_users":         { "value": 22,   "previous": 23,   "change_pct": -4.3 },
    "successful_responses": { "value": 38,   "previous": 52,   "change_pct": -26.9 },
    "fallback_responses":   { "value": 9,    "previous": 15,   "change_pct": -40 },
    "avg_response_time_ms": { "value": 2876, "previous": 2901, "change_pct": -0.9 }
  }
}
```

`avg_response_time_ms` excludes cancelled interactions and is `null` when there are none.

## `GET /analytics/trend`

The "Interaction trend" line chart, zero-filled.

```json
{
  "granularity": "day",
  "timezone": "Africa/Lagos",
  "points": [
    { "bucket": "2026-12-10", "interactions": 9, "unique_users": 9 },
    { "bucket": "2026-12-11", "interactions": 5, "unique_users": 5 }
  ]
}
```

`granularity` is `"hour"` (24 points) when the range is a single day, e.g. `today`. The `bucket` is then `"2026-12-16T09:00"` (Lagos local time).

## `GET /analytics/response-performance`

The "Response performance" chart: how interactions were answered.

```json
{
  "total": 50,
  "successful": { "count": 38, "percentage": 76 },
  "fallback":   { "count": 9,  "percentage": 18 },
  "cancelled":  { "count": 3,  "percentage": 6 }
}
```

When `total` is `0`, show the "0 interactions" empty state.

## `GET /analytics/faqs`

The "Frequently asked questions" list: most common questions, matched after lower-casing and stripping punctuation.

Extra param: `limit` (default `10`, max `50`).

```json
[
  {
    "question": "Where are the toilets?",
    "count": 7,
    "category": "Facilities & cleanliness",
    "last_asked_at": "2026-12-16T13:41:31.565Z"
  }
]
```

`question` is one representative original wording, PII-scrubbed (emails and phone numbers replaced with `[email]` / `[number]`) and truncated to 500 characters. An empty array means "No data to show".

## `GET /analytics/unanswered`

The "Unanswered questions" list: questions that got a fallback response. Same parameters and item shape as `/faqs`, ordered by `count` descending.

## `GET /analytics/engagement`

The "User engagement" tiles.

```json
{
  "unique_users": 22,
  "interactions_per_user": 2.27,
  "successful_responses": { "count": 38, "percentage": 76 },
  "avg_response_time_ms": 2876
}
```

`unique_users` counts distinct visitors. Anonymous web visitors are identified by a non-reversible hash of their IP, so people sharing a network count as one. `interactions_per_user` and `avg_response_time_ms` are `null` when there is no data.

## `GET /analytics/categories`

The "Common enquiry categories" chart, plus the options for the Enquiry category dropdown. This endpoint **ignores** the `category` filter.

```json
{
  "total": 50,
  "categories": [
    { "category": "Charges & refunds",  "count": 11, "percentage": 22 },
    { "category": "Flight information", "count": 10, "percentage": 20 },
    { "category": "Other",              "count": 0,  "percentage": 0 }
  ],
  "options": [
    "Flight information", "Lost & found", "Baggage", "Parking & transport",
    "Facilities & cleanliness", "Special assistance", "Security screening",
    "Staff conduct", "Charges & refunds", "Other"
  ]
}
```

`categories` always lists all 10, sorted by `count` descending. `percentage` is `null` when `total` is `0`. `options` is always the full list in dropdown order.

## `GET /analytics/interactions`

The "Interactions" table. Metadata only: no message contents or personal information.

Extra params:

| Param | Values | Default |
|---|---|---|
| `status` | `all`, `successful`, `fallback`, `cancelled` | `all` |
| `search` | text matched against part of the interaction ID or the category (case-insensitive) | – |
| `page` | integer ≥ 1 | `1` |
| `limit` | 1–100 | `20` |

```json
{
  "data": [
    {
      "id": "67178399-63e8-4227-ba70-f99bc206ed93",
      "created_at": "2026-12-14T11:05:31.558Z",
      "category": "Parking & transport",
      "response_status": "fallback",
      "response_time_ms": 1110,
      "channel": "web"
    }
  ],
  "page": 1,
  "page_size": 20,
  "total": 1
}
```

Newest first. `channel` is `web` or `whatsapp`. `total` is the count across all pages, for pagination.

## `GET /analytics/dashboard`

Every widget in a single request, so the page loads with one call. It takes the common filters, plus `status`, `search`, `page` and `limit` for the embedded interactions table. The FAQ and unanswered lists are fixed at 10 items; call `/faqs` or `/unanswered` for more.

```json
{
  "generated_at": "2026-12-16T15:01:17.000Z",
  "status": { },
  "overview": { },
  "trend": { },
  "response_performance": { },
  "frequently_asked_questions": [ ],
  "unanswered_questions": [ ],
  "user_engagement": { },
  "categories": { },
  "interactions": { }
}
```

Each value has the same shape as its dedicated endpoint above:

| Key | Same as |
|---|---|
| `status` | `/status` |
| `overview` | `/overview` |
| `trend` | `/trend` |
| `response_performance` | `/response-performance` |
| `frequently_asked_questions` | `/faqs` |
| `unanswered_questions` | `/unanswered` |
| `user_engagement` | `/engagement` |
| `categories` | `/categories` |
| `interactions` | `/interactions` |

---

## TypeScript types

```ts
type Category =
  | 'Flight information' | 'Lost & found' | 'Baggage' | 'Parking & transport'
  | 'Facilities & cleanliness' | 'Special assistance' | 'Security screening'
  | 'Staff conduct' | 'Charges & refunds' | 'Other';
type ResponseStatus = 'successful' | 'fallback' | 'cancelled';

interface Metric { value: number | null; previous: number | null; change_pct: number | null }
interface CountShare { count: number; percentage: number | null }

interface Status { connected: boolean; total_interactions: number; last_interaction_at: string | null }

interface Overview {
  range: { from: string; to: string; days: number };
  previous_range: { from: string; to: string };
  category: Category | null;
  metrics: {
    ai_interactions: Metric; unique_users: Metric; successful_responses: Metric;
    fallback_responses: Metric; avg_response_time_ms: Metric;
  };
}

interface Trend {
  granularity: 'day' | 'hour';
  timezone: 'Africa/Lagos';
  points: { bucket: string; interactions: number; unique_users: number }[];
}

interface ResponsePerformance {
  total: number; successful: CountShare; fallback: CountShare; cancelled: CountShare;
}

interface QuestionItem { question: string; count: number; category: Category; last_asked_at: string }

interface Engagement {
  unique_users: number; interactions_per_user: number | null;
  successful_responses: CountShare; avg_response_time_ms: number | null;
}

interface Categories {
  total: number;
  categories: { category: Category; count: number; percentage: number | null }[];
  options: Category[];
}

interface Interactions {
  data: {
    id: string; created_at: string; category: Category;
    response_status: ResponseStatus; response_time_ms: number; channel: 'web' | 'whatsapp';
  }[];
  page: number; page_size: number; total: number;
}

interface Dashboard {
  generated_at: string; status: Status; overview: Overview; trend: Trend;
  response_performance: ResponsePerformance;
  frequently_asked_questions: QuestionItem[]; unanswered_questions: QuestionItem[];
  user_engagement: Engagement; categories: Categories; interactions: Interactions;
}
```

## Example

```bash
curl "https://api-faan.kickoff.africa/analytics/overview?range=30d&category=Baggage"
```
