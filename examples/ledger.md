# Ledger

Every money movement is one entry: `charge` (positive, the amount Stripe received: the captured amount of a manual capture) when a payment succeeds, `refund` (negative) when a refund succeeds, `refund_reversal` (positive) when a settled refund later fails at the bank, `dispute` (negative) when Stripe withdraws the funds of a disputed payment (`charge.dispute.funds_withdrawn`), `dispute_reversal` (positive) when it reinstates them after a won dispute (`charge.dispute.funds_reinstated`). Entries are unique per Stripe object and kind and cannot be changed or deleted (database triggers refuse it).

```bash
pay "$PAY/v1/ledger?limit=50"
```

```json
{ "items": [
  { "seq": 2, "paymentId": "pay_…", "kind": "refund", "amount": -500, "currency": "eur", "ref": "re_…", "at": "2026-10-14T10:20:00.000Z" },
  { "seq": 1, "paymentId": "pay_…", "kind": "charge", "amount": 2500, "currency": "eur", "ref": "pi_…", "at": "2026-10-14T10:05:00.000Z" } ],
  "balance": [{ "currency": "eur", "charged": 2500, "refunded": 500, "disputed": 0, "net": 2000, "entries": 2 }], "nextCursor": null }
```

`balance.refunded` is settled refunds net of reversals, `disputed` withdrawn funds net of reinstatements, `net` the sum of every entry (`payments_ledger_net{currency}` on `/metrics`).

The ledger records what Stripe reported about payments; Stripe fees and payouts are not part of it. [Payouts and balance](payouts-and-balance.md) puts the provider's balance next to this net.
