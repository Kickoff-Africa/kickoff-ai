# Partner API (API key + rate limits)

For partner services. Lives under `/partner/v1`, separate from the public endpoints
(`/flights`, `/analytics`, chat), which are unchanged and still need no key.

Interactive docs: `/partner/docs` (spec: `/partner/docs/spec.json`). These list only the partner endpoints.

## Calling it

Send the key in a header:

    curl https://api-faan.kickoff.africa/partner/v1/flights/feed?range=today \
      -H "X-API-Key: kf_live_..."

`Authorization: Bearer <key>` also works.

| Endpoint | Description |
|---|---|
| `GET /partner/v1/me` | Key name and its rate limit |
| `GET /partner/v1/flights/status` | Feed connection status |
| `GET /partner/v1/flights/airports` | Airports covered |
| `GET /partner/v1/flights/summary` | Same parameters as `/flights/summary` |
| `GET /partner/v1/flights/feed` | Same parameters as `/flights/feed` |

## Rate limits

Per key, per minute (default 60, or `PARTNER_API_RATE_LIMIT`; each key can have its own).
Every response has `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds).
Over the limit: `429` with `Retry-After`. More than 20 wrong-key attempts per minute from
one IP also get `429`. Counters are in memory, so they are per server process.

Errors: `401` missing/invalid/expired/revoked key, `429` limit hit.

## Partners creating their own keys

An admin invites the partner's email first (`POST /admin/partners`). Then the partner:

1. `POST /partner/account/login` with `{ "email": "..." }`. A 6-digit code is emailed. The response is identical for uninvited emails.
2. `POST /partner/account/verify` with `{ "email": "...", "code": "123456" }`. Returns a `token` valid for 24 hours. Five wrong codes lock that email for 15 minutes.
3. With `Authorization: Bearer <token>`:
   - `POST /partner/account/keys` `{ name, expires_at? }` creates a key (shown once). Up to 5 active keys (`PARTNER_MAX_KEYS`), each at the default rate limit.
   - `GET /partner/account/keys` lists their own keys with usage.
   - `DELETE /partner/account/keys/:id` revokes one.

Admin: `POST /admin/partners` `{ email }` invites, `GET /admin/partners` lists, `DELETE /admin/partners/:id` removes a partner and revokes all their keys and sessions.
Run `npm run migrate` (or `migrate:prod`) for migration 012, which adds the `partner` role.

## Managing keys (admin login required)

| Endpoint | Description |
|---|---|
| `POST /admin/api-keys` | `{ name, rate_limit_per_minute?, expires_at? }`. Returns the key **once**. |
| `GET /admin/api-keys` | List keys with last use and 30-day request counts. Never shows key values. |
| `PATCH /admin/api-keys/:id` | Rename, change limit (`null` = default) or expiry |
| `DELETE /admin/api-keys/:id` | Revoke (effective within 30 seconds) |

Only a SHA-256 hash of each key is stored. Run `npm run migrate` (or `migrate:prod`) to create the tables.

## Adding more endpoints

Add the route to `src/routes/partner.ts`. It is already behind the key check and limiter.
