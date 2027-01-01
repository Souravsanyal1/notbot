# SMM Reseller API v3

Backend-only, production-ready SMM Reseller API v3 compatible with the NotPanel API format.

- **No frontend, no dashboard, no admin panel, no UI.**
- **Stack:** Node.js, TypeScript, Express.js, PostgreSQL, Prisma ORM, Redis (rate limiting + BullMQ order sync jobs).
- **Money model:** Integer micro-USD (`1 USD = 1_000_000 micro-USD`) everywhere with an atomic financial ledger.

## Quick Start (Docker Compose)

1. Copy `.env.example` to `.env` and fill in `API_KEY_PEPPER` and `PROVIDER_ENCRYPTION_KEY` (64 hex chars).
2. Start PostgreSQL, Redis, and the API (migrations run automatically on container start):
   ```bash
   docker compose up -d --build
   ```
3. Seed the 6 canonical categories:
   ```bash
   docker compose exec api npx tsx prisma/seed-categories.ts
   ```

## Local Development

```bash
cp .env.example .env
npm install
npm run prisma:generate
npm run prisma:migrate
npx tsx prisma/seed-categories.ts
npm run dev
```

## Operator CLI Tools (No Admin Panel Required)

- Create customer account:
  `npx tsx scripts/create-account.ts --email user@example.com --name "Reseller" --initial-balance 0.00`
- Register hashed customer API key:
  `API_KEY_PEPPER=... npx tsx scripts/register-api-key.ts --account-id <id> --label primary`
- Add balance via idempotent `TOPUP` ledger entry:
  `npx tsx scripts/topup-account.ts --account-id <id> --amount 50.00 --reference <unique-ref>`
- Encrypt and register a provider:
  `PROVIDER_ENCRYPTION_KEY=... PROVIDER_API_KEY=... npx tsx scripts/register-provider.ts --code my_provider --name "My Provider" --url https://provider.example/api/v2 --adapter STANDARD_V2`
- Import services from JSON (strictly filtered to the 6 supported categories):
  `npx tsx scripts/import-services.ts --file ./services.json`
- Map internal service ID to external provider service ID:
  `npx tsx scripts/map-service.ts --service-id <id> --provider-code <code> --external-service-id <extId> --priority 1`
- Inspect / manually reconcile `SUBMISSION_UNKNOWN` orders (never blindly retries `add`):
  `npx tsx scripts/reconcile-unknown.ts --list`
  `npx tsx scripts/reconcile-unknown.ts --order <id> --attach <providerOrderId>`
  `npx tsx scripts/reconcile-unknown.ts --order <id> --refund --reason "Confirmed missing at provider"`

## Testing

- Unit, HTTP-lifecycle, concurrency, and reconciliation tests:
  ```bash
  npm test
  ```
- Live PostgreSQL + Redis integration tests:
  ```bash
  TEST_DATABASE_URL=postgresql://... TEST_REDIS_URL=redis://... npm test
  ```

## API Documentation

See [docs/API_V3.md](./docs/API_V3.md).
