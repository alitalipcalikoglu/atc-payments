/**
 * Shared JSDoc typedefs for the payments service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 */

/**
 * @typedef {object} StripeSettings
 * @property {string|null} secretKey      null = provider disabled.
 * @property {string|null} webhookSecret  null = webhook endpoint disabled.
 * @property {string} apiUrl
 * @property {number} timeoutMs
 * @property {number} toleranceSec        Accepted age of a webhook signature timestamp.
 */

/**
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {{ url: string, apiKey: string }|null} audit
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string|undefined} dbBackupDir
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {StripeSettings} stripe
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ currencies: string[], minAmount: number, maxAmount: number, idempotencyHours: number, eventRetentionDays: number, outboxMs: number, outboxMaxAttempts: number }} limits
 * @property {{ disputeWarnHours: number, webhookSilenceMinutes: number, payoutSyncMinutes: number }} alerts  `DISPUTE_WARN_HOURS`, `WEBHOOK_SILENCE_MINUTES`, `PAYOUT_SYNC_MINUTES` (0 = no payout sync).
 */

/** @typedef {'pending'|'processing'|'requires_capture'|'succeeded'|'canceled'|'partially_refunded'|'refunded'} PaymentStatus */
/** @typedef {'pending'|'succeeded'|'failed'|'canceled'} RefundStatus */

/**
 * @typedef {object} PaymentRow
 * @property {string} id
 * @property {string} provider_id      Stripe PaymentIntent id.
 * @property {PaymentStatus} status
 * @property {string|null} provider_status
 * @property {number} amount           Minor units.
 * @property {string} currency
 * @property {number} amount_refunded
 * @property {string} description
 * @property {string|null} customer_email
 * @property {string} metadata         JSON object.
 * @property {string|null} last_error
 * @property {'automatic'|'manual'} capture_method
 * @property {number|null} amount_captured  What Stripe captured (set when the payment succeeds); less than `amount` after a partial manual capture.
 * @property {string|null} customer_id      Saved customer the payment was charged to (off-session).
 * @property {string|null} payment_method_id Stripe PaymentMethod used off-session.
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 * @property {number|null} [anonymized_at]  When the personal data was removed.
 */

/**
 * @typedef {object} CustomerRow
 * @property {string} id
 * @property {string} provider_id      Stripe Customer id (cus_…).
 * @property {string|null} email
 * @property {string|null} name
 * @property {string} metadata         JSON object.
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 * @property {number|null} [anonymized_at]
 */

/**
 * @typedef {object} PayoutRow
 * @property {string} id               Stripe payout id (po_…).
 * @property {number} amount
 * @property {string} currency
 * @property {string} status           Stripe status (pending, in_transit, paid, failed, canceled).
 * @property {string|null} type
 * @property {string|null} method
 * @property {string|null} description
 * @property {number|null} arrival_date
 * @property {number} provider_created
 * @property {number} synced_at
 */

/**
 * @typedef {object} DisputeRow
 * @property {string} id               Stripe dispute id (dp_…).
 * @property {string} payment_id
 * @property {number} amount
 * @property {string} currency
 * @property {string} reason           Stripe reason (fraudulent, product_not_received, …).
 * @property {string} status           Stripe status (needs_response, under_review, won, lost, …).
 * @property {number} status_at        When Stripe last changed it (event time); an older event is ignored.
 * @property {number|null} evidence_due_by
 * @property {string} evidence         JSON of the text evidence last sent.
 * @property {number|null} submitted_at
 * @property {string|null} submitted_by
 * @property {number|null} due_warned_at  When the `dispute.evidence_due` warning was queued (once per dispute).
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} RefundRow
 * @property {string} id
 * @property {string} payment_id
 * @property {string} provider_id
 * @property {RefundStatus} status
 * @property {number} amount
 * @property {string|null} reason
 * @property {string|null} failure_reason
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * What a refund was first asked with, under its derived id.
 * @typedef {{ id: string, kind: 'payment'|'customer'|'refund'|'setup', request_hash: string|null, amount: number|null, created_by: string, first_sent_at: number, last_sent_at: number }} ProviderRequestRow
 */

/**
 * A PaymentIntent with this service's metadata and money on it, but no payment row.
 * @typedef {object} OrphanRow
 * @property {string} provider_id
 * @property {string} payment_id       The id its metadata names.
 * @property {string} status           Stripe status.
 * @property {number} amount
 * @property {string} currency
 * @property {number} provider_created
 * @property {number} sightings        Webhooks and listings that named it.
 * @property {number} first_seen_at
 * @property {number} last_seen_at
 * @property {number|null} alerted_at
 */

/**
 * @typedef {object} OutboxRow
 * @property {number} seq
 * @property {string} type
 * @property {string|null} subject     Payment the event is about.
 * @property {string} data             JSON.
 * @property {number} created_at
 * @property {number} attempts
 * @property {number} next_at
 * @property {number|null} sent_at
 * @property {number|null} dead_at     When the last attempt failed.
 * @property {string|null} last_error
 */

/**
 * @typedef {object} LedgerRow
 * @property {number} seq
 * @property {string} payment_id
 * @property {'charge'|'refund'|'refund_reversal'|'dispute'|'dispute_reversal'} kind
 * @property {number} amount           Signed minor units: charges and reversals positive, refunds and withdrawn dispute funds negative.
 * @property {string} currency
 * @property {string} ref              Provider object id (PaymentIntent or Refund).
 * @property {number} at
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
