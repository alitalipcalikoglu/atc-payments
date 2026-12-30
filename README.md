# atc-payments

Payments through Stripe's REST API with plain `fetch` (no SDK). Create PaymentIntents and refunds with client idempotency keys, receive Stripe's signed webhooks (HMAC checked in constant time, each event once), move payments through an explicit state machine, record every charge, refund and dispute movement in an append-only ledger, and publish `payment.*` / `refund.*` events to atc-webhook-out through a transactional outbox. Card data never reaches this service; the browser confirms with Stripe.js. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `@atc-web/atc-service-core`. Storage is SQLite via `node:sqlite` (Node 22.13+).

## Run

```bash
cp .env.example .env        # set PAYMENTS_API_KEYS; STRIPE_* when you have them
npm ci
npm run dev
```

Without `STRIPE_SECRET_KEY` the service runs with the provider disabled (`/ready` says so). Production: `npm ci --omit=dev && pm2 start ecosystem.config.cjs`, or `docker build -t atc-payments . && docker run -p 3019:3019 -v atc-payments-data:/data --env-file .env atc-payments`.

Tests and type check: `npm test`, `npm run typecheck`. Tests use a local fake Stripe (`test/fake-stripe.js`), never real keys.

## Model

- **Payment**: one Stripe PaymentIntent; amount in minor units, currency, description, customer e-mail, metadata. Status `pending`, `processing`, `requires_capture`, `succeeded`, `canceled`, `partially_refunded`, `refunded` ([examples/states.md](examples/states.md)). `capture: manual` authorises first and captures (all or part) later; `amountCaptured` is what was taken.
- **Customer**: a Stripe Customer with saved payment methods (read live); a payment with `customerId` + `paymentMethodId` is charged off-session, no browser step.
- **Refund**: part or all of a paid payment; `pending`, `succeeded`, `failed`, `canceled`. A refund that fails after it was settled is reversed (`refund_reversal`), and the payment moves back by the refunds that still stand.
- **Ledger**: `charge` (+), `refund` (−), `refund_reversal` (+), `dispute` (−), `dispute_reversal` (+) entries, one per Stripe object and kind, never changed.
- **Payouts and balance**: Stripe payouts mirrored every `PAYOUT_SYNC_MINUTES`; `GET /v1/balance` compares the live provider balance with the ledger net per currency.
- **Alerts**: `dispute.evidence_due` (once per open dispute inside `DISPUTE_WARN_HOURS`), `webhook.silent` (payments created, no webhook for `WEBHOOK_SILENCE_MINUTES`) and `payment.orphaned` (Stripe took money on an intent of this service that has no payment here), as outbox events, `ops.*` events and metrics.
- **Idempotency key**: required on creates (payments, customers, setup intents), captures and refunds; same key + same body replays, another body is refused. A key names one object for good, for the caller and the body that used it first, and every id sent to Stripe is derived from it, so a retry repeats the same request ([examples/idempotency.md](examples/idempotency.md)).
- **Outbox**: events for atc-webhook-out, written with the change, delivered with retries, in order per payment. Events that used up their attempts are listed and can be requeued ([examples/dead-events.md](examples/dead-events.md)).

