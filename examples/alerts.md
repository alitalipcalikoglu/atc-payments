# Alerts

Three things an operator must not learn too late: a dispute whose evidence deadline is close, a Stripe webhook endpoint that stopped delivering, and money Stripe took that this service has no payment for. All are checked every minute by the service itself and reach you three ways: an outbox event for atc-webhook-out, an `ops.*` event to the alert hub (atc-status, which e-mails and lists it) and a metric.

## Dispute evidence due

A chargeback gives a few days to answer. When an open dispute (`needs_response`, `warning_needs_response`) has `evidenceDueBy` within `DISPUTE_WARN_HOURS` (default 72), once per dispute:

| Channel | What |
|---|---|
| outbox | `dispute.evidence_due` with `dispute` (`id`, `status`, `reason`, `amount`, `currency`, `evidenceDueBy`) and `payment.id` |
| ops | `ops.payments.dispute_due`, same data, with the dispute's id as `subject` and `evidenceDueBy` at the top |
| metric | `payments_disputes_due_soon` = open disputes inside the window (a count, not once) |

The dispute itself shows it: `GET /v1/disputes?open=true` answers `dueSoon: true` and `dueWarnedAt`; the console's **Disputes** page shows a *due soon* badge. Submitting the evidence or accepting the dispute takes it out of the window (`dueSoon` false, metric down). A dispute that arrives already inside the window is warned about on the next pass.

## Silent webhook endpoint

Payments only move when Stripe's webhooks arrive. If the endpoint URL, the gateway route or the signing secret breaks, payments pile up in `pending` while customers have paid. When payments were created in the last `WEBHOOK_SILENCE_MINUTES` (default 60) and no provider webhook was recorded in that time (and `STRIPE_WEBHOOK_SECRET` is set, so webhooks are expected), once per silence:

| Channel | What |
|---|---|
| outbox | `webhook.silent` with `lastWebhookAt` (null when none ever), `paymentsCreated`, `silenceMinutes` |
| ops | `ops.payments.webhook_silent`, same data |
| metric | `payments_webhook_last_received_seconds` (seconds since the last webhook; −1 before the first) |

The next webhook re-arms the alert, so a second outage alerts again. A quiet shop (no payments created) never alerts, however long the silence; a `pending` payment that never moves is the other symptom, `POST …/sync` is the repair.

## Money without a payment

If the service stops between Stripe's answer and its own write, the payment row is missing. Usually the caller retries with the same `Idempotency-Key` and gets it. If nobody retries and the customer pays (or an off-session charge had already gone through), Stripe holds money nobody here knows about: an *orphan*. Its webhooks are recorded as `unknown` in `/v1/provider-events`, and when it still has no payment five minutes after it was first seen, once per intent:

| Channel | What |
|---|---|
| outbox | `payment.orphaned` with `providerId`, `paymentId` (the id its metadata names), `status`, `amount`, `currency`, `createdAt` |
| ops | `ops.payments.orphan_intent`, same data, with the `providerId` as `subject` |
| metric | `payments_orphan_intents` |

Repair it with a reconciliation over that time ([Finding and cleaning up payments](search-anonymize-reconcile.md#reconcile-with-stripe)): `"repair": true` creates the payment from what Stripe has. Only intents carrying this service's metadata count, and only once they hold or moved money (`processing`, `requires_capture`, `succeeded`); an unpaid intent without a row is harmless.

```promql
payments_orphan_intents > 0
payments_webhook_last_received_seconds > 3600 and increase(payments_total{status="pending"}[1h]) > 0
payments_disputes_due_soon > 0
```

## Pitfalls

- atc-status raises one alert per type and `subject`: two disputes are two alerts and two mails, the same dispute again only a count.
- All alerts are once-per-condition on purpose; the metrics are the continuous signal. Page on the metrics, use the events to notify people.
- The `ops.*` path is best effort (in-memory publisher); the outbox event is durable and ordered with the payment events.
- Retention (`EVENT_RETENTION_DAYS`) removes old provider events; after a long quiet period `lastWebhookAt` can be null again. That is still "no webhook in the window", which is what the alert asks.
