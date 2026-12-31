# Dead events

An event for atc-webhook-out that failed `OUTBOX_MAX_ATTEMPTS` times (20 by default, about two hours) is *dead*: it is not retried by itself and holds nothing up. `payments_outbox_pending{state="dead"}`, `outbox.dead` in `/v1/stats` and one `ops.payments.outbox_dead` event say so.

## See them

```bash
pay "$PAY/v1/outbox/dead?limit=50"
```

```json
{ "items": [ { "seq": 17, "type": "payment.succeeded", "subject": "pay_…", "data": { "id": "pay_…", "status": "succeeded", "…": "…" }, "attempts": 20,
  "lastError": "atc-webhook-out responded 503", "createdAt": "2026-10-16T09:00:00.000Z", "deadAt": "2026-10-16T11:10:00.000Z" } ], "nextCursor": null }
```

Newest first; `subject` is the payment the event is about. A `read` key is enough.

## Send them again

Fix the cause first (`lastError`), then, with a `write` key:

```bash
pay -X POST $PAY/v1/outbox/dead/requeue -d '{"seqs":[17,18]}'   # { "requeued": 2 }
pay -X POST $PAY/v1/outbox/dead/requeue -d '{"all":true}'       # { "requeued": 5 }
```

Each gets a new set of attempts and goes out with the next pass, in `seq` order. A `seq` that is not dead is skipped, so repeating the call is harmless. The call is audited as `atc-payments.outbox.requeue`.

## Pitfalls

- Send either `seqs` (at most 500) or `all: true`; anything else is `400 VALIDATION_FAILED`.
- The idempotency key towards atc-webhook-out stays the same (`atc-payments:<event id>`), so an event it had accepted after all is not fanned out twice.
- Later events of the same payment may have been delivered while this one was dead: a consumer can now see `payment.created` after `payment.succeeded`. Read the payment (`GET /v1/payments/:id`) when the order matters.
- Dead events are deleted `EVENT_RETENTION_DAYS` (30) after their last attempt.