## API

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Probes (provider state in `/ready`), identity |
| POST | `/v1/webhooks/stripe` | Stripe signature | Webhook endpoint |
| GET | `/metrics` | read | Prometheus text |
| POST | `/v1/payments` | write | Create (`Idempotency-Key`); returns `clientSecret`. `customerId` + `paymentMethodId` charge a saved method off-session; `capture: manual` authorises only |
| GET | `/v1/payments`, `/v1/payments/:id` | read | List by status, e-mail, customer, metadata, currency, amount range, creation window; detail with refunds, disputes, ledger, refundable amount |
| POST | `/v1/payments/:id/capture` | write | `{ amount? }` (`Idempotency-Key`): capture an authorised payment, all or part; the rest is released |
| POST | `/v1/payments/:id/cancel` | write | Cancel pending, processing or an uncaptured authorisation |
| POST | `/v1/payments/:id/sync` | write | Apply Stripe's current state |
| POST | `/v1/payments/:id/anonymize` | write | Remove e-mail, description, metadata and dispute evidence here (every local copy) and the first three at Stripe |
| POST | `/v1/reconciliation` | write | Compare a creation window with Stripe both ways; `repair` syncs the differences and adopts orphaned intents; `payouts` mirrors payouts and compares the balance too |
| POST / GET | `/v1/customers` | write / read | Create a saved customer (`Idempotency-Key`); list (`email`, cursor) |
| GET | `/v1/customers/:id` | read | One customer |
| POST | `/v1/customers/:id/anonymize` | write | Remove the person from the customer and all its payments, detach its methods; `remaining` > 0 = call again |
| POST | `/v1/customers/:id/setup-intents` | write | `Idempotency-Key`; returns a `clientSecret` the browser confirms to save a method |
| GET | `/v1/customers/:id/payment-methods` | read | Saved methods, live from Stripe |
| DELETE | `/v1/customers/:id/payment-methods/:pmId` | write | Detach a method |
| GET | `/v1/payouts` | read | Mirrored Stripe payouts, newest first, with `syncedAt` |
| GET | `/v1/balance` | read | Provider balance versus ledger net per currency, with `delta` (live) |
| POST | `/v1/payments/:id/refunds` | write | Refund (`Idempotency-Key`) |
| GET | `/v1/ledger` | read | Entries and balance per currency |
| GET | `/v1/provider-events` | read | Webhook events and what they did (`limit`, `cursor`) |
| GET | `/v1/disputes?status=&open=&payment=` | read | Disputes mirrored from `charge.dispute.*` webhooks, newest first |
| GET | `/v1/disputes/:id` | read | One dispute with its evidence |
| POST | `/v1/disputes/:id/evidence` | write | `{ evidence: { field: text }, submit? }`: save text evidence on Stripe; `submit: true` sends it to the issuer |
| POST | `/v1/disputes/:id/accept` | write | Concede: Stripe closes the dispute as lost |
| GET | `/v1/outbox/dead` | read | Events for atc-webhook-out that used up their attempts |
| POST | `/v1/outbox/dead/requeue` | write | `{ seqs }` or `{ all: true }`: give them a new set of attempts |
| GET | `/v1/stats` | read | By status, 24 h volume, balances, outbox, disputes by status, customers, payouts, alert state |

