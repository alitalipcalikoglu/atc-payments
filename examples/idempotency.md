# Idempotency keys

Creates, captures and refunds need `Idempotency-Key` (8-255 characters of letters, digits, `._:-`). Use one key per business operation, for example `order-1042-pay`.

| Situation | Answer |
|---|---|
| First request | Runs; the answer is stored for `IDEMPOTENCY_TTL_HOURS` (24) |
| Same key, same body | The stored answer, header `Idempotent-Replayed: true` |
| Same key, another body | `409 IDEMPOTENCY_MISMATCH` |
| Same key while the first is still running | `409 IDEMPOTENCY_IN_PROGRESS` |
| No key | `400 IDEMPOTENCY_KEY_REQUIRED` |

Keys are per API key: two callers may use the same key independently.

What is stored: successes and deterministic refusals (validation, a declined card `402`, Stripe refusing `422`). Not stored: failures that say nothing about your request, all `502 PROVIDER_ERROR` (Stripe unreachable, 429, 5xx, or refusing this service's own key with 401 or 403); the key is released so you can retry with the same key.

Why retries never charge twice: Stripe receives `Idempotency-Key: atc-payments:<api key id>:<your key>`. If the first attempt reached Stripe but its answer was lost, the retry gets the same PaymentIntent back and the same payment id. Stripe refuses a reused key with other parameters, so everything in the request is fixed by your key: the payment, customer and refund ids are derived from it, and a refund of "all that is left" repeats the amount of the first attempt even when another refund happened in between.

A key names one object for good. After `IDEMPOTENCY_TTL_HOURS` the stored answer is gone, but the same request with the same key still answers the same payment, customer or refund (with its current state) instead of making a second one. That answer is only for whoever asked first: another caller behind the API key (`X-Actor`, `X-Access-Token`), or any difference in the body, is `409 IDEMPOTENCY_MISMATCH`, and so is every use of the key after the object was anonymized.

Stripe forgets a key after a day. When a create was cut off and its retry comes later than that, the service first reads Stripe's list of intents from that time: an intent it made is answered, not charged again, and a new one is made only when there certainly is none. While that is uncertain (Stripe does not answer, or the last attempt is only minutes old) the retry is `502 PROVIDER_ERROR` and nothing is charged. Refunds are looked up at Stripe before every refund. For a new payment use a new key.

```bash
for i in 1 2 3; do pay -X POST $PAY/v1/payments -H 'Idempotency-Key: order-1042-pay' -d '{"amount":2500,"currency":"eur"}' | jq -r .payment.id; done
# pay_mv8abcde0123456789abcdef (three times)
```
