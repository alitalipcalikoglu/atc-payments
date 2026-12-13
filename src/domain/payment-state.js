/** @typedef {import('../types.js').PaymentStatus} PaymentStatus */

/**
 * The payment state machine. Provider statuses map onto it; a transition not listed here (an
 * out-of-order webhook moving a succeeded payment back to pending, say) is refused.
 *
 *   pending ──► processing ──► succeeded ──► partially_refunded ──► refunded
 *     │  ▲          │     ▲         └──────────────────────────────────▲
 *     │  └──────────┘     │ (payment failed, back to pending)
 *     ├──► requires_capture ──► canceled (manual capture; Stripe cancels an uncaptured authorisation after 7 days)
 *     └──► canceled ◄── processing
 *
 * Refunds only ever move a payment forward here. The one way back is a refund Stripe reports as
 * failed after it was recorded as settled ({@link reversible}): refunded → partially_refunded or
 * succeeded, by the refund rows that remain, never by a provider status.
 */
export class PaymentState {
  /** @type {Readonly<Record<PaymentStatus, readonly PaymentStatus[]>>} */
  static TRANSITIONS = Object.freeze({
    pending: ['pending', 'processing', 'requires_capture', 'succeeded', 'canceled'],
    processing: ['pending', 'requires_capture', 'succeeded', 'canceled'],
    requires_capture: ['succeeded', 'canceled'],
    succeeded: ['partially_refunded', 'refunded'],
    partially_refunded: ['partially_refunded', 'refunded'],
    canceled: [],
    refunded: [],
  });

  /** Where a refund reversal may take a paid payment: back by the refunds that still stand. */
  static REVERSALS = Object.freeze({ refunded: ['partially_refunded', 'succeeded'], partially_refunded: ['partially_refunded', 'succeeded'] });

  /** @param {PaymentStatus} from @param {PaymentStatus} to */
  static can(from, to) {
    return PaymentState.TRANSITIONS[from].includes(to);
  }

  /** @param {PaymentStatus} from @param {PaymentStatus} to */
  static reversible(from, to) {
    return (/** @type {Partial<Record<PaymentStatus, readonly PaymentStatus[]>>} */ (PaymentState.REVERSALS)[from] ?? []).includes(to);
  }

  /**
   * Our status for a Stripe PaymentIntent status.
   * @param {string} providerStatus
   * @returns {PaymentStatus|null}
   */
  static fromProvider(providerStatus) {
    switch (providerStatus) {
      case 'requires_payment_method': case 'requires_confirmation': case 'requires_action': return 'pending';
      case 'requires_capture': return 'requires_capture';
      case 'processing': return 'processing';
      case 'succeeded': return 'succeeded';
      case 'canceled': return 'canceled';
      default: return null;
    }
  }

  /** Status after refunds totalling `refunded` of `amount` (the captured amount for a manual capture). @param {number} amount @param {number} refunded @returns {PaymentStatus} */
  static afterRefund(amount, refunded) {
    return refunded >= amount ? 'refunded' : 'partially_refunded';
  }

  /** Status of a paid payment whose settled refunds total `refunded` (0 = none stand). @param {number} amount @param {number} refunded @returns {PaymentStatus} */
  static paidWith(amount, refunded) {
    return refunded > 0 ? PaymentState.afterRefund(amount, refunded) : 'succeeded';
  }

  /** @param {PaymentStatus} s */
  static capturable(s) {
    return s === 'requires_capture';
  }

  /** @param {PaymentStatus} s */
  static refundable(s) {
    return s === 'succeeded' || s === 'partially_refunded';
  }

  /** @param {PaymentStatus} s */
  static cancelable(s) {
    return s === 'pending' || s === 'processing' || s === 'requires_capture';
  }

  /** @param {PaymentStatus} s */
  static paid(s) {
    return s === 'succeeded' || s === 'partially_refunded' || s === 'refunded';
  }
}
