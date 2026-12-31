# Torn Trading HQ — Database Isolation and Migration Plan

## Status

Architecture proposal only. This branch does not change production code, Render services, Neon projects, environment variables, or user data. Do not merge or deploy until the migration gates below pass.

## Audit findings (2026-12-31)

- The active-looking Render API service is `torn-trading-hq-api` and exposes the environment-variable names `DATABASE_URL` and `TORN_API_KEY`. Secret values were not read.
- A second legacy-looking Render API service has no service-level environment variables.
- Neon project `gentle-brook-16675193` is named `Torn Trading HQ`, has one `main` branch, and has recorded about 5.82 GB of data transfer in the current consumption period. Its database operations recently returned a quota-exceeded error.
- Neon project `summer-bonus-83578925` is named `my-neon-project`. It contains `neon_auth` tables plus empty `public.hq_state` and `public.hq_price_snapshots` tables. It is not currently a dedicated Supply Packs store and must not be repurposed without confirming its purpose and connection wiring.
- In `backend/storage.js`, the current API stores central Torn activity logs in `hq_logs`, shared state in `hq_state`, and price observations in `hq_item_prices` / `hq_price_snapshots`.
- In `index.html`, completed Supply Pack opening batches are stored in browser `localStorage` under `tornTradingHQ.supplyPackBatches.v1`. Supply Pack processing reads from the Central Log Bank API. The batches themselves are not currently persisted to a dedicated cloud database.
- The Supply Pack UI performs a read-only check of the Central Log Bank and expects forward-only ingestion metadata. Its local batches and raw activity logs are different data layers and should remain distinct.

## Target architecture

### 1. Core Activity / Ledger project

Owns authoritative, append-only source records and financial facts:
- Raw Torn activity log events, uniquely keyed by Torn log ID.
- Trade and sale events, with stable source IDs and idempotent ingestion.
- Inventory movements and cost-basis ledger entries.
- Durable ingestion cursors, sync checkpoints, and operational audit state.

The Core Activity service owns raw log ingestion. Consumers must not independently re-fetch overlapping log history unless explicitly required. Store source timestamps in UTC and preserve original payloads.

### 2. Supply Packs project

Owns the Supply Pack domain:
- Opening sessions and opening batches.
- Pack-type quantities, split into purchased / found / unknown where supported.
- Acquisition spend (found packs cost zero), cash recovered, reward item quantities.
- Reward market-price observations used for each batch's valuation.
- Cumulative profitability aggregates by pack type, derived from immutable batch records.
- Import/migration receipts and source-log IDs for deduplication.

Supply Packs consumes qualifying raw log events from Core Activity through a durable API/event feed. It stores its own derived records and does not own or mutate the raw Torn log bank. The browser becomes a UI/cache, not the authoritative store.

### 3. Market Data project

Owns high-frequency public market observations only:
- Current Market and Bazaar prices, provider payloads, observed/expiry timestamps.
- Historical price snapshots and refresh-health metadata.
- Per-item refresh coordination and stale-value retention.

Use the agreed refresh windows: Market every 30 seconds and Bazaar every 2.5 minutes. Price refreshes must never alter inventory quantities, acquisition cost basis, trade records, or Supply Pack historical batch valuations.

### 4. Reporting and API composition

The API composes data from the domain services for dashboard reports. Avoid synchronous fan-out on every UI render: use bounded requests, short-lived caches, batch reads, and precomputed read models where useful. A report outage must not block writes to the authoritative domain store.

## Communication and consistency

- Each domain has one authoritative writer.
- Cross-project communication uses authenticated service-to-service APIs and a durable outbox/consumer pattern.
- Every event carries a stable event ID, source system, source timestamp, schema version, and idempotency key.
- Consumers record processed event IDs and can safely retry deliveries.
- Use at-least-once delivery with idempotent writes; do not claim cross-project atomic transactions.
- Track consumer cursors, retry counts, last success, last error, and queue lag.
- Never let a temporary destination outage advance a source cursor past unacknowledged events.
- Keep secrets server-side. Do not expose database URLs or service credentials to the browser.

## Supply Pack migration (must be lossless)

1. Keep the existing browser key untouched.
2. Add a cloud import endpoint that accepts batches with stable IDs and validates every record.
3. Upsert by stable batch ID and source opening-log IDs; repeated uploads must not duplicate pack counts or reward quantities.
4. Return an explicit accepted / duplicate / rejected summary per batch.
5. On the browser, mark a batch as cloud-confirmed only after a successful response; retain the local copy until verification and backup are complete.
6. Reconcile totals by pack type, purchased/found counts, acquisition spend, cash recovered, reward quantities, reward valuation, net profit, and ROI.
7. Keep the existing UI able to read local legacy data during a transition period; cloud records become authoritative only after reconciliation.
8. Do not reset reporting periods, clear localStorage, or delete old database tables as part of migration.

Important limitation: the server cannot read a user's browser localStorage while the browser is closed. The first cloud migration requires the user's browser to open the app and upload its retained local batches. No historical batch data should be inferred from raw logs if the original valuation/acquisition details are unavailable.

## Rollout sequence

1. **Stabilize and document current sources** — map every endpoint, table, browser key, writer, and reader.
2. **Protect source data** — obtain a verified export/backup of existing PostgreSQL data and a browser-side export of Supply Pack batches.
3. **Provision isolated destinations** — create dedicated Neon projects only after confirming project limits, plan/cost implications, region, ownership, and connection access. Do not silently repurpose `my-neon-project`.
4. **Implement Supply Pack cloud persistence first** — migration endpoint, schema, idempotency, import receipts, reconciliation tests.
5. **Implement the Market Data isolation** — separate price collector/storage and preserve historical prices and refresh schedules.
6. **Separate inventory and trading/finance only where workload and ownership justify it** — keep the financial ledger transactionally coherent; avoid splitting tightly coupled accounting tables across databases.
7. **Add reporting composition and health indicators** — per-domain last-success, stale state, queue lag, and data freshness.
8. **Canary and verify** — run old and new reads in parallel, compare totals, then switch one feature at a time.
9. **Retire old paths only after a stable observation period** — no destructive cleanup until explicit approval and verified backups.

## Safety and acceptance gates

- No production reset, truncate, delete, or destructive migration.
- No production cutover before verified backup and record-count / financial-total reconciliation.
- Supply Pack cumulative totals match the legacy browser dataset after deduplication.
- Replaying the same source events multiple times changes no totals after the first accepted write.
- Market/Bazaar refreshes cannot mutate inventory or accounting facts.
- Core log ingestion resumes from the last acknowledged cursor after restart or destination outage.
- Each domain can be unavailable without preventing unrelated domains from operating.
- Render health checks and application-level read/write smoke tests pass for every service.

## Decisions still requiring confirmation

- Whether to use the existing empty `my-neon-project` for any purpose, or leave it untouched.
- Whether the Neon account should provision additional paid capacity/projects if free-tier limits prevent the target isolation.
- The final project count and region placement after inspecting actual Render region and Neon plan constraints.
- The browser's legacy Supply Pack data must be uploaded on a later app visit; it is not accessible to a server-side migration while the browser is offline.
