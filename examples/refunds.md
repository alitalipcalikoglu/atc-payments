# Refunds

Only `succeeded` or `partially_refunded` payments.

```bash
pay -X POST $PAY/v1/payments/pay_mv8abcde0123456789abcdef/refunds -H 'Idempotency-Key: order-1042-refund-1' -d '{"amount":500,"reason":"requested_by_customer"}'
```

```json
{ "refund": { "id": "rf_…", "paymentId": "pay_…", "status": "succeeded", "amount": 500, "reason": "requested_by_customer", "providerId": "re_…", "createdBy": "shop", "...": "..." },
  "payment": { "status": "partially_refunded", "amountRefunded": 500, "...": "..." } }
```

Without `amount`, everything still refundable is refunded. `GET /v1/payments/:id` shows `refundable`: the paid amount (`amountCaptured`, which is less than `amount` after a partial manual capture) minus succeeded refunds minus pending ones. Asking for more answers `409 AMOUNT_EXCEEDS_REMAINING`.

A refund Stripe reports as `pending` holds its amount until a `refund.updated` webhook settles it as `succeeded` (ledger entry, payment refund state) or `failed` (amount free again, `refund.failed` event).

Refunds made in the Stripe dashboard arrive as `refund.*` webhooks and are recorded with `createdBy: "stripe"`.

Pitfalls:
- A refund Stripe reports as **failed after it succeeded** (the bank rejected it days later; `refund.failed` with `failure_reason`) is reversed: the refund row becomes `failed`, a `refund_reversal` ledger entry (positive, same `ref`) undoes the `refund` line, `amountRefunded` is derived again from the refunds that still stand and the payment moves back (`refunded` → `partially_refunded` or `succeeded`). The outbox gets `refund.failed` with `reversed: true` and a `payment.<status>` event; the audit service gets `atc-payments.refund.reversed`. A late `refund.updated(succeeded)` after that is ignored (failed is final), and a sync discovers the same thing from the refund list when the webhook never came. Nothing is deleted: the ledger shows `refund` and `refund_reversal` side by side.
