# payments examples

Scenario-driven walkthroughs of every feature. Requests to `/v1/*` (except the webhook) need `Authorization: Bearer <secret>` from `PAYMENTS_API_KEYS`. Base URL below is `http://localhost:3019`.

| Example | Shows |
|---|---|
| [Taking a payment](payments.md) | Create on the server, confirm in the browser, learn the outcome |
| [Idempotency keys](idempotency.md) | Safe retries, replays, mismatches, keys in progress |
| [Stripe webhooks](webhooks.md) | Endpoint setup, signatures, duplicates, the gateway route |
| [Payment states](states.md) | The state machine and what moves a payment |
| [Refunds](refunds.md) | Full and partial refunds, pending refunds, refunds made in the dashboard, a settled refund that fails later |
| [Manual capture](manual-capture.md) | Authorise now, capture all or part later, the seven-day expiry |
| [Saved customers](customers.md) | Customers, setup intents, saved methods, off-session charges, detaching |
| [Cancel and sync](cancel-and-sync.md) | Cancelling unpaid payments, catching up after missed webhooks |
| [Finding and cleaning up payments](search-anonymize-reconcile.md) | Filters, anonymizing a payment or a customer, reconciliation against Stripe, orphaned intents, disputes |
| [Disputes](disputes.md) | Chargebacks from webhooks, deadlines, sending evidence, accepting a dispute |
| [Ledger](ledger.md) | Charges, refunds, reversals and dispute funds as entries, balances per currency |
| [Payouts and balance](payouts-and-balance.md) | Mirrored payouts, provider balance versus ledger, reconciliation with `payouts` |
| [Alerts](alerts.md) | Evidence deadlines, a silent webhook endpoint, money at Stripe without a payment, the metrics behind them |
| [Events to atc-webhook-out](events.md) | payment.*, refund.*, dispute and alert events, the outbox, retries |
| [Dead events](dead-events.md) | Events that used up their attempts: list, requeue, retention |
| [Testing without Stripe](testing.md) | The local fake provider, test keys, the provider switched off |
| [API keys and roles](keys-and-roles.md) | read and write |
| [Operations](operations.md) | Health, readiness, metrics, stats, retention, PM2, Docker |
| [Audit events](audit-events.md) | Which actions are forwarded to the audit service |

```bash
export PAY=http://localhost:3019
export KEY=<a write secret>
alias pay='curl -s -H "Authorization: Bearer $KEY" -H "Content-Type: application/json"'
```
