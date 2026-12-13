# Manual capture

Authorise now, take the money later: a hotel hold, an order that ships in parts, a marketplace that charges when the seller confirms. The card is checked and the amount reserved at once; nothing moves until you capture.

## Authorise

```bash
pay -X POST $PAY/v1/payments -H 'Idempotency-Key: order-2048' -d '{"amount":5000,"currency":"eur","capture":"manual","metadata":{"order":"2048"}}'
```

The answer is the usual `{ payment, clientSecret }` with `payment.captureMethod: "manual"`. The browser confirms with `clientSecret` as always; when the authorisation is in place Stripe sends `payment_intent.amount_capturable_updated` and the payment becomes:

```json
{ "status": "requires_capture", "amount": 5000, "amountCaptured": null, "provider": { "status": "requires_capture" } }
```

Off-session with a saved method ([Saved customers](customers.md)) the same `capture: "manual"` answers `requires_capture` directly.

## Capture

```bash
pay -X POST $PAY/v1/payments/pay_…/capture -H 'Idempotency-Key: order-2048-capture'            # everything authorised
pay -X POST $PAY/v1/payments/pay_…/capture -H 'Idempotency-Key: order-2048-capture' -d '{"amount":3000}'   # part; the rest is released
```

```json
{ "payment": { "status": "succeeded", "amount": 5000, "amountCaptured": 3000, "amountRefunded": 0, "...": "..." },
  "ledger": [{ "kind": "charge", "amount": 3000, "...": "..." }], "refundable": 3000 }
```

One capture per payment (Stripe does not allow several); `amount` must be between 1 and the authorised amount, else `400 INVALID_ARGUMENT`. The ledger `charge` and everything downstream (refundable amount, `payments_ledger_net`) use the captured amount; `amount` keeps what was authorised. The `Idempotency-Key` is required and works like the one on create: a retry after a lost answer replays, and Stripe gets a derived key so the capture cannot run twice.

A second capture, or a capture of a payment that is not `requires_capture`, is `409 INVALID_STATE`.

## Expiry and cancel

Stripe releases an authorisation nobody captured within seven days: `payment_intent.canceled` arrives with `cancellation_reason: "automatic"`, the payment becomes `canceled` and the outbox event `payment.canceled` carries `cancellationReason: "automatic"`. Capture it before that, or cancel it yourself to release the hold sooner:

```bash
pay -X POST $PAY/v1/payments/pay_…/cancel
```

`requires_capture` is cancellable like `pending` and `processing`. The console's payment page shows a **Capture** action (with the amount) while a payment waits, and the status filter has `requires_capture`.

## Pitfalls

- Partial capture is final: the released part cannot be captured later. Capture the full amount and refund the difference if you may need it.
- A late `payment_intent.succeeded` webhook after the capture is a duplicate of what the capture call already applied; it is recorded as `ignored`.
- Reconciliation compares the captured amount with Stripe's `amount_received`, so a partial capture is not a mismatch.