Errors: `{ "error": { "code", "message" } }` — `VALIDATION_FAILED`, `INVALID_ARGUMENT`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_SIGNATURE` (400), `UNAUTHORIZED` (401), `PROVIDER_DECLINED` (402), `FORBIDDEN` (403), `PAYMENT_NOT_FOUND`, `DISPUTE_NOT_FOUND`, `CUSTOMER_NOT_FOUND`, `PAYMENT_METHOD_NOT_FOUND`, `NOT_FOUND` (404), `INVALID_STATE`, `AMOUNT_EXCEEDS_REMAINING`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409), `PROVIDER_REJECTED` (422), `RATE_LIMITED` (429), `PROVIDER_ERROR` (502), `PROVIDER_DISABLED`, `WEBHOOK_DISABLED` (503). Full contract: [openapi.yaml](openapi.yaml).

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Cursors are opaque; one the list did not issue is `400 INVALID_CURSOR`. Payments, customers, payouts, ledger, disputes and provider events page newest first. Payments have `pay_…` ids, customers `cst_…`, refunds `rf_…`: 28 hex characters derived from the idempotency key, or from the Stripe id for objects made there (Stripe's own `cus_`/`pm_`/`po_` ids appear under `provider` or as the method and payout ids).
- Payment creation, captures, refunds, customers and setup intents keep this service's own `Idempotency-Key` handling: the key is required, kept for `IDEMPOTENCY_TTL_HOURS` (default 24) and scoped to the API key and the caller behind it (the console's `X-Actor`, an end-user `X-Access-Token`); a repeat replays the first answer (the client secret is fetched from Stripe again rather than stored), while another body or another caller is `409 IDEMPOTENCY_MISMATCH`. Answers that say nothing about the request itself (Stripe unreachable, 401, 403, 409, 429, 5xx) are `502 PROVIDER_ERROR` and never stored.

## Examples

Taking a payment end to end, idempotency, webhooks and the gateway route, refunds, manual capture, saved customers, the ledger, payouts and balance, alerts, events, testing without Stripe: [examples/README.md](examples/README.md).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `3019`, `0.0.0.0` | Listen address |
| `PAYMENTS_API_KEYS` | required | `id:secret:role`; role `read`, `write`, `readwrite` or `admin` (`write` keys read too) |
| `STRIPE_SECRET_KEY` | empty | `sk_…` or `rk_…`; empty = provider disabled |
| `STRIPE_WEBHOOK_SECRET` | empty | `whsec_…`; empty = webhook endpoint disabled |
| `STRIPE_API_URL`, `STRIPE_TIMEOUT_MS`, `WEBHOOK_TOLERANCE_SEC` | `https://api.stripe.com`, `20000`, `300` | |
| `CURRENCIES`, `MIN_AMOUNT`, `MAX_AMOUNT` | `usd,eur,gbp,try`, `50`, `99999999` | The minimum per currency is the higher of `MIN_AMOUNT` and Stripe's own minimum for that currency (`usd`/`eur` 50, `gbp` 30, `jpy` 50, …) |
| `IDEMPOTENCY_TTL_HOURS`, `EVENT_RETENTION_DAYS` | `24`, `30` | |
| `DISPUTE_WARN_HOURS` | `72` | `dispute.evidence_due` once per open dispute whose evidence is due within this window; `payments_disputes_due_soon` counts them |
| `WEBHOOK_SILENCE_MINUTES` | `60` | `webhook.silent` when payments were created in the window but no Stripe webhook arrived (endpoint configured); once per silence, re-armed by the next webhook |
| `PAYOUT_SYNC_MINUTES` | `60` | Mirror the newest 100 Stripe payouts this often (first run 15 s after start); `0` = never. One Stripe call, inside the shutdown budget |
| `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY`, `WEBHOOK_OUT_TIMEOUT_MS` | empty, empty, `10000` | Events (both or neither) |
| `OUTBOX_MS`, `OUTBOX_MAX_ATTEMPTS` | `2000`, `20` | Event delivery |
| `DB_PATH`, `DB_BACKUP_DIR`, `BODY_LIMIT`, `RATE_LIMIT_MAX` | `./data/payments.db`, –, `262144`, `600` | |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, comma separated, no host names. The client is the first unlisted address in `X-Forwarded-For`, from the right; any other peer's forwarding headers are ignored. Behind atc-gateway the address it connects from (`127.0.0.1,::1` on one host), never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start |
| `TLS_CERT_PATH`, `TLS_KEY_PATH`, `LOG_LEVEL` | | As in every service |
| `AUDIT_URL`, `AUDIT_API_KEY` | empty | Forward audit events (both or neither) |
| `AUDIT_DRAIN_MS` | `5000` | Shutdown budget for delivering the audit backlog (`30s` and the other duration forms are accepted). The force-exit budget is 25 000 + 2 × `STRIPE_TIMEOUT_MS` + `WEBHOOK_OUT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 (85 000 ms by default); PM2 `kill_timeout` (90 000) must exceed it, see [docs/READINESS.md](docs/READINESS.md) |

## Security notes

- Card data goes from the browser to Stripe; this service sees amounts and ids only. Client secrets are returned by the create call and never stored, not even in the idempotency record: a replayed create fetches the secret from Stripe again.
- Webhooks are authenticated by the Stripe signature only: HMAC-SHA256 over the raw body, constant-time comparison, timestamp tolerance, each event id once. Rejections are audited.
- The state machine refuses backward moves, so forged-looking or out-of-order events cannot un-pay or un-refund a payment; the ledger is append-only at the database level.
- Prefer a Stripe restricted key with write access to PaymentIntents, Refunds, Customers, SetupIntents and PaymentMethods, and read access to Payouts, Balance and Disputes (write for evidence); nothing else.
- Saved payment methods are never stored here: the service keeps the customer row and reads the methods from Stripe when asked. An off-session charge needs both the customer id and a method that Stripe says belongs to that customer; anything else is `404 PAYMENT_METHOD_NOT_FOUND`, so a key holder cannot charge another customer's card by guessing a `pm_` id.
- A refund reversal is the one backward move the state machine allows, and only through a refund row that Stripe itself reports as failed; provider statuses still cannot un-pay or un-refund a payment.

## Code layout

```
src/
  application.js              composition root, outbox delivery, alerts, payout sync, retention, lifecycle
  config.js, db.js, types.js
  domain/payment-service.js   create, capture, cancel, sync, refund (and reversal), customers, reconciliation and orphans, payouts, balance, alerts, webhooks, idempotency, ledger, outbox
  domain/payment-state.js     the state machine (incl. requires_capture and refund reversal) and Stripe status mapping
  store/payment-store.js      SQLite statements
  net/stripe-client.js        Stripe REST over fetch (form encoding, idempotency keys, errors)
  net/stripe-signature.js     webhook signature verification
  net/webhook-publisher.js    events to atc-webhook-out
  http/                       PaymentsApi routes, ApiKeyAuth, Schemas, Views
