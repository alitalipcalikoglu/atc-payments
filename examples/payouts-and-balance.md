# Payouts and balance

Two views of where the money went. Payouts are what Stripe sent to the bank account; the balance is what Stripe still holds, next to what the ledger says was taken.

## Payouts

The worker mirrors the newest 100 payouts every `PAYOUT_SYNC_MINUTES` (default 60; first run 15 s after start; `0` turns the mirror off). Re-reading the page keeps recent statuses fresh: a payout goes `pending` → `in_transit` → `paid` (or `failed`, `canceled`).

```bash
pay "$PAY/v1/payouts?limit=50"
```

```json
{ "items": [ { "id": "po_…", "amount": 182340, "currency": "eur", "status": "paid", "type": "bank_account", "method": "standard", "description": "STRIPE PAYOUT", "arrivalDate": "2026-10-16T00:00:00.000Z", "createdAt": "2026-10-14T03:00:00.000Z", "syncedAt": "2026-10-14T10:00:00.000Z" } ],
  "syncedAt": "2026-10-14T10:00:00.000Z", "nextCursor": "eyJhdCI6MTc2MDM0MjQwMDAwMCwiaWQiOiJwb18i…" }
```

`syncedAt` is null until the first sync; `payments_payouts_synced_seconds` on `/metrics` is the same fact for alerting (−1 before the first sync).

## Balance

```bash
pay $PAY/v1/balance
```

```json
{ "checkedAt": "2026-10-14T10:05:00.000Z",
  "currencies": [ { "currency": "eur", "provider": { "available": 7700, "pending": 2000, "total": 9700 }, "ledgerNet": 10000, "delta": -300 } ] }
```

Live: one Stripe call per request. `ledgerNet` is the sum of every ledger entry in that currency (charges, refunds, reversals, dispute funds); `delta` = provider total − ledger net. A negative delta of a few percent is Stripe's fees; a large negative delta is payouts already made (the ledger never subtracts payouts); a positive delta is money at Stripe the ledger does not know about (charges made outside this service, a reversed dispute not yet mirrored). The number is a prompt to look, not a reconciliation by itself.

## Reconcile with payouts

```bash
pay -X POST $PAY/v1/reconciliation -d '{"from":"2026-10-01T00:00:00Z","to":"2026-10-15T00:00:00Z","payouts":true}'
```

The usual payment comparison, plus `payouts: { synced, balance }`: the mirror is refreshed and the balance report included in the same answer. Without `payouts`, the field is `null`. (The service has no separate CLI; the console's **Reconcile** dialog and this route are the two ways to run it.)

## Pitfalls

- Payouts and the balance need the Stripe key to allow reading them: a restricted key must include Payouts and Balance read access, or the calls answer `422 PROVIDER_REJECTED`.
- The mirror reads one page of 100: a payout older than the 100 newest whose status changes afterwards is not refreshed. With daily payouts that is three months.
- Multi-currency accounts list one `currencies` entry per currency; a currency with ledger entries but no provider balance shows `provider.total: 0`.
