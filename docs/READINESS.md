# `atc-payments` readiness contract

## Purpose
Payment intents and refunds through Stripe's REST API with fetch (no SDK): client idempotency keys,
signed webhooks, a payment state machine, an append-only ledger, events to atc-audit and
atc-webhook-out.

## Dependencies
Stripe (`STRIPE_API_URL`; empty `STRIPE_SECRET_KEY` disables the provider, `/ready` reports it and
stays ready). `atc-webhook-out` (optional, events through a transactional outbox), `atc-audit`
(optional).

## Persistence
SQLite at `DB_PATH` (`./data/payments.db`; Docker `/data/payments.db`), WAL. Tables: `payments`,
`refunds`, `ledger` (append-only: update and delete triggers abort; `UNIQUE(kind, ref)`; kinds `charge`, `refund`, `refund_reversal`, `dispute`, `dispute_reversal`),
`disputes`, `customers`, `payouts`, `meta`, `provider_requests` (one row per payment, customer, refund and setup intent asked for, written before
Stripe is called: hash of caller and body, first and last sending; kept with the object, setup intents 48 h),
`orphan_intents` (Stripe intents with money and no payment here, kept `EVENT_RETENTION_DAYS` after the last sighting),
`audit_outbox` (events for the audit service, written before delivery; sent rows purged after `EVENT_RETENTION_DAYS`), `idempotency` (kept `IDEMPOTENCY_TTL_HOURS`), `provider_events` (each webhook event id once; kept
`EVENT_RETENTION_DAYS`), `outbox` (delivered and dead rows kept `EVENT_RETENTION_DAYS`; undelivered ones too while `WEBHOOK_OUT_URL` is unset). 7 migrations by `user_version` (v1 base schema: payments, refunds, ledger, idempotency, provider events, outbox, audit outbox; v2 disputes; v3 the ledger rebuild for dispute kinds; v4 manual capture, refund reversal, customers, payouts, alert state; v5 outbox order per payment and dead events, dispute event time, anonymization times, refund attempts, orphaned intents; v6 `provider_requests` in place of refund attempts; v7 `outbox.event_id`, `payments.intent_at` and `payments.failed_charge`), snapshot before upgrading.

## Health / readiness
`/health` no I/O. `/ready` database ping cached 10 s; the 200 body names provider, webhook and
event-forwarding state; a 503 carries only the generic `a dependency is not ready` (the cause is logged).

## Graceful shutdown
`SIGTERM`: timers stop, HTTP drains (a Stripe call ends within `STRIPE_TIMEOUT_MS`), the outbox
delivery in progress finishes, the operational-event publisher closes, `audit.drain({ timeoutMs:
AUDIT_DRAIN_MS })` keeps delivering `audit_outbox` with backoff until it is empty or the budget is
spent, `audit.close()` makes one last request per pending batch, the database closes, exit 0. Nothing
is lost when the drain runs out: the rows stay in `audit_outbox` for the next start. The force-exit
budget is derived, not fixed: `Config.forceExitMs` = reconciliation budget (25 000; a hard limit for
all Stripe calls of a reconciliation, a sync or a customer anonymization together) + 2 × `STRIPE_TIMEOUT_MS`
(a create or a refund has this whole sum
for its calls) +
`WEBHOOK_OUT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 margin = 85 000 ms by default; PM2 `kill_timeout` is
90 000 ms and must stay above it (`test/shutdown.test.js` checks the default). An unhandled rejection
runs the same steps and exits 1. Idempotency keys left in progress by a crash are released on the
next start; the derived Stripe key makes the client's retry safe.

## Resource limits
`BODY_LIMIT` 256 KiB (webhook events), `RATE_LIMIT_MAX` 600/min per key, amounts `MIN_AMOUNT` -
`MAX_AMOUNT` minor units, `CURRENCIES`, metadata 20 keys of 40/500 characters.

## Timeouts
Stripe `STRIPE_TIMEOUT_MS` 20 s per call; atc-webhook-out 10 s per event.

## Retry policy
No retries towards Stripe inside a request: a failure that says nothing about the
request (network, 401, 403, 408, 409, 424, 425, 429, 5xx) answers `502
PROVIDER_ERROR` and releases the idempotency key; the client retries with the same key and Stripe
returns the same object. Outbox events retry with exponential backoff (1 s doubling, at most
10 min) up to `OUTBOX_MAX_ATTEMPTS`, in order per payment: a failing event holds back the later events of
its own payment only. Past the last attempt an event is dead: `GET /v1/outbox/dead` lists it,
`POST /v1/outbox/dead/requeue` retries it.

## Idempotency
Creates, captures and refunds require `Idempotency-Key`; payment, customer and refund ids are derived from
it, so a retry sends Stripe identical parameters and a key names one object for good,
for the caller and body that used it first. After 23 h (Stripe keeps a key 24 h) a create whose outcome is unknown
is looked up in Stripe's list of intents and refused with `502` while that is not conclusive; every refund is looked
up before it is made; deterministic outcomes are stored (without the client
secret, which a replay fetches from Stripe again) and replayed,
another body with the same key, or the same key from another caller behind the API key (`X-Actor`,
`X-Access-Token`), answers 409. Webhook events by id; ledger entries by provider id;
outbox events carry `atc-payments:<event id>` to atc-webhook-out.

## Backup / restore
The SQLite file. After a restore, run `POST /v1/reconciliation` with `repair` over the time since
the backup: it adopts payments the backup does not know and syncs the ones that changed; the ledger stays consistent because entries
are unique per provider object.

## Metrics
`payments_total{status}`, `payments_ledger_net{currency}`, `payments_outbox_pending{state}`,
`payments_provider_enabled`, `payments_orphan_intents`, `payments_disputes_due_soon`, `payments_webhook_last_received_seconds`,
`payments_payouts_synced_seconds`, `payments_process_uptime_seconds`; `audit_forward_enabled`, `audit_forward_events_total{result}`,
`audit_forward_pending`, `audit_forward_refused_status`.

## Logging / tracing

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify request logs with request id and trace context; `authorization`, card data and client
secrets are never logged (card data never reaches this service).

## Security model
Bearer keys with `read`/`write`. The webhook endpoint takes no key: the Stripe signature
(HMAC-SHA256, constant-time compare, timestamp tolerance) authenticates it; failures are audited as
`denied`. Client secrets are returned only by the create call. Out-of-order or forged state changes
cannot move a payment backwards (state machine), nor reopen a closed dispute (event time).

## Scaling model
**B — single-node stateful.** One process per SQLite file; webhook handling is synchronous after
verification so duplicate deliveries cannot interleave.

## Known failure modes
- Stripe down: creates and refunds answer 502; payments already created keep their state; webhooks
  arrive later (Stripe retries for days).
- atc-webhook-out down: events wait in the outbox and are delivered when it is back.
- The service stops between Stripe's answer and its own write: the client's retry with the same key
  finds the intent; without a retry, a paid one becomes an orphan (`payment.orphaned`,
  `payments_orphan_intents`) that `POST /v1/reconciliation` with `repair` adopts.
- Stripe key rotated or wrong: calls answer 502 and are not stored; the same client keys work once it is fixed.
- A payment changed in the Stripe dashboard: refunds are recorded from webhooks; other changes
  need a sync.
