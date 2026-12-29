# Operations

```bash
curl -s $PAY/health   # {"status":"ok"}
curl -s $PAY/ready    # {"status":"ok","provider":"stripe","webhooks":"enabled","webhookOut":"enabled"}
pay $PAY/v1/stats
```

```json
{ "provider": "stripe", "webhooks": "enabled", "webhookOut": "enabled", "byStatus": { "succeeded": 40, "pending": 3, "partially_refunded": 1 },
  "volume24h": [{ "currency": "eur", "payments": 12, "amount": 31800 }], "balance": [{ "currency": "eur", "charged": 98000, "refunded": 1500, "net": 96500, "entries": 44 }],
  "outbox": { "pending": 0, "dead": 0 }, "currencies": ["usd", "eur", "gbp", "try"], "disputes": { "needs_response": 1 }, "customers": 12,
  "payouts": { "count": 31, "syncedAt": 1760436000000 }, "alerts": { "orphanIntents": 0, "disputesDueSoon": 1, "webhookLastReceivedAt": 1760435990000, "webhookLastReceivedSeconds": 10 } }
```

Metrics (`read` key): `payments_total{status}`, `payments_ledger_net{currency}`, `payments_outbox_pending{state}`, `payments_provider_enabled`, `payments_orphan_intents`, `payments_disputes_due_soon`, `payments_webhook_last_received_seconds`, `payments_payouts_synced_seconds`. Alert on `payments_outbox_pending{state="dead"} > 0` ([Dead events](dead-events.md)), `payments_orphan_intents > 0`, `payments_disputes_due_soon > 0`, and `payments_webhook_last_received_seconds > 3600` while payments are being created (see [Alerts](alerts.md)).

Background work besides the outbox: the alerts pass every minute (local queries only), the payout mirror every `PAYOUT_SYNC_MINUTES` (one Stripe call, first run 15 s after start, `0` turns it off).

Retention runs at start and hourly: idempotency keys after `IDEMPOTENCY_TTL_HOURS`, provider events, delivered and dead outbox rows and orphaned intents after `EVENT_RETENTION_DAYS`. Payments, refunds and the ledger are kept.

PM2: `pm2 start ecosystem.config.cjs` (one instance). Docker: `docker build -t atc-payments . && docker run -p 3019:3019 -v atc-payments-data:/data --env-file .env atc-payments`.
