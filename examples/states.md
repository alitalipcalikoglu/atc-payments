# Payment states

```
pending ──► processing ──► succeeded ──► partially_refunded ──► refunded
  │  ▲          │     ▲         └──────────────────────────────────▲
  │  └──────────┘     │ (payment failed: back to pending, lastError set)
  ├──► requires_capture ──► canceled   (manual capture; Stripe expires an uncaptured authorisation after 7 days)
  └──► canceled ◄── processing
```

| Stripe status | Status here |
|---|---|
| `requires_payment_method`, `requires_confirmation`, `requires_action` | `pending` |
| `processing` | `processing` |
| `requires_capture` | `requires_capture` (only with `capture: manual`) |
| `succeeded` | `succeeded` (then refund states) |
| `canceled` | `canceled` |

Moves come from webhooks, `POST …/sync`, `POST …/capture`, `POST …/cancel` and refunds. A move the table does not allow is refused and recorded as `ignored` (for example a late `processing` event after `succeeded`), so out-of-order deliveries cannot move a payment backwards. Between `pending` and `processing`, where both directions are allowed, Stripe's event time decides: an event older than the state already applied is `ignored`. `canceled` is final.

One exception moves a paid payment back, and only through refund rows, never through a provider status: a refund Stripe reports as **failed after it succeeded** is reversed, and the payment is derived again from the refunds that still stand (`refunded` → `partially_refunded` or `succeeded`; see [Refunds](refunds.md)). `refunded` is therefore final unless the bank hands money back.
