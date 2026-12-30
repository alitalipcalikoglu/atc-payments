/** Response shapes. Client secrets are never part of them (only the create response carries one). */
export class Views {
  /** @param {number|null|undefined} t */
  static iso(t) {
    return t === null || t === undefined ? null : new Date(Number(t)).toISOString();
  }

  /** @param {import('../types.js').PaymentRow} p */
  static payment(p) {
    return {
      id: p.id, status: p.status, amount: Number(p.amount), currency: p.currency, amountRefunded: Number(p.amount_refunded), description: p.description,
      captureMethod: p.capture_method, amountCaptured: p.amount_captured === null ? null : Number(p.amount_captured), customerId: p.customer_id, paymentMethodId: p.payment_method_id,
      customerEmail: p.customer_email, metadata: JSON.parse(p.metadata), lastError: p.last_error, provider: { name: 'stripe', id: p.provider_id, status: p.provider_status },
      createdBy: p.created_by, createdAt: Views.iso(p.created_at), updatedAt: Views.iso(p.updated_at), anonymizedAt: Views.iso(p.anonymized_at),
    };
  }

  /** @param {import('../types.js').CustomerRow} c */
  static customer(c) {
    return { id: c.id, email: c.email, name: c.name, metadata: JSON.parse(c.metadata), provider: { name: 'stripe', id: c.provider_id }, createdBy: c.created_by, createdAt: Views.iso(c.created_at), updatedAt: Views.iso(c.updated_at), anonymizedAt: Views.iso(c.anonymized_at) };
  }

  /** @param {import('../domain/payment-service.js').PaymentMethod} m */
  static paymentMethod(m) {
    return { ...m, createdAt: Views.iso(m.createdAt) };
  }

  /** @param {import('../types.js').PayoutRow} p */
  static payout(p) {
    return { id: p.id, amount: Number(p.amount), currency: p.currency, status: p.status, type: p.type, method: p.method, description: p.description, arrivalDate: Views.iso(p.arrival_date), createdAt: Views.iso(p.provider_created), syncedAt: Views.iso(p.synced_at) };
  }

  /** @param {import('../types.js').RefundRow} r */
  static refund(r) {
    return { id: r.id, paymentId: r.payment_id, status: r.status, amount: Number(r.amount), reason: r.reason, failureReason: r.failure_reason, providerId: r.provider_id, createdBy: r.created_by, createdAt: Views.iso(r.created_at), updatedAt: Views.iso(r.updated_at) };
  }

  /**
   * `dueSoon` is true for an open dispute whose evidence is due within `warnMs` of `now` (the same
   * window the `dispute.evidence_due` alert uses).
   * @param {import('../types.js').DisputeRow} d @param {{ now: number, warnMs: number }} [due]
   */
  static dispute(d, due) {
    const open = ['warning_needs_response', 'needs_response'].includes(d.status);
    return {
      id: d.id, paymentId: d.payment_id, amount: Number(d.amount), currency: d.currency, reason: d.reason, status: d.status,
      evidenceDueBy: d.evidence_due_by === null ? null : Views.iso(d.evidence_due_by), evidence: JSON.parse(d.evidence),
      dueSoon: Boolean(due && open && d.evidence_due_by !== null && Number(d.evidence_due_by) <= due.now + due.warnMs), dueWarnedAt: Views.iso(d.due_warned_at),
      submittedAt: d.submitted_at === null ? null : Views.iso(d.submitted_at), submittedBy: d.submitted_by, createdAt: Views.iso(d.created_at), updatedAt: Views.iso(d.updated_at),
    };
  }

  /** @param {import('../types.js').LedgerRow} l */
  static ledger(l) {
    return { seq: Number(l.seq), paymentId: l.payment_id, kind: l.kind, amount: Number(l.amount), currency: l.currency, ref: l.ref, at: Views.iso(l.at) };
  }

  /** A dead outbox event. @param {import('@atc-web/atc-service-core/outbox').OutboxRow} e */
  static deadEvent(e) {
    return { seq: Number(e.seq), type: e.type, subject: e.subject, data: JSON.parse(e.data), attempts: Number(e.attempts), lastError: e.last_error, createdAt: Views.iso(e.created_at), deadAt: Views.iso(e.dead_at) };
  }

  /** @param {any} e */
  static event(e) {
    return { id: e.id, type: e.type, paymentId: e.payment_id, outcome: e.outcome, detail: e.detail, receivedAt: Views.iso(e.received_at) };
  }
}
