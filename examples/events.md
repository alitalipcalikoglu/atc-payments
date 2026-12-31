# Events to atc-webhook-out

With `WEBHOOK_OUT_URL` and `WEBHOOK_OUT_API_KEY` (a `publish` key), every change is published as an atc-webhook-out event:

| Type | When |
|---|---|
| `payment.created` | Created |
| `payment.failed` | A payment attempt failed (back to pending). One per attempt, also when two fail with the same message |
| `payment.processing`, `payment.requires_capture`, `payment.succeeded`, `payment.canceled` | Status moved. `payment.canceled` carries `cancellationReason` (`automatic` = an authorisation nobody captured within seven days) |
| `payment.disputed` | Stripe sent a `charge.dispute.*` event for the payment; data has `id` and `dispute` (`id`, `status`, `reason`, `amount`, `currency`, `event`). The payment's state does not change |
| `payment.refunded` | Fully refunded |
| `refund.succeeded`, `refund.failed`, `refund.canceled` | A refund settled. `refund.failed` with `reversed: true` means a refund that had succeeded failed later and was reversed; a `payment.<status>` event follows with the restored amounts |
| `dispute.evidence_due` | An open dispute's evidence is due within `DISPUTE_WARN_HOURS` (once per dispute); data has `dispute` (`id`, `status`, `reason`, `amount`, `currency`, `evidenceDueBy`) and `payment.id` |
| `payment.orphaned` | Stripe holds or took money on an intent of this service that has no payment here for five minutes (once per intent); data has `providerId`, `paymentId`, `status`, `amount`, `currency`, `createdAt`. See [Alerts](alerts.md) |
| `webhook.silent` | Payments were created in the last `WEBHOOK_SILENCE_MINUTES` but no Stripe webhook arrived (once per silence); data has `lastWebhookAt`, `paymentsCreated`, `silenceMinutes` |

```json
{ "type": "payment.succeeded", "data": { "id": "pay_…", "status": "succeeded", "amount": 2500, "currency": "eur", "amountRefunded": 0, "amountCaptured": 2500, "captureMethod": "automatic", "customerId": null, "metadata": { "order": "1042" }, "providerId": "pi_…" }, "idempotencyKey": "atc-payments:0b6c1f1e-5a0e-4c0e-9d53-3f0f7f6f2a11" }
```

Events are written to an outbox in the same transaction as the change and delivered every `OUTBOX_MS` (2 s), with exponential backoff on failure (1 s doubling, at most 10 min) up to `OUTBOX_MAX_ATTEMPTS`. Order is kept per payment: `payment.succeeded` is never sent before that payment's `payment.created`, because the later events of a payment wait while an earlier one is being retried. Other payments go on. A dead event, past `OUTBOX_MAX_ATTEMPTS`, blocks nothing; it can be listed and requeued ([Dead events](dead-events.md)). The idempotency key (`atc-payments:` plus a random id stored with the event, so a restored database never repeats a key) makes a repeated delivery a no-op in atc-webhook-out. `/v1/stats` shows `outbox.pending` and `outbox.dead`.

Without atc-webhook-out configured, nothing is queued.

## Operational event

| Event | When | Data |
|---|---|---|
| `ops.payments.outbox_dead` | An outbox event failed its last attempt (`OUTBOX_MAX_ATTEMPTS`) and will not be retried | `source`, `seq`, `type`, `attempts`, `error` |
| `ops.payments.dispute_due` | Same moment as `dispute.evidence_due` | `source`, `subject` (the dispute's id), `evidenceDueBy`, `dispute`, `payment` |
| `ops.payments.orphan_intent` | Same moment as `payment.orphaned` | `source`, `subject` (the `providerId`), `providerId`, `paymentId`, `status`, `amount`, `currency`, `createdAt` |
| `ops.payments.webhook_silent` | Same moment as `webhook.silent` | `source`, `lastWebhookAt`, `paymentsCreated`, `silenceMinutes` |

The outbox itself is durable; this alert is not: it goes through an in-memory publisher that may itself fail when atc-webhook-out is the thing that is down. The durable signal is `payments_outbox_pending{state="dead"}` on `/metrics` and `outbox.dead` in `/v1/stats`; alert on those too. A dead event stays listed for `EVENT_RETENTION_DAYS` and is not retried automatically; see [Dead events](dead-events.md).
