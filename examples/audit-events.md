# Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set:

| Action | Actor | Target | Meta |
|---|---|---|---|
| `atc-payments.payment.create` | API key | payment | `amount`, `currency` |
| `atc-payments.payment.cancel` | API key | payment | – |
| `atc-payments.payment.sync` | API key | payment | `status` |
| `atc-payments.refund.create` | API key | refund | `payment`, `amount`, `status` |
| `atc-payments.payment.capture` | API key | payment | `amount`, `captured`, `status` |
| `atc-payments.payment.anonymize` | API key | payment | – |
| `atc-payments.payment.adopt` | API key that ran the reconciliation | payment | `provider`, `amount`, `currency`, `status` |
| `atc-payments.reconciliation.run` | API key | – | `repair`, `payouts` |
| `atc-payments.outbox.requeue` | API key | – | `seqs`, `all`, `requeued` |
| `atc-payments.customer.create` | API key | customer | – |
| `atc-payments.customer.anonymize` | API key | customer | `payments`, `remaining` |
| `atc-payments.setup_intent.create` | API key | customer | `setupIntent` |
| `atc-payments.payment_method.detach` | API key | customer | `paymentMethod` |
| `atc-payments.dispute.evidence` | API key | dispute | `fields`, `submit`, `status` |
| `atc-payments.dispute.accept` | API key | dispute | `status` |
| `atc-payments.payment.<status>` (`processing`, `succeeded`, `canceled`, `failed`) | `provider` `stripe` | payment | `event`, `eventId` |
| `atc-payments.refund.<status>` | `provider` `stripe` | refund | `payment`, `event`, `eventId` |
| `atc-payments.webhook.rejected` (outcome `denied`) | `provider` `stripe` | – | `reason`; with the caller's IP |

API routes record `success`, or `denied` on 403. Reads are not audited.

Forwarding is durable: events are stored in the service's own `audit_outbox` table before delivery and retried until the audit service accepts them, so a restart, an audit outage or a wrong `AUDIT_API_KEY` delays them but does not lose them (`audit_forward_pending`, `audit_forward_refused_status` on `/metrics`).
