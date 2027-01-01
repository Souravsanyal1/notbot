# SMM Reseller API v3 Documentation

## Base Endpoint

`POST /api/v3`

- Accepts `application/json` and `application/x-www-form-urlencoded`
- Always returns `application/json`
- Authentication via `key` parameter (HMAC-SHA256 hashed at rest)
- Rate limit: **120 requests per minute per account**, shared across all API keys belonging to that account
  - Response headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
  - Exceeded responses return HTTP `429` with `Retry-After`

## Supported Service Categories

1. `Instagram Followers`
2. `YouTube Views`
3. `TikTok Likes`
4. `Facebook Followers`
5. `Telegram Members`
6. `YouTube Subscribers`

Only active services within these categories that have at least one active provider mapping **with valid configured credentials** are returned by `services` and `catalog`, and accepted by `add`. If no real provider is configured, `services` and `catalog` return empty results rather than advertising unavailable services.

---

## Actions

### 1. `services`

Request:
```json
{
  "key": "YOUR_API_KEY",
  "action": "services"
}
```

Response (`200`):
```json
[
  {
    "service": 1,
    "name": "Service Name",
    "type": "Default",
    "category": "Instagram Followers",
    "rate": "2.50",
    "min": 100,
    "max": 10000,
    "refill": true,
    "cancel": true,
    "dripfeed": false
  }
]
```

### 2. `add`

Request:
```json
{
  "key": "YOUR_API_KEY",
  "action": "add",
  "service": 1,
  "link": "https://example.com/target",
  "quantity": 1000,
  "request_id": "optional-client-idempotency-key"
}
```

Optional drip-feed parameters: `runs`, `interval` (both must be provided together if the service supports drip-feed).

Response (`200`):
```json
{
  "order": 12345
}
```

Idempotency & duplicate protection:
- Supplying `request_id` guarantees safe retries: repeating the same payload returns the cached `{ "order": ... }`; reusing the same `request_id` with a different payload returns `409 IDEMPOTENCY_CONFLICT`.
- Identical `(account, service, normalized link, quantity)` submissions within the duplicate window return `409 DUPLICATE_ORDER`.

### 3. `status`

Single order:
```json
{
  "key": "YOUR_API_KEY",
  "action": "status",
  "order": 12345
}
```

Response (`200`):
```json
{
  "order": 12345,
  "charge": "2.50",
  "start_count": "1000",
  "status": "In progress",
  "status_key": "in_progress",
  "remains": "500",
  "delivered": "500",
  "currency": "USD"
}
```

Supported status values: `Pending`, `Processing`, `In progress`, `Completed`, `Partial`, `Canceled`, `Failed`, `Submission Unknown` (`status_key`: `pending`, `processing`, `in_progress`, `completed`, `partial`, `canceled`, `failed`, `submission_unknown`).

Multiple orders (comma-separated, up to 100 IDs):
```json
{
  "key": "YOUR_API_KEY",
  "action": "status",
  "orders": "12345,12346"
}
```

### 4. `balance`

Request:
```json
{
  "key": "YOUR_API_KEY",
  "action": "balance"
}
```

Response (`200`):
```json
{
  "balance": "100.00",
  "currency": "USD"
}
```

### 5. `refill`

Request:
```json
{
  "key": "YOUR_API_KEY",
  "action": "refill",
  "order": 12345
}
```

Response (`200`):
```json
{
  "refill": 77
}
```

### 6. `cancel`

Request:
```json
{
  "key": "YOUR_API_KEY",
  "action": "cancel",
  "order": 12345
}
```

Response (`200`):
```json
{
  "cancel": 88,
  "status": "Submitted"
}
```

### 7. `catalog`

Paged catalog endpoint with optional `page`, `limit` (max 200), `service` (CSV), `platform`, `category`, `search`, and `language`/`lang` parameters.

Response (`200`):
```json
{
  "catalog_updated_at": "2026-12-29T00:00:00.000Z",
  "total": 1,
  "page": 1,
  "total_pages": 1,
  "items": [
    {
      "service": "1",
      "name": "Service Name",
      "name_language": "en",
      "description": null,
      "type": "Default",
      "rate": "2.50",
      "min": "100",
      "max": "10000",
      "platform": { "slug": "instagram", "name": "Instagram" },
      "category": { "slug": "instagram-followers", "name": "Instagram Followers" },
      "refill": true,
      "dripfeed": false,
      "available": true,
      "cancel": true,
      "average_time_minutes": null,
      "input_fields": []
    }
  ]
}
```

### 8. `order_details`

Lookup a single order by `order` or `request_id`. Returns status fields (`status_key`, `charge`, `start_count`, `remains`, `currency`, `can_cancel`, `can_refill`) plus `order`.

### 9. `refill_status`

Lookup a refill request by `refill` ID. Returns `{ "refill": 77, "status_key": "pending" | "completed" | "rejected" }`.

### 10. `webhook.add`, `webhook.list`, `webhook.remove`

- `webhook.add` (`url`, optional comma-separated `events`): registers an account webhook in PostgreSQL and returns `{ id, webhook_id, url, events, secret, created_at }`.
- `webhook.list`: returns `{ items: [...] }`.
- `webhook.remove` (`id`): removes the webhook and returns `{ ok: true, id, deleted }`.

> Note: Webhook registrations are persisted in PostgreSQL (`Webhook` table).

---

## Error Format

All errors return a consistent JSON object:

```json
{
  "error": "Human-readable message",
  "error_code": "ERROR_CODE",
  "retryable": false,
  "details": {}
}
```

Common error codes:
- `INVALID_KEY` (`401` / `403`)
- `VALIDATION_ERROR` (`400`)
- `INVALID_REQUEST` (`400` / `404`)
- `INSUFFICIENT_BALANCE` (`402`)
- `SERVICE_NOT_FOUND` (`404`)
- `ORDER_NOT_FOUND` (`404`)
- `DUPLICATE_ORDER` (`409`)
- `IDEMPOTENCY_CONFLICT` (`409`)
- `RATE_LIMITED` (`429`)
- `REFILL_NOT_SUPPORTED` (`400`)
- `CANCEL_NOT_SUPPORTED` (`400`)
- `ORDER_NOT_CANCELABLE` (`400`)
- `ORDER_NOT_REFILLABLE` (`400`)
- `PROVIDER_NOT_CONFIGURED` (`503`)
- `PROVIDER_UNAVAILABLE` (`503`)
- `PROVIDER_ERROR` (`502`)
- `INTERNAL_ERROR` (`500`)

---

## Health Check

`GET /health` returns `{ "status": "ok", "db": true, "redis": true }` when healthy (`503` if degraded).