test/                         node:test suites and the fake Stripe
```

## Out of scope by design

- Payment providers other than Stripe; subscriptions, invoices and fee accounting (the balance `delta` shows fees and payouts as one number, it does not itemise them). Payout *creation* (instant payouts, schedules) stays in the Stripe dashboard; the service mirrors payouts, it does not make them.
- Deleting the Customer object at Stripe: `/v1/customers/:id/anonymize` empties it and detaches its methods; deleting it is a dashboard action. Dispute evidence already sent to Stripe stays there too.
- Several instances of this service on one Stripe account: each would report the other's intents as orphans, because both write the same metadata. Use one Stripe account per instance.
- Disputes of an adopted payment are mirrored from their next webhook; Stripe is not searched for older ones.
- Deciding a dispute: the service warns about the deadline, submits evidence and accepts; the outcome is the issuer's.
- File evidence for disputes (receipts, shipping documents): upload them in the Stripe dashboard; the API sends text evidence only. Dispute handling against the live Stripe API is covered by the fake provider and the Stripe API reference, not by a live test.
- Customer receipts and payment-failure e-mails: Stripe sends the receipt to `customerEmail` itself; `payment.failed` events let your own systems notify the customer.
- Multi-currency conversion; amounts are kept in the currency they were charged in.

## Operational events

Besides the outbox (`payment.*`, `refund.*`, `dispute.evidence_due`, `webhook.silent`, `payment.orphaned`), the service publishes `ops.payments.outbox_dead` when an outbox event used up its attempts, `ops.payments.dispute_due` when a dispute's evidence deadline enters the warning window `ops.payments.webhook_silent` when the provider has gone quiet while payments were being created, and `ops.payments.orphan_intent` for money at Stripe without a payment here (best effort, through an in-memory publisher; the durable signals are `payments_outbox_pending{state="dead"}`, `payments_disputes_due_soon`, `payments_orphan_intents` and `payments_webhook_last_received_seconds`). See [examples/events.md](examples/events.md) and [examples/alerts.md](examples/alerts.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set: `atc-payments.payment.create`, `.payment.capture`, `.payment.cancel`, `.payment.sync`, `.payment.anonymize`, `.refund.create`, `.customer.create`, `.customer.anonymize`, `.setup_intent.create`, `.payment_method.detach`, `.outbox.requeue`, `.dispute.evidence`, `.dispute.accept`, `.reconciliation.run` from the API (`success`, or `denied` on 403); `atc-payments.payment.adopt` for an orphan a reconciliation gave its payment; `atc-payments.payment.<status>`, `atc-payments.refund.<status>`, `atc-payments.refund.reversed` and `atc-payments.payment.disputed` with the actor `provider:stripe` when a webhook changes something; `atc-payments.webhook.rejected` (`denied`) for bad signatures. Unlike most services, forwarding is durable: each event is written to the `audit_outbox` table first and delivered by the audit client with retries, so a crash or an audit-service outage does not lose money events (`audit_forward_pending` shows the backlog); a wrong `AUDIT_API_KEY` or `AUDIT_URL` keeps them too and shows in `audit_forward_refused_status`. Without `AUDIT_URL` nothing is written. Details: [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process per SQLite file; webhook handling is synchronous after verification, so duplicate deliveries cannot interleave. See [docs/READINESS.md](docs/READINESS.md).

## Observability

Request logs with request id and trace context; `/metrics`; `/v1/stats`; `/v1/provider-events`; `/ready`. Metrics: `payments_total{status}`, `payments_ledger_net{currency}` (every ledger kind, reversals and disputes included), `payments_outbox_pending{state}`, `payments_provider_enabled`, `payments_disputes_due_soon`, `payments_orphan_intents`, `payments_webhook_last_received_seconds` (−1 before the first webhook), `payments_payouts_synced_seconds` (−1 before the first sync), `payments_process_uptime_seconds`. Alert on `payments_outbox_pending{state="dead"} > 0`, `payments_orphan_intents > 0`, `payments_disputes_due_soon > 0` and `payments_webhook_last_received_seconds > 3600` while `payments_total{status="pending"}` grows.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The SQLite file at `DB_PATH` (atc-backup can copy it). After a restore, run `POST /v1/reconciliation` with `repair` over the time since the backup: it brings back payments the backup does not know and syncs the ones that changed; ledger entries are unique per Stripe object, so replays cannot double-count.

## License

MIT, see [LICENSE](LICENSE).
