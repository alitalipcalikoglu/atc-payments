# Finding and cleaning up payments

## Find one

```bash
pay "$PAYMENTS/v1/payments?email=ada@example.com"
pay "$PAYMENTS/v1/payments?metaKey=order&metaValue=A-1042"
pay "$PAYMENTS/v1/payments?currency=eur&minAmount=10000&from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00Z&status=succeeded"
```

All filters combine. `email` matches exactly, ignoring case. `metaKey` and `metaValue` match a metadata value you stored at creation (an order number). `from` is inclusive, `to` exclusive; amounts are minor units.

## Remove the person from a payment

```bash
pay -X POST $PAYMENTS/v1/payments/$ID/anonymize
```

Customer e-mail, description and metadata are cleared here and at Stripe (receipt e-mail, description, metadata keys). So are the copies this service keeps: evidence of the payment's disputes, stored idempotency answers and the metadata in outbox events. `anonymizedAt` says when. Amount, currency, status, refunds and the ledger stay: the books must still add up. Stripe is called first; if it fails (`502`) nothing changes and you can retry. Irreversible. Stripe may keep the card holder's data on its side under its own retention rules, dispute evidence already sent to it stays there, and copies already delivered to webhook-out subscribers or to the audit log are not rewritten.

## Remove the person from a customer

```bash
pay -X POST $PAYMENTS/v1/customers/cst_mv8…/anonymize
# { "customer": { "id": "cst_mv8…", "email": null, "name": null, "metadata": {}, "anonymizedAt": "…", … }, "paymentMethodsDetached": 1, "paymentsAnonymized": 14, "remaining": 0 }
```

E-mail, name and metadata go here and at Stripe, the saved methods are detached, and every payment of the customer is anonymized as above, including intents at Stripe that never got a payment here (counted in `paymentsAnonymized`). A charge that is running at that moment is anonymized as soon as it is recorded. A call works for at most 25 s: while `remaining` is above 0, or after a `502`, call again and it goes on where it stopped. The customer cannot be charged or given a payment method afterwards (`409 INVALID_STATE`). Payments made with the same e-mail but without `customerId` are not part of the customer; find them with `?email=` and anonymize them one by one.

## Reconcile with Stripe

```bash
pay -X POST $PAYMENTS/v1/reconciliation -d '{ "from": "2026-10-01T00:00:00Z", "to": "2026-10-08T00:00:00Z" }'
```

```json
{ "checked": 118, "truncated": false, "nextFrom": null, "repaired": 0, "provider": { "listed": 119, "truncated": false }, "errors": [], "payouts": null,
  "orphans": [ { "providerId": "pi_...", "paymentId": "pay_...", "status": "succeeded", "amount": 2500, "currency": "eur", "createdAt": "2026-10-03T10:12:00.000Z", "adopted": false } ],
  "mismatches": [ { "id": "pay_...", "local": { "status": "pending", "amountRefunded": 0 }, "provider": { "status": "succeeded", "amountRefunded": 0 } } ] }
```

Every payment created in the window (at most 200, oldest first; `truncated` says the window was cut and `nextFrom` is the `from` for the next call) is read from Stripe and compared on status and refunded amount. A refund that Stripe settled before the payment itself reached `succeeded` (webhooks out of order) is caught up by `repair`/`sync` from the refund rows. A mismatch means a webhook was lost. `"repair": true` syncs each differing payment as soon as it is found (same as `POST /v1/payments/:id/sync`). Run it after an outage of this service or of the webhook route.

It looks from Stripe's side too: `provider.listed` intents were read (at most 2 000, newest first; `provider.truncated` means use a smaller window), and those of this service that hold or moved money, are older than five minutes and have no payment here are `orphans` ([why that happens](alerts.md#money-without-a-payment)). With `repair` each is adopted: a payment with `createdBy: "stripe"`, the id its metadata names, and the amount, metadata, status and refunds Stripe has, with its ledger entries and events. The caller's late retry with the same `Idempotency-Key` then finds it.

The whole request ends within 25 s, repairs and payouts included. One failing step does not lose the report: `errors` lists `step` (`provider`, `adopt`, `check`, `repair`, `payouts`), `id`, `code` and `message`. After three payments in a row that Stripe did not answer for, it stops, and `nextFrom` points at the first of them. `502 PROVIDER_ERROR` means nothing worked at all.

## Disputes

A `charge.dispute.created` (or `.updated`, `.closed`) webhook is recorded and announced as `payment.disputed` through the outbox and audited as `atc-payments.payment.disputed`. The payment's state does not change. The dispute itself is kept and answered through this service; see [disputes.md](disputes.md). Subscribe to `payment.disputed` (and have atc-status turn it into an alert if you want people to be told).

Pitfalls:
- Enable the dispute events on the Stripe webhook endpoint, otherwise nothing arrives.
- Reconciliation reads Stripe twice per payment; follow `nextFrom` until `truncated` is false.
- Give each instance of this service its own Stripe account. Two on one account would report, and adopt, each other's payments.
