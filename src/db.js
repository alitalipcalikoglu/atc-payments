import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE payments (
      id              TEXT PRIMARY KEY,
      provider_id     TEXT NOT NULL UNIQUE,
      status          TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'succeeded', 'canceled', 'partially_refunded', 'refunded')),
      provider_status TEXT,
      amount          INTEGER NOT NULL CHECK (amount > 0),
      currency        TEXT NOT NULL,
      amount_refunded INTEGER NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0 AND amount_refunded <= amount),
      description     TEXT NOT NULL DEFAULT '',
      customer_email  TEXT,
      metadata        TEXT NOT NULL DEFAULT '{}',
      last_error      TEXT,
      created_by      TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX payments_created ON payments (created_at DESC, id DESC);
    CREATE INDEX payments_status ON payments (status, created_at DESC);

    CREATE TABLE refunds (
      id             TEXT PRIMARY KEY,
      payment_id     TEXT NOT NULL REFERENCES payments(id),
      provider_id    TEXT NOT NULL UNIQUE,
      status         TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'canceled')),
      amount         INTEGER NOT NULL CHECK (amount > 0),
      reason         TEXT,
      failure_reason TEXT,
      created_by     TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX refunds_payment ON refunds (payment_id, created_at);

    -- Append-only money movements; one row per provider object and kind.
    CREATE TABLE ledger (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id TEXT NOT NULL REFERENCES payments(id),
      kind       TEXT NOT NULL CHECK (kind IN ('charge', 'refund')),
      amount     INTEGER NOT NULL,
      currency   TEXT NOT NULL,
      ref        TEXT NOT NULL,
      at         INTEGER NOT NULL,
      UNIQUE (kind, ref)
    );
    CREATE INDEX ledger_payment ON ledger (payment_id, seq);
    CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
    CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

    -- Client idempotency keys, per API key and operation.
    CREATE TABLE idempotency (
      key_id       TEXT NOT NULL,
      idem_key     TEXT NOT NULL,
      scope        TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      state        TEXT NOT NULL CHECK (state IN ('in_progress', 'done')),
      status_code  INTEGER,
      response     TEXT,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (key_id, idem_key)
    );
    CREATE INDEX idempotency_created ON idempotency (created_at);

    -- Every provider webhook event seen, by its id (replays are ignored).
    CREATE TABLE provider_events (
      id          TEXT PRIMARY KEY,
      type        TEXT NOT NULL,
      payment_id  TEXT,
      outcome     TEXT NOT NULL CHECK (outcome IN ('applied', 'ignored', 'unknown')),
      detail      TEXT,
      received_at INTEGER NOT NULL
    );
    CREATE INDEX provider_events_received ON provider_events (received_at DESC);

    -- Events for atc-webhook-out, written in the same transaction as the change they describe.
    CREATE TABLE outbox (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      type       TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      next_at    INTEGER NOT NULL,
      sent_at    INTEGER,
      last_error TEXT
    );
    CREATE INDEX outbox_due ON outbox (sent_at, next_at);

    -- Audit events for the audit service: written first, delivered later (src/audit/durable-audit.js).
    CREATE TABLE audit_outbox (
      id      TEXT PRIMARY KEY,
      at      INTEGER NOT NULL,
      payload TEXT NOT NULL,
      sent_at INTEGER
    );
    CREATE INDEX audit_outbox_pending ON audit_outbox (at) WHERE sent_at IS NULL;
    
    `,
    `
    -- Disputes (chargebacks) mirrored from charge.dispute.* webhooks; evidence and acceptance go to Stripe.
    CREATE TABLE disputes (
      id                 TEXT PRIMARY KEY,
      payment_id         TEXT NOT NULL REFERENCES payments(id),
      amount             INTEGER NOT NULL,
      currency           TEXT NOT NULL,
      reason             TEXT NOT NULL,
      status             TEXT NOT NULL,
      evidence_due_by    INTEGER,
      evidence           TEXT NOT NULL DEFAULT '{}',
      submitted_at       INTEGER,
      submitted_by       TEXT,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL
    );
    CREATE INDEX disputes_status ON disputes (status, evidence_due_by);
    CREATE INDEX disputes_payment ON disputes (payment_id);
    `,
    `
    -- Disputes move money too: 'dispute' (negative) when Stripe withdraws the funds, 'dispute_reversal'
    -- (positive) when they are reinstated. SQLite cannot widen a CHECK in place, so the table is rebuilt
    -- with its rows, sequence, index and append-only triggers.
    CREATE TABLE ledger_v2 (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id TEXT NOT NULL REFERENCES payments(id),
      kind       TEXT NOT NULL CHECK (kind IN ('charge', 'refund', 'dispute', 'dispute_reversal')),
      amount     INTEGER NOT NULL,
      currency   TEXT NOT NULL,
      ref        TEXT NOT NULL,
      at         INTEGER NOT NULL,
      UNIQUE (kind, ref)
    );
    INSERT INTO ledger_v2 (seq, payment_id, kind, amount, currency, ref, at) SELECT seq, payment_id, kind, amount, currency, ref, at FROM ledger;
    DROP TABLE ledger;
    ALTER TABLE ledger_v2 RENAME TO ledger;
    CREATE INDEX ledger_payment ON ledger (payment_id, seq);
    CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
    CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
    `,
    `
    -- payments.status gains 'requires_capture' (manual capture) and ledger.kind gains 'refund_reversal'
    -- (a refund that failed after it was recorded as settled). SQLite cannot widen a CHECK in place, and
    -- both tables are parents of foreign keys, so the DROP + RENAME rebuild used for ledger_v2 would trip
    -- the implicit foreign-key delete inside the migration transaction. A CHECK lives in the schema text
    -- alone (nothing on disk changes), so the text is edited the way the SQLite ALTER TABLE documentation
    -- describes for such changes and the schema is reloaded; the ADD COLUMN statements that follow bump
    -- the schema cookie for every other connection. test/db.test.js proves both constraints afterwards.
    PRAGMA writable_schema = ON;
    UPDATE sqlite_schema SET sql = replace(sql, 'CHECK (status IN (''pending'', ''processing'', ''succeeded'', ''canceled'', ''partially_refunded'', ''refunded''))', 'CHECK (status IN (''pending'', ''processing'', ''requires_capture'', ''succeeded'', ''canceled'', ''partially_refunded'', ''refunded''))') WHERE type = 'table' AND name = 'payments';
    UPDATE sqlite_schema SET sql = replace(sql, 'CHECK (kind IN (''charge'', ''refund'', ''dispute'', ''dispute_reversal''))', 'CHECK (kind IN (''charge'', ''refund'', ''refund_reversal'', ''dispute'', ''dispute_reversal''))') WHERE type = 'table' AND name = 'ledger';
    PRAGMA writable_schema = RESET;

    -- Saved customers: a Stripe Customer per row; payment methods live at Stripe and are read live.
    CREATE TABLE customers (
      id          TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL UNIQUE,
      email       TEXT,
      name        TEXT,
      metadata    TEXT NOT NULL DEFAULT '{}',
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX customers_created ON customers (created_at DESC, id DESC);
    CREATE INDEX customers_email ON customers (email COLLATE NOCASE);

    ALTER TABLE payments ADD COLUMN capture_method TEXT NOT NULL DEFAULT 'automatic' CHECK (capture_method IN ('automatic', 'manual'));
    ALTER TABLE payments ADD COLUMN amount_captured INTEGER;
    ALTER TABLE payments ADD COLUMN customer_id TEXT REFERENCES customers(id);
    ALTER TABLE payments ADD COLUMN payment_method_id TEXT;
    CREATE INDEX payments_customer ON payments (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;

    -- The evidence-deadline warning is sent once per dispute.
    ALTER TABLE disputes ADD COLUMN due_warned_at INTEGER;

    -- Stripe payouts mirrored by the worker (PAYOUT_SYNC_MINUTES); the balance itself is read live.
    CREATE TABLE payouts (
      id               TEXT PRIMARY KEY,
      amount           INTEGER NOT NULL,
      currency         TEXT NOT NULL,
      status           TEXT NOT NULL,
      type             TEXT,
      method           TEXT,
      description      TEXT,
      arrival_date     INTEGER,
      provider_created INTEGER NOT NULL,
      synced_at        INTEGER NOT NULL
    );
    CREATE INDEX payouts_created ON payouts (provider_created DESC, id DESC);

    -- Small operational state: when payouts were last synced, when the webhook-silence alert last fired.
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `,
    `
    -- Outbox: events keep their order per subject (the payment they are about), not globally, and one
    -- that used up its attempts is marked dead: listed, requeued or pruned, never retried by itself.
    ALTER TABLE outbox ADD COLUMN subject TEXT;
    ALTER TABLE outbox ADD COLUMN dead_at INTEGER;
    UPDATE outbox SET subject = COALESCE(json_extract(data, '$.payment.id'), json_extract(data, '$.id'));
    CREATE INDEX outbox_subject ON outbox (subject, seq) WHERE sent_at IS NULL AND dead_at IS NULL;
    CREATE INDEX outbox_dead ON outbox (seq) WHERE dead_at IS NOT NULL;

    -- When the provider last changed the dispute: an older webhook arriving late changes nothing.
    ALTER TABLE disputes ADD COLUMN status_at INTEGER NOT NULL DEFAULT 0;

    ALTER TABLE payments ADD COLUMN anonymized_at INTEGER;
    ALTER TABLE customers ADD COLUMN anonymized_at INTEGER;

    -- The parameters a refund was first asked with, written before Stripe is called, so a retry under
    -- the same key sends exactly the same request.
    CREATE TABLE refund_attempts (
      id         TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL REFERENCES payments(id),
      amount     INTEGER NOT NULL,
      reason     TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- PaymentIntents that carry this service's metadata and move money but have no payment row
    -- (the service stopped between Stripe's answer and its own write).
    CREATE TABLE orphan_intents (
      provider_id      TEXT PRIMARY KEY,
      payment_id       TEXT NOT NULL,
      status           TEXT NOT NULL,
      amount           INTEGER NOT NULL,
      currency         TEXT NOT NULL,
      provider_created INTEGER NOT NULL,
      sightings        INTEGER NOT NULL DEFAULT 1,
      first_seen_at    INTEGER NOT NULL,
      last_seen_at     INTEGER NOT NULL,
      alerted_at       INTEGER
    );
    `,
    `
    -- One row per request that makes an object at Stripe, under the id derived from its idempotency key,
    -- written before Stripe is called. It says who may repeat the request (hash of caller, scope and
    -- body) and that its outcome may be unknown, so it is kept as long as the object; NULL hash = nobody
    -- may (the object was anonymized, or the row is older than the hash).
    CREATE TABLE provider_requests (
      id            TEXT PRIMARY KEY,
      kind          TEXT NOT NULL CHECK (kind IN ('payment', 'customer', 'refund', 'setup')),
      request_hash  TEXT,
      amount        INTEGER,
      created_by    TEXT NOT NULL,
      first_sent_at INTEGER NOT NULL,
      last_sent_at  INTEGER NOT NULL
    );
    INSERT INTO provider_requests (id, kind, request_hash, amount, created_by, first_sent_at, last_sent_at)
      SELECT id, 'refund', NULL, amount, created_by, created_at, created_at FROM refund_attempts;
    DROP TABLE refund_attempts;
    CREATE INDEX provider_requests_setup ON provider_requests (last_sent_at) WHERE kind = 'setup';
    CREATE INDEX orphan_intents_payment ON orphan_intents (payment_id);
    `,
    `
    -- v1.50. The idempotency key at atc-webhook-out is a random id, not the seq: a restored database
    -- hands the same seqs out again. Existing rows keep the key they may already have been sent with.
    ALTER TABLE outbox ADD COLUMN event_id TEXT NOT NULL DEFAULT '';
    UPDATE outbox SET event_id = CAST(seq AS TEXT);

    -- The provider time of the last intent state applied, and the charge behind last_error: events
    -- arrive in any order, and two attempts can fail with the same words.
    ALTER TABLE payments ADD COLUMN intent_at INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE payments ADD COLUMN failed_charge TEXT;
    `,
  ];
}
