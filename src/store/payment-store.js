/** @typedef {import('../types.js').PaymentRow} PaymentRow */
/** @typedef {import('../types.js').RefundRow} RefundRow */
/** @typedef {import('../types.js').LedgerRow} LedgerRow */
/** @typedef {import('../types.js').CustomerRow} CustomerRow */
/** @typedef {import('../types.js').PayoutRow} PayoutRow */

/** SQLite statements for payments, customers, refunds, the ledger, disputes, payouts, idempotency keys, provider events, the outbox and operational state. */
export class PaymentStore {
  /** Stripe dispute statuses that still need or await a response. */
  static OPEN_DISPUTE = ['warning_needs_response', 'needs_response', 'warning_under_review', 'under_review'];
  /** Statuses in which evidence can still be changed or the dispute accepted. */
  static RESPONDABLE_DISPUTE = ['warning_needs_response', 'needs_response'];

  /** Stripe statuses of an intent that holds, moves or moved money. */
  static MONEY_INTENT = ['processing', 'requires_capture', 'succeeded'];

  /** @param {import('../db.js').Database} db */
  constructor(db) {
    const raw = db.raw;
    this.raw = raw;
    this.stmt = {
      payment: raw.prepare('SELECT * FROM payments WHERE id = ?'),
      anonymize: raw.prepare("UPDATE payments SET customer_email = NULL, metadata = '{}', description = '', last_error = NULL, anonymized_at = ?, updated_at = ? WHERE id = ?"),
      clearEvidence: raw.prepare("UPDATE disputes SET evidence = '{}' WHERE payment_id = ?"),
      responsesNaming: raw.prepare('SELECT key_id, idem_key, response FROM idempotency WHERE response IS NOT NULL AND instr(response, ?) > 0'),
      setResponse: raw.prepare('UPDATE idempotency SET response = ? WHERE key_id = ? AND idem_key = ?'),
      outboxOf: raw.prepare('SELECT seq, data FROM outbox WHERE subject = ?'),
      setOutboxData: raw.prepare('UPDATE outbox SET data = ? WHERE seq = ?'),
      inWindow: raw.prepare('SELECT * FROM payments WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id LIMIT ?'),
      byProvider: raw.prepare('SELECT * FROM payments WHERE provider_id = ?'),
      insertPayment: raw.prepare(`INSERT INTO payments (id, provider_id, status, provider_status, amount, currency, description, customer_email, metadata, capture_method, customer_id, payment_method_id, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      setStatus: raw.prepare('UPDATE payments SET status = ?, provider_status = ?, last_error = ?, updated_at = ? WHERE id = ?'),
      setCaptured: raw.prepare('UPDATE payments SET amount_captured = ?, updated_at = ? WHERE id = ?'),
      createdSince: raw.prepare('SELECT COUNT(*) AS n FROM payments WHERE created_at >= ?'),
      customer: raw.prepare('SELECT * FROM customers WHERE id = ?'),
      customerByProvider: raw.prepare('SELECT * FROM customers WHERE provider_id = ?'),
      insertCustomer: raw.prepare('INSERT INTO customers (id, provider_id, email, name, metadata, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      anonymizeCustomer: raw.prepare("UPDATE customers SET email = NULL, name = NULL, metadata = '{}', anonymized_at = ?, updated_at = ? WHERE id = ?"),
      customerPaymentsLeft: raw.prepare('SELECT id FROM payments WHERE customer_id = ? AND anonymized_at IS NULL ORDER BY created_at, id'),
      customerCount: raw.prepare('SELECT COUNT(*) AS n FROM customers'),
      setRefunded: raw.prepare('UPDATE payments SET status = ?, amount_refunded = ?, updated_at = ? WHERE id = ?'),
      refund: raw.prepare('SELECT * FROM refunds WHERE id = ?'),
      refundByProvider: raw.prepare('SELECT * FROM refunds WHERE provider_id = ?'),
      refundsOf: raw.prepare('SELECT * FROM refunds WHERE payment_id = ? ORDER BY created_at, id'),
      insertRefund: raw.prepare('INSERT INTO refunds (id, payment_id, provider_id, status, amount, reason, failure_reason, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      request: raw.prepare('SELECT * FROM provider_requests WHERE id = ?'),
      requestSent: raw.prepare(`INSERT INTO provider_requests (id, kind, request_hash, amount, created_by, first_sent_at, last_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET first_sent_at = CASE WHEN ? THEN excluded.first_sent_at ELSE provider_requests.first_sent_at END, last_sent_at = excluded.last_sent_at`),
      requestDrop: raw.prepare('DELETE FROM provider_requests WHERE id = ?'),
      requestSeal: raw.prepare('UPDATE provider_requests SET request_hash = NULL WHERE id = ?'),
      requestsPrune: raw.prepare("DELETE FROM provider_requests WHERE kind = 'setup' AND last_sent_at < ?"),
      orphan: raw.prepare('SELECT * FROM orphan_intents WHERE provider_id = ?'),
      orphanOf: raw.prepare('SELECT * FROM orphan_intents WHERE payment_id = ? ORDER BY first_seen_at LIMIT 1'),
      upsertOrphan: raw.prepare(`INSERT INTO orphan_intents (provider_id, payment_id, status, amount, currency, provider_created, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_id) DO UPDATE SET status = excluded.status, sightings = sightings + 1, last_seen_at = excluded.last_seen_at`),
      dropOrphan: raw.prepare('DELETE FROM orphan_intents WHERE provider_id = ?'),
      orphansStanding: raw.prepare(`SELECT * FROM orphan_intents WHERE first_seen_at <= ? AND status IN (${PaymentStore.MONEY_INTENT.map((s) => `'${s}'`).join(', ')}) ORDER BY first_seen_at, provider_id`),
      orphanAlerted: raw.prepare('UPDATE orphan_intents SET alerted_at = ? WHERE provider_id = ?'),
      orphansPrune: raw.prepare('DELETE FROM orphan_intents WHERE last_seen_at < ?'),
      setRefund: raw.prepare('UPDATE refunds SET status = ?, failure_reason = ?, updated_at = ? WHERE id = ?'),
      pendingRefunded: raw.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM refunds WHERE payment_id = ? AND status = 'pending'"),
      ledgerInsert: raw.prepare('INSERT OR IGNORE INTO ledger (payment_id, kind, amount, currency, ref, at) VALUES (?, ?, ?, ?, ?, ?)'),
      ledgerOf: raw.prepare('SELECT * FROM ledger WHERE payment_id = ? ORDER BY seq'),
      ledgerPage: raw.prepare('SELECT * FROM ledger WHERE seq < ? ORDER BY seq DESC LIMIT ?'),
      // Refunded = settled refunds minus the ones reversed; disputed = funds withdrawn minus reinstated. Net is every entry.
      balance: raw.prepare('SELECT currency, SUM(CASE WHEN kind = \'charge\' THEN amount ELSE 0 END) AS charged, -SUM(CASE WHEN kind IN (\'refund\', \'refund_reversal\') THEN amount ELSE 0 END) AS refunded, -SUM(CASE WHEN kind IN (\'dispute\', \'dispute_reversal\') THEN amount ELSE 0 END) AS disputed, SUM(amount) AS net, COUNT(*) AS entries FROM ledger GROUP BY currency ORDER BY currency'),
      succeededRefunded: raw.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE payment_id = ? AND status = \'succeeded\''),
      idem: raw.prepare('SELECT * FROM idempotency WHERE key_id = ? AND idem_key = ?'),
      idemStart: raw.prepare("INSERT INTO idempotency (key_id, idem_key, scope, request_hash, state, created_at) VALUES (?, ?, ?, ?, 'in_progress', ?)"),
      idemDone: raw.prepare("UPDATE idempotency SET state = 'done', status_code = ?, response = ? WHERE key_id = ? AND idem_key = ?"),
      idemDrop: raw.prepare('DELETE FROM idempotency WHERE key_id = ? AND idem_key = ?'),
      idemPrune: raw.prepare('DELETE FROM idempotency WHERE created_at < ?'),
      idemStale: raw.prepare("DELETE FROM idempotency WHERE state = 'in_progress'"),
      eventSeen: raw.prepare('SELECT 1 AS x FROM provider_events WHERE id = ?'),
      eventInsert: raw.prepare('INSERT INTO provider_events (id, type, payment_id, outcome, detail, received_at) VALUES (?, ?, ?, ?, ?, ?)'),
      eventsPage: raw.prepare('SELECT * FROM provider_events WHERE (received_at, id) < (?, ?) ORDER BY received_at DESC, id DESC LIMIT ?'),
      eventsPrune: raw.prepare('DELETE FROM provider_events WHERE received_at < ?'),
      lastEventAt: raw.prepare('SELECT MAX(received_at) AS t FROM provider_events'),
      dispute: raw.prepare('SELECT * FROM disputes WHERE id = ?'),
      disputesOf: raw.prepare('SELECT * FROM disputes WHERE payment_id = ? ORDER BY created_at, id'),
      upsertDispute: raw.prepare(`INSERT INTO disputes (id, payment_id, amount, currency, reason, status, status_at, evidence_due_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET amount = excluded.amount, reason = excluded.reason, status = excluded.status, status_at = excluded.status_at, evidence_due_by = COALESCE(excluded.evidence_due_by, disputes.evidence_due_by), updated_at = excluded.updated_at`),
      disputeEvidence: raw.prepare('UPDATE disputes SET evidence = ?, status = ?, status_at = ?, submitted_at = ?, submitted_by = ?, updated_at = ? WHERE id = ?'),
      disputeStatus: raw.prepare('UPDATE disputes SET status = ?, status_at = ?, updated_at = ? WHERE id = ?'),
      disputeCounts: raw.prepare('SELECT status, COUNT(*) AS n FROM disputes GROUP BY status'),
      disputesDue: raw.prepare(`SELECT * FROM disputes WHERE status IN (${PaymentStore.RESPONDABLE_DISPUTE.map((s) => `'${s}'`).join(', ')}) AND evidence_due_by IS NOT NULL AND evidence_due_by <= ? AND due_warned_at IS NULL ORDER BY evidence_due_by`),
      disputesDueCount: raw.prepare(`SELECT COUNT(*) AS n FROM disputes WHERE status IN (${PaymentStore.RESPONDABLE_DISPUTE.map((s) => `'${s}'`).join(', ')}) AND evidence_due_by IS NOT NULL AND evidence_due_by <= ?`),
      disputeWarned: raw.prepare('UPDATE disputes SET due_warned_at = ? WHERE id = ?'),
      payout: raw.prepare('SELECT * FROM payouts WHERE id = ?'),
      upsertPayout: raw.prepare(`INSERT INTO payouts (id, amount, currency, status, type, method, description, arrival_date, provider_created, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET amount = excluded.amount, status = excluded.status, type = excluded.type, method = excluded.method, description = excluded.description, arrival_date = excluded.arrival_date, synced_at = excluded.synced_at`),
      payoutsPage: raw.prepare('SELECT * FROM payouts WHERE (provider_created < ? OR (provider_created = ? AND id < ?)) ORDER BY provider_created DESC, id DESC LIMIT ?'),
      payoutCount: raw.prepare('SELECT COUNT(*) AS n FROM payouts'),
      metaGet: raw.prepare('SELECT value FROM meta WHERE key = ?'),
      metaSet: raw.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      outboxInsert: raw.prepare('INSERT INTO outbox (type, subject, data, created_at, next_at) VALUES (?, ?, ?, ?, ?)'),
      outboxDue: raw.prepare(`SELECT * FROM outbox AS o WHERE sent_at IS NULL AND dead_at IS NULL AND next_at <= ?
        AND (subject IS NULL OR NOT EXISTS (SELECT 1 FROM outbox AS e WHERE e.subject = o.subject AND e.seq < o.seq AND e.sent_at IS NULL AND e.dead_at IS NULL AND e.next_at > ?))
        ORDER BY seq LIMIT ?`),
      outboxSent: raw.prepare('UPDATE outbox SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE seq = ?'),
      outboxFailed: raw.prepare('UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ?, dead_at = ? WHERE seq = ?'),
      outboxStats: raw.prepare('SELECT SUM(CASE WHEN sent_at IS NULL AND dead_at IS NULL THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN dead_at IS NOT NULL THEN 1 ELSE 0 END) AS dead FROM outbox'),
      outboxPrune: raw.prepare('DELETE FROM outbox WHERE sent_at < ? OR dead_at < ?'),
      outboxDead: raw.prepare('SELECT * FROM outbox WHERE dead_at IS NOT NULL AND seq < ? ORDER BY seq DESC LIMIT ?'),
      outboxRequeue: raw.prepare('UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ? WHERE dead_at IS NOT NULL AND seq = ?'),
      outboxRequeueAll: raw.prepare('UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ? WHERE dead_at IS NOT NULL'),
      auditInsert: raw.prepare('INSERT INTO audit_outbox (id, at, payload) VALUES (?, ?, ?)'),
      auditPending: raw.prepare('SELECT id, at, payload FROM audit_outbox WHERE sent_at IS NULL ORDER BY at LIMIT ?'),
      auditSent: raw.prepare('UPDATE audit_outbox SET sent_at = ? WHERE id = ?'),
      auditPurge: raw.prepare('DELETE FROM audit_outbox WHERE sent_at IS NOT NULL AND sent_at < ?'),
      auditBacklog: raw.prepare('SELECT COUNT(*) AS n FROM audit_outbox WHERE sent_at IS NULL'),
      byStatus: raw.prepare('SELECT status, COUNT(*) AS n FROM payments GROUP BY status'),
      volume: raw.prepare("SELECT currency, COUNT(*) AS n, SUM(amount) AS amount FROM payments WHERE created_at >= ? AND status IN ('succeeded', 'partially_refunded', 'refunded') GROUP BY currency ORDER BY currency"),
    };
  }

  /** Stripe's event times are whole seconds; ours are cut to compare with them. @param {number} ms */
  static wholeSecond(ms) { return Math.floor(ms / 1000) * 1000; }

  /** Run `fn` in one write transaction. @template T @param {() => T} fn @returns {T} */
  tx(fn) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }

  /** @param {string} id @returns {PaymentRow|undefined} */
  payment(id) { return /** @type {any} */ (this.stmt.payment.get(id)); }
  /**
   * Clear the person from a payment and from every local copy of it: dispute evidence, stored
   * idempotency answers and outbox rows. Inside the caller's transaction.
   * @param {string} id @param {number} now
   */
  anonymize(id, now) {
    this.stmt.anonymize.run(now, now, id);
    this.stmt.clearEvidence.run(id);
    this.stmt.requestSeal.run(id);
    this.#scrubResponses(id, (body) => {
      if (body.payment?.id !== id) return false;
      Object.assign(body.payment, { customerEmail: null, description: '', metadata: {}, lastError: null });
      for (const d of Array.isArray(body.disputes) ? body.disputes : []) d.evidence = {};
      return true;
    });
    for (const row of this.stmt.outboxOf.all(id)) {
      const data = JSON.parse(String(row.data));
      for (const part of [data, data.payment]) if (part?.metadata) part.metadata = {};
      this.stmt.setOutboxData.run(JSON.stringify(data), row.seq);
    }
  }

  /** Clear the person from a customer and from the stored answers naming it. Inside the caller's transaction. @param {string} id @param {number} now */
  anonymizeCustomer(id, now) {
    this.stmt.anonymizeCustomer.run(now, now, id);
    this.stmt.requestSeal.run(id);
    this.#scrubResponses(id, (body) => {
      if (body.customer?.id !== id) return false;
      Object.assign(body.customer, { email: null, name: null, metadata: {} });
      return true;
    });
  }

  /** @param {string} id @param {(body: any) => boolean} scrub  Changes the parsed answer; false = not about `id`. */
  #scrubResponses(id, scrub) {
    for (const row of this.stmt.responsesNaming.all(id)) {
      const body = JSON.parse(String(row.response));
      if (scrub(body)) this.stmt.setResponse.run(JSON.stringify(body), row.key_id, row.idem_key);
    }
  }

  /** Payments of a customer that still carry personal data, oldest first. @param {string} customerId @returns {string[]} */
  customerPaymentsLeft(customerId) { return this.stmt.customerPaymentsLeft.all(customerId).map((r) => String(r.id)); }

  /** @param {number} from @param {number} to @param {number} limit @returns {PaymentRow[]} */
  inWindow(from, to, limit) { return /** @type {any} */ (this.stmt.inWindow.all(from, to, limit)); }

  /** @param {string} providerId @returns {PaymentRow|undefined} */
  byProvider(providerId) { return /** @type {any} */ (this.stmt.byProvider.get(providerId)); }
  /** @param {PaymentRow} p */
  insertPayment(p) { this.stmt.insertPayment.run(p.id, p.provider_id, p.status, p.provider_status, p.amount, p.currency, p.description, p.customer_email, p.metadata, p.capture_method, p.customer_id, p.payment_method_id, p.created_by, p.created_at, p.updated_at); }
  /** @param {string} id @param {number} amount @param {number} now */
  setCaptured(id, amount, now) { this.stmt.setCaptured.run(amount, now, id); }
  /** Payments created at or after `since`. @param {number} since */
  createdSince(since) { return Number(this.stmt.createdSince.get(since)?.n ?? 0); }

  /** @param {string} id @returns {CustomerRow|undefined} */
  customer(id) { return /** @type {any} */ (this.stmt.customer.get(id)); }
  /** @param {string} providerId @returns {CustomerRow|undefined} */
  customerByProvider(providerId) { return /** @type {any} */ (this.stmt.customerByProvider.get(providerId)); }
  /** @param {CustomerRow} c */
  insertCustomer(c) { this.stmt.insertCustomer.run(c.id, c.provider_id, c.email, c.name, c.metadata, c.created_by, c.created_at, c.updated_at); }
  customerCount() { return Number(this.stmt.customerCount.get()?.n ?? 0); }
  /**
   * Newest first, keyset paged on (created_at, id).
   * @param {{ email?: string, before?: { at: number, id: string }, limit: number }} q
   * @returns {CustomerRow[]}
   */
  customers(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.email) { where.push('email = ? COLLATE NOCASE'); args.push(q.email); }
    if (q.before) { where.push('(created_at < ? OR (created_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
    return /** @type {any} */ (this.raw.prepare(`SELECT * FROM customers ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args, q.limit));
  }
  /** @param {string} id @param {string} status @param {string|null} providerStatus @param {string|null} error @param {number} now */
  setStatus(id, status, providerStatus, error, now) { this.stmt.setStatus.run(status, providerStatus, error, now, id); }
  /** @param {string} id @param {string} status @param {number} refunded @param {number} now */
  setRefunded(id, status, refunded, now) { this.stmt.setRefunded.run(status, refunded, now, id); }

  /** @param {string} id @returns {import('../types.js').DisputeRow|undefined} */
  dispute(id) { return /** @type {any} */ (this.stmt.dispute.get(id)); }
  /** @param {string} paymentId @returns {import('../types.js').DisputeRow[]} */
  disputesOf(paymentId) { return /** @type {any} */ (this.stmt.disputesOf.all(paymentId)); }
  /** @param {{ id: string, paymentId: string, amount: number, currency: string, reason: string, status: string, statusAt: number, dueBy: number|null }} d @param {number} now */
  upsertDispute(d, now) { this.stmt.upsertDispute.run(d.id, d.paymentId, d.amount, d.currency, d.reason, d.status, d.statusAt, d.dueBy, now, now); }
  /** @param {string} id @param {string} evidence @param {string} status @param {number|null} submittedAt @param {string|null} by @param {number} now */
  disputeEvidence(id, evidence, status, submittedAt, by, now) { this.stmt.disputeEvidence.run(evidence, status, PaymentStore.wholeSecond(now), submittedAt, by, now, id); }
  /** @param {string} id @param {string} status @param {number} now */
  disputeStatus(id, status, now) { this.stmt.disputeStatus.run(status, PaymentStore.wholeSecond(now), now, id); }
  /** @returns {Record<string, number>} */
  disputeCounts() { return Object.fromEntries(this.stmt.disputeCounts.all().map((r) => [String(r.status), Number(r.n)])); }
  /** Open disputes whose evidence is due by `until` and that have not been warned about. @param {number} until @returns {import('../types.js').DisputeRow[]} */
  disputesDue(until) { return /** @type {any} */ (this.stmt.disputesDue.all(until)); }
  /** @param {number} until */
  disputesDueCount(until) { return Number(this.stmt.disputesDueCount.get(until)?.n ?? 0); }
  /** @param {string} id @param {number} now */
  disputeWarned(id, now) { this.stmt.disputeWarned.run(now, id); }

  /** @param {string} id @returns {PayoutRow|undefined} */
  payout(id) { return /** @type {any} */ (this.stmt.payout.get(id)); }
  /** @param {PayoutRow} p */
  upsertPayout(p) { this.stmt.upsertPayout.run(p.id, p.amount, p.currency, p.status, p.type, p.method, p.description, p.arrival_date, p.provider_created, p.synced_at); }
  /** Newest first by the provider's creation time. @param {number} limit @param {{ at: number, id: string }} [before] @returns {PayoutRow[]} */
  payouts(limit, before = { at: Number.MAX_SAFE_INTEGER, id: '' }) { return /** @type {any} */ (this.stmt.payoutsPage.all(before.at, before.at, before.id, limit)); }
  payoutCount() { return Number(this.stmt.payoutCount.get()?.n ?? 0); }

  /** @param {string} key @returns {string|null} */
  meta(key) { const r = this.stmt.metaGet.get(key); return r ? String(r.value) : null; }
  /** @param {string} key @param {string} value */
  setMeta(key, value) { this.stmt.metaSet.run(key, value); }
  /**
   * @param {{ status?: string, open?: boolean, paymentId?: string, before?: { at: number, id: string }, limit: number }} q
   * @returns {import('../types.js').DisputeRow[]}
   */
  disputes(q) {
    const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.status) { where.push('status = ?'); args.push(q.status); }
    if (q.open) where.push(`status IN (${PaymentStore.OPEN_DISPUTE.map(() => '?').join(', ')})`), args.push(...PaymentStore.OPEN_DISPUTE);
    if (q.paymentId) { where.push('payment_id = ?'); args.push(q.paymentId); }
    if (q.before) { where.push('(created_at < ? OR (created_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
    args.push(q.limit);
    return /** @type {any} */ (this.raw.prepare(`SELECT * FROM disputes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args));
  }

  /** @param {string} id @returns {RefundRow|undefined} */
  refund(id) { return /** @type {any} */ (this.stmt.refund.get(id)); }
  /** @param {string} providerId @returns {RefundRow|undefined} */
  refundByProvider(providerId) { return /** @type {any} */ (this.stmt.refundByProvider.get(providerId)); }
  /** @param {string} paymentId @returns {RefundRow[]} */
  refundsOf(paymentId) { return /** @type {any} */ (this.stmt.refundsOf.all(paymentId)); }
  /** @param {RefundRow} r */
  insertRefund(r) { this.stmt.insertRefund.run(r.id, r.payment_id, r.provider_id, r.status, r.amount, r.reason, r.failure_reason, r.created_by, r.created_at, r.updated_at); }
  /** What is known of a request that makes an object at Stripe. @param {string} id @returns {import('../types.js').ProviderRequestRow|undefined} */
  request(id) { return /** @type {any} */ (this.stmt.request.get(id)); }
  /**
   * Note that a request is about to be sent; `restart` when it is known that nothing came of the earlier ones.
   * @param {{ id: string, kind: import('../types.js').ProviderRequestRow['kind'], hash: string, amount?: number, by: string }} r @param {number} now @param {boolean} [restart]
   */
  requestSent(r, now, restart = false) { this.stmt.requestSent.run(r.id, r.kind, r.hash, r.amount ?? null, r.by, now, now, restart ? 1 : 0); }
  /** Stripe refused the request: nothing came of it. @param {string} id */
  requestDrop(id) { this.stmt.requestDrop.run(id); }
  /** Only setup intents: they leave no object here, and Stripe has forgotten their key. @param {number} cutoff */
  requestsPrune(cutoff) { return Number(this.stmt.requestsPrune.run(cutoff).changes); }

  /** @param {string} providerId @returns {import('../types.js').OrphanRow|undefined} */
  orphan(providerId) { return /** @type {any} */ (this.stmt.orphan.get(providerId)); }
  /** The orphan that names a payment id. @param {string} paymentId @returns {import('../types.js').OrphanRow|undefined} */
  orphanOf(paymentId) { return /** @type {any} */ (this.stmt.orphanOf.get(paymentId)); }
  /** @param {{ providerId: string, paymentId: string, status: string, amount: number, currency: string, created: number }} o @param {number} now */
  upsertOrphan(o, now) { this.stmt.upsertOrphan.run(o.providerId, o.paymentId, o.status, o.amount, o.currency, o.created, now, now); }
  /** @param {string} providerId */
  dropOrphan(providerId) { this.stmt.dropOrphan.run(providerId); }
  /** Orphans that hold or moved money and were first seen at or before `seenBy`. @param {number} seenBy @returns {import('../types.js').OrphanRow[]} */
  orphansStanding(seenBy) { return /** @type {any} */ (this.stmt.orphansStanding.all(seenBy)); }
  /** @param {string} providerId @param {number} now */
  orphanAlerted(providerId, now) { this.stmt.orphanAlerted.run(now, providerId); }
  /** @param {number} cutoff */
  orphansPrune(cutoff) { return Number(this.stmt.orphansPrune.run(cutoff).changes); }

  /** @param {string} id @param {string} status @param {string|null} failure @param {number} now */
  setRefund(id, status, failure, now) { this.stmt.setRefund.run(status, failure, now, id); }
  /** @param {string} paymentId */
  pendingRefunded(paymentId) { return Number(this.stmt.pendingRefunded.get(paymentId)?.n ?? 0); }

  /** Idempotent: one entry per kind and provider ref. @param {string} paymentId @param {import('../types.js').LedgerRow['kind']} kind @param {number} amount @param {string} currency @param {string} ref @param {number} at */
  ledger(paymentId, kind, amount, currency, ref, at) { return Number(this.stmt.ledgerInsert.run(paymentId, kind, amount, currency, ref, at).changes) === 1; }
  /** @param {string} paymentId @returns {LedgerRow[]} */
  ledgerOf(paymentId) { return /** @type {any} */ (this.stmt.ledgerOf.all(paymentId)); }
  /** @param {number} before @param {number} limit @returns {LedgerRow[]} */
  ledgerPage(before, limit) { return /** @type {any} */ (this.stmt.ledgerPage.all(before, limit)); }
  balance() { return this.stmt.balance.all().map((r) => ({ currency: String(r.currency), charged: Number(r.charged), refunded: Number(r.refunded), disputed: Number(r.disputed), net: Number(r.net), entries: Number(r.entries) })); }
  /** Sum of the refunds Stripe has settled for a payment, whatever the payment row says. @param {string} paymentId */
  succeededRefunded(paymentId) { return Number(/** @type {any} */ (this.stmt.succeededRefunded.get(paymentId)).total); }

  /** @param {string} keyId @param {string} key */
  idem(keyId, key) { return /** @type {{ scope: string, request_hash: string, state: 'in_progress'|'done', status_code: number|null, response: string|null }|undefined} */ (/** @type {any} */ (this.stmt.idem.get(keyId, key))); }
  /** @param {string} keyId @param {string} key @param {string} scope @param {string} hash @param {number} now */
  idemStart(keyId, key, scope, hash, now) { this.stmt.idemStart.run(keyId, key, scope, hash, now); }
  /** @param {string} keyId @param {string} key @param {number} status @param {unknown} response */
  idemDone(keyId, key, status, response) { this.stmt.idemDone.run(status, JSON.stringify(response), keyId, key); }
  /** @param {string} keyId @param {string} key */
  idemDrop(keyId, key) { this.stmt.idemDrop.run(keyId, key); }
  /** @param {number} cutoff */
  idemPrune(cutoff) { return Number(this.stmt.idemPrune.run(cutoff).changes); }
  /** Requests cut off by a restart left their key in progress; the provider key makes a retry safe. */
  idemClearStale() { return Number(this.stmt.idemStale.run().changes); }

  /** @param {string} id */
  eventSeen(id) { return this.stmt.eventSeen.get(id) !== undefined; }
  /** @param {string} id @param {string} type @param {string|null} paymentId @param {'applied'|'ignored'|'unknown'} outcome @param {string|null} detail @param {number} now */
  eventInsert(id, type, paymentId, outcome, detail, now) { this.stmt.eventInsert.run(id, type, paymentId, outcome, detail, now); }
  /** Newest first; `before` is the (received_at, id) of the previous page's last row. @param {number} limit @param {[number, string]} [before] */
  events(limit, before = [Number.MAX_SAFE_INTEGER, '']) { return this.stmt.eventsPage.all(before[0], before[1], limit); }
  /** @param {number} cutoff */
  eventsPrune(cutoff) { return Number(this.stmt.eventsPrune.run(cutoff).changes); }
  /** When the last provider webhook was recorded, or null when none ever was (retention can also empty this). */
  lastEventAt() { const t = this.stmt.lastEventAt.get()?.t; return t === null || t === undefined ? null : Number(t); }

  /** @param {string} type @param {string|null} subject The payment the event is about: its events are delivered in order. @param {unknown} data @param {number} now */
  outbox(type, subject, data, now) { this.stmt.outboxInsert.run(type, subject, JSON.stringify(data), now, now); }
  /** Events to deliver now; one waits while an earlier event of the same subject is in backoff. @param {number} now @param {number} limit @returns {import('../types.js').OutboxRow[]} */
  outboxDue(now, limit) { return /** @type {any} */ (this.stmt.outboxDue.all(now, now, limit)); }
  /** @param {number} seq @param {number} now */
  outboxSent(seq, now) { this.stmt.outboxSent.run(now, seq); }
  /** @param {number} seq @param {number} next @param {string} error @param {number|null} deadAt Set when this was the last attempt. */
  outboxFailed(seq, next, error, deadAt) { this.stmt.outboxFailed.run(next, error.slice(0, 500), deadAt, seq); }
  /** Dead events, newest first. @param {number} limit @param {number} [before] seq of the previous page's last row. @returns {import('../types.js').OutboxRow[]} */
  outboxDead(limit, before = Number.MAX_SAFE_INTEGER) { return /** @type {any} */ (this.stmt.outboxDead.all(before, limit)); }
  /** Give dead events a new set of attempts; `null` = every one. Returns how many were dead. @param {number[]|null} seqs @param {number} now */
  outboxRequeue(seqs, now) {
    if (seqs === null) return Number(this.stmt.outboxRequeueAll.run(now).changes);
    return this.tx(() => seqs.reduce((n, seq) => n + Number(this.stmt.outboxRequeue.run(now, seq).changes), 0));
  }
  outboxStats() { const r = this.stmt.outboxStats.get(); return { pending: Number(r?.pending ?? 0), dead: Number(r?.dead ?? 0) }; }
  /** Delivered and dead events older than the cutoff. @param {number} cutoff */
  outboxPrune(cutoff) { return Number(this.stmt.outboxPrune.run(cutoff, cutoff).changes); }

  /** @param {string} id @param {number} at @param {string} payload */
  auditInsert(id, at, payload) { this.stmt.auditInsert.run(id, at, payload); }
  /** @param {number} limit @returns {{ id: string, at: number, payload: string }[]} */
  auditPending(limit) { return /** @type {any} */ (this.stmt.auditPending.all(limit)); }
  /** @param {string[]} ids @param {number} now */
  auditMarkSent(ids, now) { this.tx(() => { for (const id of ids) this.stmt.auditSent.run(now, id); }); }
  /** @param {number} cutoff */
  auditPurge(cutoff) { return Number(this.stmt.auditPurge.run(cutoff).changes); }
  auditBacklog() { return Number(this.stmt.auditBacklog.get()?.n ?? 0); }

  byStatus() { return Object.fromEntries(this.stmt.byStatus.all().map((r) => [String(r.status), Number(r.n)])); }
  /** @param {number} since */
  volume(since) { return this.stmt.volume.all(since).map((r) => ({ currency: String(r.currency), payments: Number(r.n), amount: Number(r.amount) })); }

  /**
   * Newest first, keyset paged on (created_at, id).
   * @param {{ status?: string, before?: { at: number, id: string }, limit: number, email?: string, customerId?: string, currency?: string, minAmount?: number, maxAmount?: number, from?: number, to?: number, metaKey?: string, metaValue?: string }} q
   * @returns {PaymentRow[]}
   */
  payments(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.status) { where.push('status = ?'); args.push(q.status); }
    if (q.customerId) { where.push('customer_id = ?'); args.push(q.customerId); }
    if (q.email) { where.push('customer_email = ? COLLATE NOCASE'); args.push(q.email); }
    if (q.currency) { where.push('currency = ?'); args.push(q.currency.toLowerCase()); }
    if (q.minAmount !== undefined) { where.push('amount >= ?'); args.push(q.minAmount); }
    if (q.maxAmount !== undefined) { where.push('amount <= ?'); args.push(q.maxAmount); }
    if (q.from !== undefined) { where.push('created_at >= ?'); args.push(q.from); }
    if (q.to !== undefined) { where.push('created_at < ?'); args.push(q.to); }
    if (q.metaKey) { where.push("json_extract(metadata, '$.' || ?) = ?"); args.push(`"${q.metaKey.replace(/"/g, '')}"`, q.metaValue ?? ''); }
    if (q.before) { where.push('(created_at < ? OR (created_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
    // Dynamic WHERE: prepared per call, never cached.
    return /** @type {any} */ (this.raw.prepare(`SELECT * FROM payments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args, q.limit));
  }
}
