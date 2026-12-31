import { createHash } from 'node:crypto';
import { Outbox } from '@atc-web/atc-service-core/outbox';
import { StripeSignature } from '../net/stripe-signature.js';
import { StripeError } from '../net/stripe-client.js';
import { PaymentStore } from '../store/payment-store.js';
import { PaymentError } from './errors.js';
import { PaymentState } from './payment-state.js';

/** @typedef {import('../types.js').PaymentRow} PaymentRow */
/** @typedef {import('../types.js').RefundRow} RefundRow */
/** @typedef {import('../types.js').PaymentStatus} PaymentStatus */
/** @typedef {import('../types.js').RefundStatus} RefundStatus */
/** @typedef {import('../types.js').CustomerRow} CustomerRow */
/** @typedef {{ status: number, body: unknown, replayed: boolean }} IdempotentResult */
/** A request that makes something at Stripe: its idempotency key there, and the hash of who asked for what. @typedef {{ key: string, hash: string }} RequestKey */
/** @typedef {{ id: string, type: string, brand: string|null, last4: string|null, expMonth: number|null, expYear: number|null, createdAt: number|null }} PaymentMethod */

/**
 * Payments through Stripe. Creates and refunds need a client idempotency key: the first request
 * runs, the same key with the same body replays the stored answer, the same key with another body
 * is refused. The provider gets an idempotency key derived from it, and every id sent along (payment,
 * customer, refund) is derived from that key too ({@link deriveId}), so a retry after a lost
 * response sends exactly the same request and never charges or refunds twice. Webhooks (signature checked, each event id once) and
 * explicit syncs move payments through {@link PaymentState}; money movements are appended to the
 * ledger exactly once; every change queues an event for atc-webhook-out in the same transaction.
 * Saved customers charge off-session against a stored payment method; a manual capture authorises
 * first and takes the money (or part of it) later. The periodic {@link alerts} pass warns about
 * dispute evidence that is due, a provider that has gone quiet and money without a payment row; {@link syncPayouts} mirrors
 * Stripe's payouts so the ledger can be compared with the provider balance.
 */
export class PaymentService {
  static IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,255}$/;
  static RECONCILE_MAX = 200;
  /** Wall-clock budget of one `reconcile()` call; the window is cut (`truncated`, `nextFrom`) when it runs out. */
  static RECONCILE_BUDGET_MS = 25_000;
  /** Pages of 100 intents read from Stripe per `reconcile()` call. */
  static RECONCILE_PAGES = 20;
  /** `reconcile()` stops after this many payments in a row that Stripe did not answer for. */
  static RECONCILE_MAX_FAILURES = 3;
  /** An intent without a payment row this young may still be in the middle of its create. */
  static ORPHAN_GRACE_MS = 300_000;
  /** Stripe keeps an idempotency key for at least 24 hours; this long after its first use a repeat is still certain to be recognised. */
  static STRIPE_KEY_MS = 23 * 3_600_000;
  static PAYMENT_ID = /^pay_[0-9a-z]{6,12}[0-9a-f]{16}$/;
  static REFUND_ID = /^rf_[0-9a-z]{6,12}[0-9a-f]{16}$/;
  /** Dispute statuses Stripe never leaves. */
  static CLOSED_DISPUTE = Object.freeze(['won', 'lost', 'warning_closed']);
  /**
   * Stripe's minimum charge per currency (minor units); `MIN_AMOUNT` applies on top. A currency not
   * listed has no provider minimum known here.
   * @type {Readonly<Record<string, number>>}
   */
  static PROVIDER_MINIMUMS = Object.freeze({ usd: 50, eur: 50, gbp: 30, aud: 50, cad: 50, chf: 50, nzd: 50, sgd: 50, inr: 50, bgn: 100, czk: 1500, dkk: 250, hkd: 400, huf: 17500, jpy: 50, mxn: 1000, myr: 200, nok: 300, pln: 200, ron: 200, sek: 300, thb: 1000 });
  static METADATA_LIMITS = Object.freeze({ keys: 20, key: 40, value: 500 });
  static REFUND_REASONS = Object.freeze(['duplicate', 'fraudulent', 'requested_by_customer']);

  /**
   * @param {object} deps
   * @param {import('../config.js').Config} deps.config
   * @param {import('../store/payment-store.js').PaymentStore} deps.store
   * @param {import('../net/stripe-client.js').StripeClient|null} deps.stripe
   * @param {Outbox} deps.outbox  Events for atc-webhook-out ({@link createOutbox}).
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {{ publish: (type: string, data?: unknown) => boolean }} [deps.ops]  Operational events (best effort, unlike the outbox).
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ config, store, stripe, outbox, audit, ops, now = Date.now, logger }) {
    this.config = config;
    this.ops = ops ?? { publish: () => false };
    this.store = store;
    this.stripe = stripe;
    this.outbox = outbox;
    this.audit = audit;
    this.now = now;
    this.logger = logger;
  }

  /**
   * The outbox of this service. The events of one payment arrive in order: while one waits for its next
   * attempt, the later ones of the same payment wait behind it. One that used up `OUTBOX_MAX_ATTEMPTS`
   * is announced as `ops.payments.outbox_dead`.
   * @param {import('../db.js').Database} db
   * @param {{ config: import('../config.js').Config, ops?: { publish: (type: string, data?: unknown) => boolean }, now?: () => number }} o
   */
  static createOutbox(db, { config, ops, now }) {
    return new Outbox(db, {
      source: 'atc-payments',
      enabled: config.webhookOut !== null,
      maxAttempts: config.limits.outboxMaxAttempts,
      bySubject: true,
      now,
      onDead: ({ error, ...e }) => ops?.publish('ops.payments.outbox_dead', { source: 'atc-payments', ...e, error: error.slice(0, 300) }),
    });
  }

  get enabled() { return this.stripe !== null; }

  /** @param {string} id @returns {PaymentRow} */
  get(id) {
    const p = this.store.payment(id);
    if (!p) throw new PaymentError('PAYMENT_NOT_FOUND', `no payment "${id}"`);
    return p;
  }

  /**
   * Run `fn` once per (API key, idempotency key). Deterministic outcomes (success, or a 4xx
   * refusal) are stored and replayed; transient failures release the key so the client can retry. A
   * mismatch found while running (the key already names another object) is never stored either.
   * @param {string} keyId @param {string|undefined} idemKey @param {string} scope @param {unknown} body
   * @param {(request: RequestKey) => Promise<{ status: number, body: unknown, stored?: unknown }>} fn  `stored` is what the replay store keeps when the live answer carries a secret.
   * @returns {Promise<IdempotentResult>}
   */
  async idempotent(keyId, idemKey, scope, body, fn) {
    if (!idemKey) throw new PaymentError('IDEMPOTENCY_KEY_REQUIRED', 'send an Idempotency-Key header (8-255 characters) with this request');
    if (!PaymentService.IDEMPOTENCY_KEY.test(idemKey)) throw new PaymentError('INVALID_ARGUMENT', 'Idempotency-Key must be 8-255 characters of letters, digits and ._:-');
    const hash = createHash('sha256').update(`${scope}\n${PaymentService.canonical(body)}`).digest('hex');
    const existing = this.store.idem(keyId, idemKey);
    if (existing) {
      if (existing.scope !== scope || existing.request_hash !== hash) throw new PaymentError('IDEMPOTENCY_MISMATCH', 'this Idempotency-Key was used with a different request');
      if (existing.state === 'in_progress') throw new PaymentError('IDEMPOTENCY_IN_PROGRESS', 'a request with this Idempotency-Key is still running');
      return { status: Number(existing.status_code), body: JSON.parse(String(existing.response)), replayed: true };
    }
    this.store.idemStart(keyId, idemKey, scope, hash, this.now());
    try {
      const { stored, ...out } = await fn({ key: PaymentService.providerKey(keyId, idemKey), hash });
      this.store.idemDone(keyId, idemKey, out.status, stored === undefined ? out.body : stored);
      return { ...out, replayed: false };
    } catch (err) {
      if (err instanceof PaymentError && err.statusCode < 500 && err.code !== 'IDEMPOTENCY_MISMATCH') this.store.idemDone(keyId, idemKey, err.statusCode, { error: { code: err.code, message: err.message } });
      else this.store.idemDrop(keyId, idemKey);
      throw err;
    }
  }

  /** The Stripe idempotency key of a client key; hashed when it would pass Stripe's 255 characters. @param {string} keyId @param {string} idemKey */
  static providerKey(keyId, idemKey) {
    const key = `atc-payments:${keyId}:${idemKey}`;
    return key.length <= 255 ? key : `atc-payments:${createHash('sha256').update(key).digest('hex')}`;
  }

  /**
   * `<prefix>_` + 28 hex characters, always the same for the same seed. Seeded with the provider key,
   * a retry names the same object, which Stripe requires for a reused idempotency key; seeded with a
   * provider id for objects made at Stripe.
   * @param {'pay'|'cst'|'rf'|'set'} prefix @param {string} seed
   */
  static deriveId(prefix, seed) {
    return `${prefix}_${createHash('sha256').update(`${prefix}:${seed}`).digest('hex').slice(0, 28)}`;
  }

  /** @param {string} what @returns {PaymentError} */
  static #mismatch(what) {
    return new PaymentError('IDEMPOTENCY_MISMATCH', `this Idempotency-Key already names ${what}, asked for by another caller or with other parameters`);
  }

  /** Only the caller who asked, with the same body, gets the answer to a request again. @param {import('../types.js').ProviderRequestRow|undefined} earlier @param {string} hash @param {string} what */
  static #sameRequest(earlier, hash, what) {
    if (earlier?.request_hash !== hash) throw PaymentService.#mismatch(what);
  }

  /** Stripe for one request: all its calls together end within what the shutdown budget allows for (`Config.forceExitMs`). */
  #bounded() {
    return this.#provider().within(PaymentService.RECONCILE_BUDGET_MS + 2 * this.config.stripe.timeoutMs);
  }

  /**
   * Send a request that makes an object at Stripe, noted first: whatever happens to the answer, a
   * later retry knows that there may be one. A refusal says there is none, so the note goes.
   * @template T
   * @param {Parameters<PaymentStore['requestSent']>[0]} r @param {() => Promise<T>} fn @param {boolean} [restart]
   * @returns {Promise<T>}
   */
  async #send(r, fn, restart = false) {
    this.store.requestSent(r, this.now(), restart);
    try {
      return await this.#call(fn);
    } catch (err) {
      if (err instanceof PaymentError && err.statusCode < 500 && err.code !== 'IDEMPOTENCY_MISMATCH') this.store.requestDrop(r.id);
      throw err;
    }
  }

  /**
   * The intent an earlier create may have made, once Stripe can no longer be trusted to recognise its
   * key. Read from the list of intents around the time it was sent, which is complete at once (Stripe's
   * search is not). Null only when there certainly is none; otherwise it throws, and nothing is charged.
   * @param {string} id @param {import('../types.js').ProviderRequestRow} earlier @param {import('../net/stripe-client.js').StripeClient} stripe
   */
  async #findIntent(id, earlier, stripe) {
    const from = earlier.first_sent_at - PaymentService.ORPHAN_GRACE_MS;
    const to = earlier.last_sent_at + this.config.stripe.timeoutMs + PaymentService.ORPHAN_GRACE_MS;
    const listing = stripe.within(PaymentService.RECONCILE_BUDGET_MS);
    /** @type {any} */
    let found = null;
    let complete = false;
    for (let page = 0, after = ''; page < PaymentService.RECONCILE_PAGES && !complete; page++) {
      const r = await this.#call(() => listing.listPaymentIntents({ from, to, after }));
      for (const pi of r.items) if (pi.metadata?.atc_payment_id === id && (!found || PaymentStore.MONEY_INTENT.includes(String(pi.status)))) found = pi;
      complete = !r.more;
      after = String(r.items.at(-1)?.id ?? '');
    }
    if (found) return found;
    if (!complete || this.now() < to) throw new PaymentError('PROVIDER_ERROR', 'it is not certain yet whether an earlier request with this Idempotency-Key was carried out; nothing was charged now, retry in a few minutes');
    return null;
  }

  /**
   * An Idempotency-Key names one payment for good: with its row already here (the answer was lost, or
   * the stored one has expired) the same request of the same caller answers that payment again. With
   * only the note of an earlier request, Stripe is asked again under the same key while it is sure to
   * remember it, and later only after its list shows that no intent was made.
   *
   * `customerId` + `paymentMethodId` charge a saved method off-session (the answer is final, no
   * client secret to confirm); `capture: 'manual'` authorises only, see {@link capture}.
   * @param {{ amount: number, currency: string, description?: string, customerEmail?: string, metadata?: Record<string, string>, customerId?: string, paymentMethodId?: string, capture?: 'automatic'|'manual' }} input
   * @param {string} by @param {RequestKey} request
   */
  async create(input, by, request) {
    const stripe = this.#bounded();
    const currency = input.currency.toLowerCase();
    const captureMethod = input.capture ?? 'automatic';
    const id = PaymentService.deriveId('pay', request.key);
    const made = this.store.payment(id);
    const earlier = this.store.request(id);
    const seenAt = this.store.orphanOf(id)?.provider_id ?? null;
    if (made || earlier || seenAt) PaymentService.#sameRequest(earlier, request.hash, `payment ${id}`);
    if (made) {
      const current = await this.#call(() => stripe.retrievePaymentIntent(made.provider_id));
      return { payment: this.#applyIntent(this.get(id), current, null).payment, clientSecret: String(current.client_secret ?? '') };
    }
    const metadata = PaymentService.#metadata(input.metadata ?? {});
    const customer = input.customerId ? this.customer(input.customerId) : null;
    /** @type {any} */
    let intent = null;
    let restart = false;
    if (earlier) {
      // Checked when it was first sent; what it made then stands, whatever has changed here since.
      if (seenAt) intent = await this.#call(() => stripe.retrievePaymentIntent(seenAt));
      else if (customer?.anonymized_at || this.now() - earlier.first_sent_at >= PaymentService.STRIPE_KEY_MS) {
        intent = await this.#findIntent(id, earlier, stripe);
        restart = !intent;
      }
    }
    if (!intent) {
      if (customer?.anonymized_at) throw new PaymentError('INVALID_STATE', `customer ${customer.id} was anonymized and cannot be charged`);
      if (!earlier || restart) await this.#checkNew(input, currency, customer, stripe);
      const email = input.customerEmail ?? customer?.email ?? null;
      intent = await this.#send({ id, kind: 'payment', hash: request.hash, by }, () => stripe.createPaymentIntent({
        amount: input.amount, currency, description: input.description, receiptEmail: email, metadata: { ...metadata, atc_payment_id: id },
        customer: customer?.provider_id ?? null, paymentMethod: input.paymentMethodId ?? null, captureMethod,
      }, request.key), restart);
    }
    // Webhooks that came before this row could not be applied and will not come again: when there were
    // any (or this answer is a replay of a lost one), the intent as it is now decides, not the snapshot.
    for (let seen = 0, orphan; (orphan = this.store.orphan(String(intent.id))) && orphan.sightings > seen;) {
      seen = orphan.sightings;
      const providerId = String(intent.id);
      intent = await this.#call(() => stripe.retrievePaymentIntent(providerId));
    }
    const known = this.store.byProvider(String(intent.id));
    if (known) return { payment: known, clientSecret: String(intent.client_secret ?? '') };
    const now = this.now();
    // Read again: the customer may have been anonymized while Stripe was asked.
    const gone = customer !== null && Boolean(this.customer(customer.id).anonymized_at);
    /** @type {PaymentRow} */
    const p = {
      id, provider_id: String(intent.id), status: 'pending', provider_status: String(intent.status ?? ''),
      amount: input.amount, currency, amount_refunded: 0, description: gone ? '' : input.description ?? '', customer_email: gone ? null : input.customerEmail ?? customer?.email ?? null,
      metadata: gone ? '{}' : JSON.stringify(metadata), last_error: null, capture_method: captureMethod, amount_captured: null, customer_id: customer?.id ?? null, payment_method_id: input.paymentMethodId ?? null,
      created_by: by, created_at: now, updated_at: now,
    };
    this.store.tx(() => {
      this.store.insertPayment(p);
      this.store.dropOrphan(p.provider_id);
      this.#queue('payment.created', this.#event(p), now, p.id);
    });
    const after = this.#applyIntent(this.get(p.id), intent, null).payment;
    return { payment: gone ? await this.anonymize(p.id, by, stripe) : after, clientSecret: String(intent.client_secret ?? '') };
  }

  /**
   * Whether a payment may be asked for at all: currency, amount, and a saved method that belongs to its customer.
   * @param {{ amount: number, customerId?: string, paymentMethodId?: string }} input @param {string} currency @param {CustomerRow|null} customer @param {import('../net/stripe-client.js').StripeClient} stripe
   */
  async #checkNew(input, currency, customer, stripe) {
    const { maxAmount, currencies } = this.config.limits;
    if (!currencies.includes(currency)) throw new PaymentError('INVALID_ARGUMENT', `currency must be one of ${currencies.join(', ')}`);
    const minAmount = this.minAmount(currency);
    if (input.amount < minAmount || input.amount > maxAmount) throw new PaymentError('INVALID_ARGUMENT', `amount must be between ${minAmount} and ${maxAmount} (minor units of ${currency})`);
    if (input.paymentMethodId && !customer) throw new PaymentError('INVALID_ARGUMENT', 'paymentMethodId needs customerId: a saved method belongs to a customer');
    if (customer && input.paymentMethodId) await this.#methodOf(customer, input.paymentMethodId, stripe);
  }

  /** The smallest amount accepted for a currency: `MIN_AMOUNT` or Stripe's own minimum, whichever is higher. @param {string} currency */
  minAmount(currency) {
    return Math.max(this.config.limits.minAmount, PaymentService.PROVIDER_MINIMUMS[currency.toLowerCase()] ?? 0);
  }

  /**
   * Take the money of an authorised (`requires_capture`) payment: all of it, or `amount` of it with
   * the rest released to the card. One capture per payment; Stripe cancels what is not captured
   * within seven days (`payment_intent.canceled`, reason `automatic`). A retry whose first answer was
   * lost finds the payment already succeeded: Stripe replays the capture for the same key and refuses
   * another one (`INVALID_STATE`).
   * @param {string} id @param {{ amount?: number }} input @param {RequestKey} request
   */
  async capture(id, input, request) {
    const p = this.get(id);
    const maybeRetry = p.capture_method === 'manual' && PaymentState.paid(p.status);
    if (!PaymentState.capturable(p.status) && !maybeRetry) throw new PaymentError('INVALID_STATE', `a ${p.status} payment cannot be captured`);
    if (input.amount !== undefined && (input.amount <= 0 || input.amount > p.amount)) throw new PaymentError('INVALID_ARGUMENT', `amount must be between 1 and ${p.amount} (the authorised amount)`);
    const stripe = this.#provider();
    const intent = await this.#call(() => stripe.capturePaymentIntent(p.provider_id, input.amount, request.key));
    return this.#applyIntent(this.get(id), intent, null).payment;
  }

  /** Cancel at the provider; a canceled payment is returned as it is, also when only Stripe knew. @param {string} id */
  async cancel(id) {
    const p = this.get(id);
    if (p.status === 'canceled') return p;
    if (!PaymentState.cancelable(p.status)) throw new PaymentError('INVALID_STATE', `a ${p.status} payment cannot be canceled`);
    const stripe = this.#provider();
    let intent;
    try {
      intent = await this.#call(() => stripe.cancelPaymentIntent(p.provider_id));
    } catch (err) {
      if (!(err instanceof PaymentError) || err.code !== 'INVALID_STATE') throw err;
      // Stripe is further than this service: take its word, which is the wanted outcome when it is canceled.
      intent = await this.#call(() => stripe.retrievePaymentIntent(p.provider_id));
    }
    const after = this.#applyIntent(this.get(id), intent, null).payment;
    if (after.status !== 'canceled') throw new PaymentError('INVALID_STATE', `a ${after.status} payment cannot be canceled`);
    return after;
  }

  /** The Stripe client secret of a payment, fetched fresh (it is never stored). @param {string} id */
  async clientSecret(id) {
    const p = this.get(id);
    const intent = await this.#call(() => this.#provider().retrievePaymentIntent(p.provider_id));
    return String(intent.client_secret ?? '');
  }

  /** Read the intent from the provider and apply its status (when webhooks were missed). @param {string} id @param {import('../net/stripe-client.js').StripeClient} [stripe] */
  async sync(id, stripe = this.#provider().within(PaymentService.RECONCILE_BUDGET_MS)) {
    const p = this.get(id);
    const intent = await this.#call(() => stripe.retrievePaymentIntent(p.provider_id));
    const r = this.#applyIntent(this.get(id), intent, null);
    let refundsChanged = false;
    for (const re of await this.#call(() => stripe.listRefunds(p.provider_id))) if (this.#applyProviderRefund(re, null).outcome === 'applied') refundsChanged = true;
    // Refund rows are the record of what Stripe settled; the payment's refunded amount and status are
    // derived from them again here, so a refund that was applied while the payment had not yet
    // reached `succeeded` (out-of-order webhooks) is caught up without depending on row transitions.
    const rederived = this.store.tx(() => this.#rederiveRefunded(id, this.now()));
    return { payment: this.get(id), changed: r.applied || refundsChanged || rederived };
  }

  /**
   * Set `amount_refunded`/status from the succeeded refund rows of a payment that has been paid.
   * Inside the caller's transaction. Returns whether anything changed. Forward (more refunded) and
   * backward (a settled refund later failed) alike, as the refund rows are the record.
   * @param {string} id @param {number} now
   */
  #rederiveRefunded(id, now) {
    const p = /** @type {PaymentRow} */ (this.store.payment(id));
    if (!PaymentState.paid(p.status)) return false;
    const paid = PaymentService.paidAmount(p);
    const refunded = Math.min(paid, this.store.succeededRefunded(p.id));
    const status = PaymentState.paidWith(paid, refunded);
    if (refunded === p.amount_refunded && status === p.status) return false;
    if (status !== p.status && !PaymentState.can(p.status, status) && !PaymentState.reversible(p.status, status)) return false;
    this.store.setRefunded(p.id, status, refunded, now);
    const after = /** @type {PaymentRow} */ (this.store.payment(p.id));
    this.#queue(`payment.${status}`, this.#event(after), now, p.id);
    return true;
  }

  /**
   * Remove the person from a payment: customer e-mail, description and metadata are cleared here and
   * at Stripe (receipt e-mail, description, metadata keys), and so are the local copies: dispute
   * evidence, stored idempotency answers, queued and delivered outbox events. Amounts, status and the
   * ledger stay; evidence already sent to Stripe stays there. The metadata keys are those Stripe has,
   * not only those known here. The provider is called first, so a failure leaves everything as it was.
   * Irreversible.
   * @param {string} id @param {string} by @param {import('../net/stripe-client.js').StripeClient} [stripe]
   */
  async anonymize(id, by, stripe = this.#provider()) {
    const p = this.get(id);
    await this.#clearIntent(await this.#call(() => stripe.retrievePaymentIntent(p.provider_id)), stripe);
    this.store.tx(() => { this.store.anonymize(p.id, this.now()); });
    this.audit?.record({ action: 'atc-payments.payment.anonymize', actor: { type: 'apikey', id: by }, target: { type: 'payment', id: p.id } });
    return this.get(id);
  }

  /** The metadata keys a caller put on an intent, not the ones of this service. @param {any} intent */
  static #callerKeys(intent) { return Object.keys(intent.metadata ?? {}).filter((k) => !k.startsWith('atc_')); }

  /** Clear the person from an intent at Stripe. @param {any} intent @param {import('../net/stripe-client.js').StripeClient} stripe */
  #clearIntent(intent, stripe) {
    return this.#call(() => stripe.clearPersonalData(String(intent.id), PaymentService.#callerKeys(intent)));
  }

  /**
   * Compare the payments created in a window with what Stripe says (status and refunded amount), and
   * what Stripe has in that window with the payments here: an intent of this service that holds or
   * moved money and has no payment row is an orphan (listed once it is {@link ORPHAN_GRACE_MS} old,
   * a create may still be running before that). `repair` syncs every differing payment as it is found
   * and adopts orphans. At most 200 payments per call, oldest first. The whole call, listing, checks,
   * repairs and payouts together, ends within {@link RECONCILE_BUDGET_MS}: when a bound cuts the
   * window, `truncated` is true and `nextFrom` is where the next call should start. A step that fails
   * is reported in `errors` and does not lose the rest; only a call in which nothing worked throws.
   * With `payouts`, the provider's payouts are mirrored and the balance compared too ({@link balance}).
   * @param {{ from: number, to: number, repair?: boolean, payouts?: boolean, by?: string }} o
   */
  async reconcile({ from, to, repair = false, payouts = false, by = 'atc-payments' }) {
    const budget = PaymentService.RECONCILE_BUDGET_MS;
    const stripe = this.#provider().within(budget);
    const started = this.now();
    /** @type {{ step: 'provider'|'adopt'|'check'|'repair'|'payouts', id: string|null, code: string, message: string }[]} */
    const errors = [];
    let worked = false;
    /** @type {PaymentError|null} */
    let first = null;
    /** @template T @param {'provider'|'adopt'|'check'|'repair'|'payouts'} step @param {string|null} id @param {() => Promise<T>} fn @returns {Promise<{ ok: true, value: T }|{ ok: false, transient: boolean }>} */
    const attempt = async (step, id, fn) => {
      try {
        const value = await fn();
        worked = true;
        return { ok: true, value };
      } catch (err) {
        if (!(err instanceof PaymentError)) throw err;
        first ??= err;
        errors.push({ step, id, code: err.code, message: err.message });
        return { ok: false, transient: err.code === 'PROVIDER_ERROR' };
      }
    };

    // Stripe's side first, on at most half the time: adopted payments are then checked like any other.
    const listing = this.#provider().within(budget / 2);
    const provider = { listed: 0, truncated: false };
    /** @type {{ providerId: string, paymentId: string, status: string, amount: number, currency: string, createdAt: string, adopted: boolean }[]} */
    const orphans = [];
    for (let page = 0, after = ''; ; page++) {
      if (page > 0 && (page >= PaymentService.RECONCILE_PAGES || this.now() - started >= budget / 2)) { provider.truncated = true; break; }
      const r = await attempt('provider', null, () => this.#call(() => listing.listPaymentIntents({ from, to, after })));
      if (!r.ok) { provider.truncated = true; break; }
      provider.listed += r.value.items.length;
      for (const intent of r.value.items) {
        if (!this.#isOrphan(intent) || Number(intent.created) * 1000 > this.now() - PaymentService.ORPHAN_GRACE_MS) continue;
        this.#noteOrphan(intent);
        const o = { providerId: String(intent.id), paymentId: String(intent.metadata.atc_payment_id), status: String(intent.status), amount: Number(intent.amount), currency: String(intent.currency), createdAt: new Date(Number(intent.created) * 1000).toISOString(), adopted: false };
        orphans.push(o);
        if (!repair) continue;
        const a = await attempt('adopt', o.providerId, () => this.#adopt(o.providerId, by, stripe));
        if (a.ok) { o.adopted = true; o.paymentId = a.value.id; }
      }
      if (!r.value.more) break;
      after = String(r.value.items.at(-1).id);
    }

    const rows = this.store.inWindow(from, to, PaymentService.RECONCILE_MAX + 1);
    /** @type {{ id: string, local: { status: string, amountRefunded: number }, provider: { status: string, amountRefunded: number } }[]} */
    const mismatches = [];
    let checked = 0;
    let repaired = 0;
    let visited = 0;
    /** Transient failures in a row up to the current payment: Stripe is not answering, so stop and resume there. */
    let failing = 0;
    for (const p of rows.slice(0, PaymentService.RECONCILE_MAX)) {
      if (visited > 0 && this.now() - started >= budget) break;
      const r = await attempt('check', p.id, () => this.#compare(p, stripe));
      visited++;
      if (!r.ok) {
        failing = r.transient ? failing + 1 : 0;
        if (failing >= PaymentService.RECONCILE_MAX_FAILURES) break;
        continue;
      }
      failing = 0;
      checked++;
      if (!r.value) continue;
      mismatches.push(r.value);
      if (repair && (await attempt('repair', p.id, () => this.sync(p.id, stripe))).ok) repaired++;
    }
    const resume = rows[visited - failing];
    const truncated = (visited < rows.length || failing > 0) && resume !== undefined;
    const done = rows[visited - failing - 1];
    const payoutReport = payouts ? await attempt('payouts', null, async () => ({ synced: await this.syncPayouts(stripe), balance: await this.balance(stripe) })) : null;
    if (!worked && first) throw first;
    return {
      checked, truncated, nextFrom: truncated ? Math.min(resume.created_at, done ? done.created_at + 1 : Infinity) : null, mismatches, repaired,
      orphans, provider, errors, payouts: payoutReport?.ok ? payoutReport.value : null,
    };
  }

  /** The difference between a payment here and at Stripe, or null when they agree. @param {PaymentRow} p @param {import('../net/stripe-client.js').StripeClient} stripe */
  async #compare(p, stripe) {
    const intent = await this.#call(() => stripe.retrievePaymentIntent(p.provider_id));
    const refunds = await this.#call(() => stripe.listRefunds(p.provider_id));
    const providerRefunded = refunds.filter((r) => r.status === 'succeeded').reduce((a, r) => a + Number(r.amount), 0);
    const providerStatus = PaymentState.fromProvider(String(intent.status ?? '')) ?? String(intent.status);
    const received = Number(intent.amount_received);
    const paid = Number.isInteger(received) && received > 0 ? received : p.amount;
    const effective = providerStatus === 'succeeded' ? PaymentState.paidWith(paid, providerRefunded) : providerStatus;
    // Read again: a webhook may have moved the payment while Stripe was asked.
    const cur = this.get(p.id);
    if (effective === cur.status && providerRefunded === cur.amount_refunded) return null;
    return { id: p.id, local: { status: cur.status, amountRefunded: cur.amount_refunded }, provider: { status: effective, amountRefunded: providerRefunded } };
  }

  // ---- orphans: intents of this service without a payment here

  /** Whether an intent carries this service's metadata. @param {any} intent */
  static #ours(intent) {
    return PaymentService.PAYMENT_ID.test(String(intent.metadata?.atc_payment_id ?? ''));
  }

  /** @param {any} intent */
  #isOrphan(intent) {
    return PaymentService.#ours(intent) && PaymentStore.MONEY_INTENT.includes(String(intent.status)) && !this.store.byProvider(String(intent.id));
  }

  /** Remember an orphan (or its newer status); an intent without money on it is only followed, never started. @param {any} intent */
  #noteOrphan(intent) {
    if (!PaymentStore.MONEY_INTENT.includes(String(intent.status)) && !this.store.orphan(String(intent.id))) return;
    this.store.upsertOrphan({ providerId: String(intent.id), paymentId: String(intent.metadata.atc_payment_id), status: String(intent.status), amount: Number(intent.amount ?? 0), currency: String(intent.currency ?? ''), created: Number(intent.created ?? 0) * 1000 }, this.now());
  }

  /**
   * Give an orphan its payment row, from what Stripe holds, then sync it (status, captured amount,
   * refunds). It keeps the id its metadata names, so the caller's retry with the same
   * Idempotency-Key finds it.
   * @param {string} providerId @param {string} by @param {import('../net/stripe-client.js').StripeClient} stripe
   */
  async #adopt(providerId, by, stripe) {
    const intent = await this.#call(() => stripe.retrievePaymentIntent(providerId));
    const known = this.store.byProvider(providerId);
    if (known) return known;
    const named = String(intent.metadata?.atc_payment_id ?? '');
    const now = this.now();
    const customer = intent.customer ? this.store.customerByProvider(String(intent.customer)) : undefined;
    // What Stripe still has of an anonymized customer must not come back here.
    const gone = Boolean(customer?.anonymized_at);
    /** @type {PaymentRow} */
    const p = {
      id: PaymentService.PAYMENT_ID.test(named) && !this.store.payment(named) ? named : PaymentService.deriveId('pay', providerId), provider_id: providerId, status: 'pending', provider_status: String(intent.status ?? ''),
      amount: Number(intent.amount), currency: String(intent.currency), amount_refunded: 0, description: gone ? '' : String(intent.description ?? ''), customer_email: !gone && intent.receipt_email ? String(intent.receipt_email) : null,
      metadata: JSON.stringify(gone ? {} : Object.fromEntries(PaymentService.#callerKeys(intent).map((k) => [k, intent.metadata[k]]))), last_error: null, capture_method: intent.capture_method === 'manual' ? 'manual' : 'automatic', amount_captured: null,
      customer_id: customer?.id ?? null, payment_method_id: customer && intent.payment_method ? String(intent.payment_method) : null, created_by: 'stripe', created_at: Number(intent.created) * 1000, updated_at: now,
    };
    this.store.tx(() => {
      this.store.insertPayment(p);
      this.store.dropOrphan(providerId);
      this.#queue('payment.created', this.#event(p), now, p.id);
      this.audit?.record({ action: 'atc-payments.payment.adopt', actor: { type: 'apikey', id: by }, target: { type: 'payment', id: p.id }, meta: { provider: providerId, amount: p.amount, currency: p.currency, status: p.provider_status } });
    });
    this.#applyIntent(p, intent, null);
    if (gone) await this.anonymize(p.id, by, stripe);
    return (await this.sync(p.id, stripe)).payment;
  }

  // ---- customers and saved payment methods

  /** @param {string} id @returns {CustomerRow} */
  customer(id) {
    const c = this.store.customer(id);
    if (!c) throw new PaymentError('CUSTOMER_NOT_FOUND', `no customer "${id}"`);
    return c;
  }

  /**
   * A Stripe Customer to hold saved payment methods.
   * @param {{ email?: string, name?: string, metadata?: Record<string, string> }} input @param {string} by @param {RequestKey} request
   */
  async createCustomer(input, by, request) {
    const stripe = this.#bounded();
    const metadata = PaymentService.#metadata(input.metadata ?? {});
    const id = PaymentService.deriveId('cst', request.key);
    const made = this.store.customer(id);
    const earlier = this.store.request(id);
    if (made || earlier) PaymentService.#sameRequest(earlier, request.hash, `customer ${id}`);
    if (made) return made;
    const cus = await this.#send({ id, kind: 'customer', hash: request.hash, by }, () => stripe.createCustomer({ email: input.email ?? null, name: input.name ?? null, metadata: { ...metadata, atc_customer_id: id } }, request.key));
    const known = this.store.customerByProvider(String(cus.id));
    if (known) return known;
    const now = this.now();
    /** @type {CustomerRow} */
    const c = { id, provider_id: String(cus.id), email: input.email ?? null, name: input.name ?? null, metadata: JSON.stringify(metadata), created_by: by, created_at: now, updated_at: now };
    this.store.tx(() => { this.store.insertCustomer(c); });
    return c;
  }

  /**
   * Remove the person from a customer: e-mail, name and metadata here and at Stripe, the saved payment
   * methods (detached), every payment of the customer ({@link anonymize}) and the intents Stripe has of
   * this service for it without a payment here. Bounded by
   * {@link RECONCILE_BUDGET_MS}: `remaining` payments are left for another call, which goes on where
   * this one stopped, as does a call after a provider failure. Irreversible; the customer can no
   * longer be charged.
   * @param {string} id @param {string} by
   */
  async anonymizeCustomer(id, by) {
    const c = this.customer(id);
    const started = this.now();
    const stripe = this.#provider().within(PaymentService.RECONCILE_BUDGET_MS);
    await this.#call(() => stripe.clearCustomer(c.provider_id, Object.keys(JSON.parse(c.metadata))));
    const methods = await this.#call(() => stripe.listPaymentMethods(c.provider_id));
    for (const pm of methods) await this.#call(() => stripe.detachPaymentMethod(String(pm.id)));
    if (!c.anonymized_at) this.store.tx(() => { this.store.anonymizeCustomer(id, this.now()); });
    const left = this.store.customerPaymentsLeft(id);
    let anonymized = 0;
    for (const pid of left) {
      if (this.now() - started >= PaymentService.RECONCILE_BUDGET_MS) break;
      await this.anonymize(pid, by, stripe);
      anonymized++;
    }
    let remaining = left.length - anonymized;
    // Intents whose payment row was never written; what is still being created is cleared by create() itself.
    for (let page = 0, after = ''; remaining === 0; page++) {
      if (page >= PaymentService.RECONCILE_PAGES || this.now() - started >= PaymentService.RECONCILE_BUDGET_MS) { remaining = 1; break; }
      const r = await this.#call(() => stripe.listPaymentIntents({ customer: c.provider_id, after }));
      for (const pi of r.items) {
        if (!PaymentService.#ours(pi) || this.store.byProvider(String(pi.id)) || !(pi.receipt_email || pi.description || PaymentService.#callerKeys(pi).length)) continue;
        await this.#clearIntent(pi, stripe);
        anonymized++;
      }
      if (!r.more) break;
      after = String(r.items.at(-1).id);
    }
    return { customer: this.customer(id), paymentMethodsDetached: methods.length, paymentsAnonymized: anonymized, remaining };
  }

  /**
   * A SetupIntent the browser confirms (Stripe.js `confirmSetup`) to save a payment method on the customer
   * for off-session charges. The client secret is answered once and never stored, and only to the
   * caller who asked first under this key: Stripe replays the same secret for a day.
   * @param {string} customerId @param {string} by @param {RequestKey} request
   */
  async createSetupIntent(customerId, by, request) {
    const c = this.customer(customerId);
    if (c.anonymized_at) throw new PaymentError('INVALID_STATE', `customer ${c.id} was anonymized and takes no payment methods`);
    const id = PaymentService.deriveId('set', request.key);
    const earlier = this.store.request(id);
    if (earlier) PaymentService.#sameRequest(earlier, request.hash, 'a setup intent');
    const stripe = this.#bounded();
    const si = await this.#send({ id, kind: 'setup', hash: request.hash, by }, () => stripe.createSetupIntent(c.provider_id, { atc_customer_id: c.id }, request.key));
    if (this.customer(customerId).anonymized_at) throw new PaymentError('INVALID_STATE', `customer ${c.id} was anonymized and takes no payment methods`);
    return { setupIntent: { id: String(si.id), status: String(si.status ?? ''), customerId: c.id }, clientSecret: String(si.client_secret ?? '') };
  }

  /** Saved methods of a customer, read live from the provider. @param {string} customerId @returns {Promise<PaymentMethod[]>} */
  async paymentMethods(customerId) {
    const c = this.customer(customerId);
    const stripe = this.#provider();
    const list = await this.#call(() => stripe.listPaymentMethods(c.provider_id));
    return list.map(PaymentService.#method);
  }

  /** Unlink a saved method; it can no longer be charged. @param {string} customerId @param {string} pmId */
  async detachPaymentMethod(customerId, pmId) {
    const c = this.customer(customerId);
    await this.#methodOf(c, pmId);
    const pm = await this.#call(() => this.#provider().detachPaymentMethod(pmId));
    return PaymentService.#method(pm);
  }

  /** The provider's payment method, which must belong to the customer. @param {CustomerRow} c @param {string} pmId @param {import('../net/stripe-client.js').StripeClient} [stripe] */
  async #methodOf(c, pmId, stripe = this.#provider()) {
    let pm;
    try {
      pm = await this.#call(() => stripe.retrievePaymentMethod(pmId));
    } catch (err) {
      if (err instanceof PaymentError && err.code === 'PROVIDER_REJECTED' && err.details?.providerStatus === 404) throw new PaymentError('PAYMENT_METHOD_NOT_FOUND', `no payment method "${pmId}" on customer ${c.id}`);
      throw err;
    }
    if (String(pm.customer ?? '') !== c.provider_id) throw new PaymentError('PAYMENT_METHOD_NOT_FOUND', `no payment method "${pmId}" on customer ${c.id}`);
    return pm;
  }

  /** @param {any} pm @returns {PaymentMethod} */
  static #method(pm) {
    const card = pm.card ?? null;
    return { id: String(pm.id), type: String(pm.type ?? ''), brand: card?.brand ? String(card.brand) : null, last4: card?.last4 ? String(card.last4) : null, expMonth: card?.exp_month ? Number(card.exp_month) : null, expYear: card?.exp_year ? Number(card.exp_year) : null, createdAt: pm.created ? Number(pm.created) * 1000 : null };
  }

  // ---- payouts, balance and alerts

  /**
   * Mirror the provider's newest payouts (one page of 100: statuses of recent payouts change from
   * pending to paid or failed, so the page is re-read each time). Returns how many rows were written.
   * @param {import('../net/stripe-client.js').StripeClient} [stripe]
   */
  async syncPayouts(stripe = this.#provider()) {
    const list = await this.#call(() => stripe.listPayouts(100));
    const now = this.now();
    this.store.tx(() => {
      for (const po of list) {
        this.store.upsertPayout({ id: String(po.id), amount: Number(po.amount), currency: String(po.currency), status: String(po.status ?? ''), type: po.type ? String(po.type) : null, method: po.method ? String(po.method) : null, description: po.description ? String(po.description).slice(0, 500) : null, arrival_date: po.arrival_date ? Number(po.arrival_date) * 1000 : null, provider_created: Number(po.created) * 1000, synced_at: now });
      }
      this.store.setMeta('payouts_synced_at', String(now));
    });
    return list.length;
  }

  /** When payouts were last mirrored, or null. */
  payoutsSyncedAt() {
    const v = this.store.meta('payouts_synced_at');
    return v === null ? null : Number(v);
  }

  /**
   * The provider's balance (available + pending, live) next to the ledger net per currency. `delta`
   * is provider minus ledger: fees, payouts already made and anything not recorded here.
   * @param {import('../net/stripe-client.js').StripeClient} [stripe]
   */
  async balance(stripe = this.#provider()) {
    const b = await this.#call(() => stripe.retrieveBalance());
    /** @type {Map<string, { available: number, pending: number }>} */
    const byCurrency = new Map();
    const bucket = (/** @type {string} */ c) => { const k = c.toLowerCase(); if (!byCurrency.has(k)) byCurrency.set(k, { available: 0, pending: 0 }); return /** @type {{ available: number, pending: number }} */ (byCurrency.get(k)); };
    for (const a of Array.isArray(b.available) ? b.available : []) bucket(String(a.currency)).available += Number(a.amount);
    for (const a of Array.isArray(b.pending) ? b.pending : []) bucket(String(a.currency)).pending += Number(a.amount);
    const ledger = new Map(this.store.balance().map((l) => [l.currency, l.net]));
    for (const c of ledger.keys()) bucket(c);
    return {
      checkedAt: new Date(this.now()).toISOString(),
      currencies: [...byCurrency.entries()].sort(([a], [b2]) => a.localeCompare(b2)).map(([currency, v]) => ({ currency, provider: { available: v.available, pending: v.pending, total: v.available + v.pending }, ledgerNet: ledger.get(currency) ?? 0, delta: v.available + v.pending - (ledger.get(currency) ?? 0) })),
    };
  }

  /**
   * One pass of the operator alerts (the application runs it every minute):
   * - `dispute.evidence_due`: an open dispute whose evidence is due within `DISPUTE_WARN_HOURS`, once
   *   per dispute (`due_warned_at`), with the operational event `ops.payments.dispute_due`;
   * - `webhook.silent`: payments were created in the last `WEBHOOK_SILENCE_MINUTES` but no provider
   *   webhook arrived in that time while the endpoint is configured; once per silence (the next
   *   webhook re-arms it), with `ops.payments.webhook_silent`;
   * - `payment.orphaned`: Stripe holds or took money on an intent of this service that has had no
   *   payment here for {@link ORPHAN_GRACE_MS}, once per intent, with `ops.payments.orphan_intent`.
   *   `reconcile` with `repair` adopts it.
   */
  alerts() {
    const now = this.now();
    const { disputeWarnHours, webhookSilenceMinutes } = this.config.alerts;
    let disputesWarned = 0;
    for (const d of this.store.disputesDue(now + disputeWarnHours * 3_600_000)) {
      this.store.tx(() => {
        this.store.disputeWarned(d.id, now);
        const data = { dispute: { id: d.id, status: d.status, reason: d.reason, amount: d.amount, currency: d.currency, evidenceDueBy: new Date(Number(d.evidence_due_by)).toISOString() }, payment: { id: d.payment_id } };
        this.#queue('dispute.evidence_due', data, now, d.payment_id);
        this.ops.publish('ops.payments.dispute_due', { source: 'atc-payments', subject: d.id, evidenceDueBy: data.dispute.evidenceDueBy, ...data });
      });
      disputesWarned++;
    }
    let webhookSilent = false;
    const silenceMs = webhookSilenceMinutes * 60_000;
    const lastWebhookAt = this.store.lastEventAt();
    if (this.config.stripe.webhookSecret && (lastWebhookAt === null || lastWebhookAt <= now - silenceMs)) {
      const created = this.store.createdSince(now - silenceMs);
      const alertedAt = Number(this.store.meta('webhook_silent_alerted_at') ?? 0);
      // Re-armed by any webhook after the last alert; otherwise one alert per silence.
      const armed = alertedAt === 0 || (lastWebhookAt !== null && lastWebhookAt > alertedAt);
      if (created > 0 && armed) {
        this.store.tx(() => {
          const data = { lastWebhookAt: lastWebhookAt === null ? null : new Date(lastWebhookAt).toISOString(), paymentsCreated: created, silenceMinutes: webhookSilenceMinutes };
          this.#queue('webhook.silent', data, now, null);
          this.ops.publish('ops.payments.webhook_silent', { source: 'atc-payments', ...data });
          this.store.setMeta('webhook_silent_alerted_at', String(now));
        });
        webhookSilent = true;
      }
    }
    let orphansAlerted = 0;
    for (const o of this.store.orphansStanding(now - PaymentService.ORPHAN_GRACE_MS)) {
      if (o.alerted_at !== null) continue;
      this.store.tx(() => {
        const data = { providerId: o.provider_id, paymentId: o.payment_id, status: o.status, amount: o.amount, currency: o.currency, createdAt: new Date(o.provider_created).toISOString() };
        this.#queue('payment.orphaned', data, now, o.payment_id);
        this.ops.publish('ops.payments.orphan_intent', { source: 'atc-payments', subject: o.provider_id, ...data });
        this.store.orphanAlerted(o.provider_id, now);
      });
      orphansAlerted++;
    }
    return { disputesWarned, webhookSilent, orphansAlerted };
  }

  /** Facts the metrics and stats expose about the alerts. */
  alertState() {
    const now = this.now();
    const last = this.store.lastEventAt();
    return { orphanIntents: this.store.orphansStanding(now - PaymentService.ORPHAN_GRACE_MS).length, disputesDueSoon: this.store.disputesDueCount(now + this.config.alerts.disputeWarnHours * 3_600_000), webhookLastReceivedAt: last, webhookLastReceivedSeconds: last === null ? null : Math.max(0, Math.round((now - last) / 1000)) };
  }

  /** What was actually taken: the captured amount of a manual capture, else the full amount. @param {PaymentRow} p */
  static paidAmount(p) {
    return p.amount_captured ?? p.amount;
  }

  /** What can still be refunded: the paid amount minus settled and pending refunds; 0 for unpaid payments. @param {PaymentRow} p */
  refundable(p) {
    return PaymentState.refundable(p.status) ? PaymentService.paidAmount(p) - p.amount_refunded - this.store.pendingRefunded(p.id) : 0;
  }

  /**
   * Refund all that is left, or `amount` of it. The amount is written down before Stripe is asked, so
   * a retry under the same key repeats the first request even when "all that is left" has changed
   * since. Stripe's refunds of the payment are always read first: a refund it already made under this
   * id is answered, not made again, however long ago that was and whatever is known of it here.
   * @param {string} id @param {{ amount?: number, reason?: string }} input @param {string} by @param {RequestKey} request
   * @returns {Promise<{ refund: RefundRow, payment: PaymentRow }>}
   */
  async refund(id, input, by, request) {
    const p = this.get(id);
    const rid = PaymentService.deriveId('rf', request.key);
    const earlier = this.store.request(rid);
    if (earlier) PaymentService.#sameRequest(earlier, request.hash, `refund ${rid}`);
    // Known from Stripe alone (after a restore): what it says must fit what is asked.
    const fits = (/** @type {{ amount: number, reason: string|null }} */ r) => {
      if (!earlier && ((input.amount !== undefined && input.amount !== r.amount) || (input.reason ?? null) !== r.reason)) throw PaymentService.#mismatch(`refund ${rid}`);
    };
    const made = this.store.refund(rid);
    if (made) {
      if (made.payment_id !== p.id) throw PaymentService.#mismatch(`refund ${rid} of payment ${made.payment_id}`);
      fits(made);
      return { refund: made, payment: p };
    }
    if (input.reason && !PaymentService.REFUND_REASONS.includes(input.reason)) throw new PaymentError('INVALID_ARGUMENT', `reason must be one of ${PaymentService.REFUND_REASONS.join(', ')}`);
    // A retry was allowed the first time; now Stripe decides, with the amount asked then.
    if (!earlier) this.#refundAmount(p, input.amount);
    const stripe = this.#bounded();
    let re = (await this.#call(() => stripe.listRefunds(p.provider_id))).find((r) => r.metadata?.atc_refund_id === rid);
    if (re) fits({ amount: Number(re.amount), reason: re.reason ?? null });
    else {
      // Read again: another refund may have been made while Stripe was asked.
      const amount = earlier?.amount ?? this.#refundAmount(this.get(id), input.amount);
      re = await this.#send({ id: rid, kind: 'refund', hash: request.hash, amount, by }, () => stripe.createRefund({ paymentIntent: p.provider_id, amount, reason: input.reason, metadata: { atc_payment_id: p.id, atc_refund_id: rid } }, request.key));
    }
    const found = re;
    if (!this.store.refundByProvider(String(found.id))) {
      const now = this.now();
      this.store.tx(() => {
        this.store.insertRefund({ id: rid, payment_id: p.id, provider_id: String(found.id), status: 'pending', amount: Number(found.amount), reason: input.reason ?? null, failure_reason: null, created_by: by, created_at: now, updated_at: now });
      });
    }
    this.#applyProviderRefund(found, null);
    const refund = /** @type {RefundRow} */ (this.store.refundByProvider(String(found.id)));
    return { refund, payment: this.get(p.id) };
  }

  /** What a new refund may take: `asked`, or all that is left. @param {PaymentRow} p @param {number|undefined} asked */
  #refundAmount(p, asked) {
    if (!PaymentState.refundable(p.status)) throw new PaymentError('INVALID_STATE', `a ${p.status} payment cannot be refunded`);
    const remaining = this.refundable(p);
    const amount = asked ?? remaining;
    if (amount <= 0 || amount > remaining) throw new PaymentError('AMOUNT_EXCEEDS_REMAINING', `at most ${remaining} can be refunded`, { remaining });
    return amount;
  }

  /**
   * Verify and apply one webhook delivery. Synchronous after verification, so two deliveries of the
   * same event cannot interleave.
   * @param {string} raw @param {string|undefined} signature @param {{ ip?: string }} [ctx]
   * @returns {{ id: string, type: string, outcome: 'applied'|'ignored'|'unknown'|'duplicate' }}
   */
  webhook(raw, signature, ctx = {}) {
    const secret = this.config.stripe.webhookSecret;
    if (!secret) throw new PaymentError('WEBHOOK_DISABLED', 'STRIPE_WEBHOOK_SECRET is not set; webhooks are disabled');
    const v = StripeSignature.verify(signature, raw, secret, { nowSec: Math.floor(this.now() / 1000), toleranceSec: this.config.stripe.toleranceSec });
    if (!v.ok) {
      this.audit?.record({ action: 'atc-payments.webhook.rejected', outcome: 'denied', actor: { type: 'provider', id: 'stripe' }, ip: ctx.ip, meta: { reason: v.reason } });
      throw new PaymentError('INVALID_SIGNATURE', v.reason);
    }
    /** @type {any} */
    let event;
    try { event = JSON.parse(raw); } catch { throw new PaymentError('INVALID_ARGUMENT', 'webhook body is not JSON'); }
    const eventId = String(event?.id ?? '');
    const type = String(event?.type ?? '');
    if (!/^evt_[A-Za-z0-9]{6,}$/.test(eventId) || !type) throw new PaymentError('INVALID_ARGUMENT', 'webhook body is not a Stripe event');
    if (this.store.eventSeen(eventId)) return { id: eventId, type, outcome: 'duplicate' };
    const obj = event.data?.object ?? {};
    const actor = { eventId, type, at: Number(event.created) > 0 ? Number(event.created) * 1000 : PaymentStore.wholeSecond(this.now()) };
    /** @type {{ outcome: 'applied'|'ignored'|'unknown', paymentId: string|null, detail: string|null }} */
    let r = { outcome: 'ignored', paymentId: null, detail: 'event type not handled' };
    if (type.startsWith('payment_intent.') && obj.object === 'payment_intent') {
      const p = this.store.byProvider(String(obj.id));
      if (!p && PaymentService.#ours(obj)) {
        // Either its create is still running (and will read the intent again), or its row was lost: see alerts().
        this.#noteOrphan(obj);
        r = { outcome: 'unknown', paymentId: null, detail: `payment intent of this service without a payment here (${String(obj.metadata.atc_payment_id)})` };
      } else if (!p) r = { outcome: 'unknown', paymentId: null, detail: 'payment intent not created through this service' };
      else {
        const a = this.#applyIntent(p, obj, actor);
        r = { outcome: a.applied ? 'applied' : 'ignored', paymentId: p.id, detail: a.detail };
      }
    } else if (type.startsWith('charge.dispute.') && obj.object === 'dispute') {
      // A dispute does not move the payment's state; the money side is Stripe's to settle. It is announced so a person looks.
      const p = this.store.byProvider(String(obj.payment_intent ?? ''));
      if (!p) r = { outcome: 'unknown', paymentId: null, detail: 'dispute of a payment not created through this service' };
      else {
        r = this.#applyDispute(p, obj, actor, actor.at);
      }
    } else if (type.startsWith('refund.') && obj.object === 'refund') {
      const a = this.#applyProviderRefund(obj, actor);
      r = { outcome: a.outcome, paymentId: a.paymentId, detail: a.detail };
    }
    this.store.eventInsert(eventId, type, r.paymentId, r.outcome, r.detail, this.now());
    return { id: eventId, type, outcome: r.outcome };
  }

  /**
   * Mirror a dispute event. Stripe delivers events in any order: one older than what is stored changes
   * neither the status nor the deadline (in the same second, a closed dispute stays closed). The money
   * side does not depend on order: a withdrawal or reinstatement is one ledger entry per dispute.
   * @param {PaymentRow} p @param {any} dp @param {{ eventId: string, type: string }} source @param {number} at When Stripe created the event.
   * @returns {{ outcome: 'applied'|'ignored', paymentId: string, detail: string }}
   */
  #applyDispute(p, dp, source, at) {
    const id = String(dp.id);
    const status = String(dp.status ?? '');
    const amount = Number(dp.amount ?? 0);
    const currency = String(dp.currency ?? p.currency);
    const cur = this.store.dispute(id);
    const closed = (/** @type {string} */ v) => PaymentService.CLOSED_DISPUTE.includes(v);
    const stale = cur !== undefined && (at < cur.status_at || (at === cur.status_at && closed(cur.status) && !closed(status)));
    const now = this.now();
    return this.store.tx(() => {
      if (!stale) this.store.upsertDispute({ id, paymentId: p.id, amount, currency, reason: String(dp.reason ?? ''), status, statusAt: at, dueBy: dp.evidence_details?.due_by ? Number(dp.evidence_details.due_by) * 1000 : null }, now);
      let moved = false;
      if (source.type === 'charge.dispute.funds_withdrawn') moved = this.store.ledger(p.id, 'dispute', -amount, currency, id, now);
      if (source.type === 'charge.dispute.funds_reinstated') moved = this.store.ledger(p.id, 'dispute_reversal', amount, currency, id, now);
      if (stale && !moved) return { outcome: 'ignored', paymentId: p.id, detail: `older than the stored dispute status ${cur.status}` };
      const standing = stale ? cur.status : status;
      this.#queue('payment.disputed', { id: p.id, dispute: { id, status: standing, reason: String(dp.reason ?? ''), amount, currency, event: source.type } }, now, p.id);
      this.audit?.record({ action: 'atc-payments.payment.disputed', actor: { type: 'provider', id: 'stripe' }, target: { type: 'payment', id: p.id }, meta: { event: source.type, eventId: source.eventId, reason: String(dp.reason ?? ''), status: standing } });
      return { outcome: 'applied', paymentId: p.id, detail: `dispute ${standing}` };
    });
  }

  /** Drop expired idempotency keys, old provider events, delivered and dead outbox rows, and orphans nobody has seen for as long. */
  maintain() {
    const now = this.now();
    const old = now - this.config.limits.eventRetentionDays * 86_400_000;
    const expired = now - this.config.limits.idempotencyHours * 3_600_000;
    return {
      // The note of a setup intent guards its secret for as long as Stripe would replay it.
      idempotency: this.store.idemPrune(expired) + this.store.requestsPrune(Math.min(expired, now - 48 * 3_600_000)),
      events: this.store.eventsPrune(old),
      outbox: this.outbox.prune(old),
      orphans: this.store.orphansPrune(old),
    };
  }

  stats() {
    return {
      provider: this.enabled ? 'stripe' : 'disabled', webhooks: this.config.stripe.webhookSecret ? 'enabled' : 'disabled', webhookOut: this.config.webhookOut ? 'enabled' : 'disabled',
      byStatus: this.store.byStatus(), volume24h: this.store.volume(this.now() - 86_400_000), balance: this.store.balance(),
      outbox: this.outbox.stats(), currencies: this.config.limits.currencies,
      disputes: this.store.disputeCounts(), customers: this.store.customerCount(), payouts: { count: this.store.payoutCount(), syncedAt: this.payoutsSyncedAt() },
      alerts: this.alertState(),
    };
  }

  /** Stable JSON for hashing: object keys sorted, recursively. @param {unknown} v @returns {string} */
  static canonical(v) {
    if (Array.isArray(v)) return `[${v.map((x) => PaymentService.canonical(x)).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${PaymentService.canonical(/** @type {any} */ (v)[k])}`).join(',')}}`;
    return JSON.stringify(v ?? null);
  }

  /**
   * Apply a PaymentIntent's provider status. Refused transitions are reported, not applied. Stripe
   * delivers events in any order: one older than what was seen moves nothing between `pending` and
   * `processing` (the states behind them are final or guarded by the state machine). Of two events of
   * one second, the failure of a charge comes after its processing.
   * @param {PaymentRow} p @param {any} intent
   * @param {{ eventId: string, type: string, at: number }|null} source  The webhook and its provider time; null: the intent was just read.
   * @returns {{ applied: boolean, detail: string|null, payment: PaymentRow }}
   */
  #applyIntent(p, intent, source) {
    const to = PaymentState.fromProvider(String(intent.status ?? ''));
    if (!to) return { applied: false, detail: `unknown provider status "${intent.status}"`, payment: p };
    const error = intent.last_payment_error?.message ? String(intent.last_payment_error.message).slice(0, 500) : null;
    const charge = intent.latest_charge ? String(intent.latest_charge) : null;
    const seen = Number(p.intent_at ?? 0);
    if (source && (to === 'pending' || to === 'processing')) {
      const sameSecond = source.at === seen && to === 'processing' && p.last_error !== null && (charge === null || charge === p.failed_charge);
      if (source.at < seen || sameSecond) return { applied: false, detail: 'older than the state already applied', payment: p };
    }
    // Our clock and Stripe's differ by less than the tolerance, or no signature would verify.
    this.store.setIntentAt(p.id, source ? source.at : PaymentStore.wholeSecond(this.now()) - this.config.stripe.toleranceSec * 1000);
    const again = to === 'pending' && error !== null && (charge !== null && p.failed_charge !== null ? charge !== p.failed_charge : source?.type === 'payment_intent.payment_failed');
    if (p.status === to && !again && (to !== 'pending' || error === p.last_error)) return { applied: false, detail: `already ${to}`, payment: p };
    if (!PaymentState.can(p.status, to)) return { applied: false, detail: `transition ${p.status} → ${to} not allowed`, payment: p };
    const now = this.now();
    const action = to === 'pending' && error ? 'failed' : to;
    this.store.tx(() => {
      this.store.setStatus(p.id, to, String(intent.status), to === 'pending' ? error : null, to === 'pending' && error ? charge : null, now);
      if (to === 'succeeded') {
        // What Stripe actually captured; equal to `amount` unless a manual capture took less.
        const received = Number(intent.amount_received);
        const captured = Number.isInteger(received) && received > 0 ? received : p.amount;
        this.store.setCaptured(p.id, captured, now);
        this.store.ledger(p.id, 'charge', captured, p.currency, p.provider_id, now);
      }
      const after = /** @type {PaymentRow} */ (this.store.payment(p.id));
      // `automatic` = Stripe released an authorisation nobody captured within seven days.
      this.#queue(`payment.${action}`, to === 'canceled' ? { ...this.#event(after), cancellationReason: intent.cancellation_reason ? String(intent.cancellation_reason) : null } : this.#event(after), now, p.id);
      // A refund settled before the payment itself reached `succeeded` (webhooks out of order) was
      // recorded on its row but could not move the payment; it is applied now.
      if (to === 'succeeded') this.#rederiveRefunded(p.id, now);
      if (source) this.audit?.record({ action: `atc-payments.payment.${action}`, actor: { type: 'provider', id: 'stripe' }, target: { type: 'payment', id: p.id }, meta: { event: source.type, eventId: source.eventId } });
    });
    return { applied: true, detail: null, payment: this.get(p.id) };
  }

  /**
   * Apply a provider Refund object. Refunds made elsewhere (the Stripe dashboard) for a payment of
   * this service are recorded too. Succeeded is final here.
   * @param {any} re @param {{ eventId: string, type: string }|null} source
   * @returns {{ outcome: 'applied'|'ignored'|'unknown', paymentId: string|null, detail: string|null }}
   */
  #applyProviderRefund(re, source) {
    const to = /** @type {RefundStatus|null} */ ({ pending: 'pending', requires_action: 'pending', succeeded: 'succeeded', failed: 'failed', canceled: 'canceled' }[String(re.status)] ?? null);
    if (!to) return { outcome: 'ignored', paymentId: null, detail: `unknown refund status "${re.status}"` };
    let r = this.store.refundByProvider(String(re.id));
    const p = r ? this.store.payment(r.payment_id) : this.store.byProvider(String(re.payment_intent ?? ''));
    if (!p) return { outcome: 'unknown', paymentId: null, detail: 'refund of a payment not created through this service' };
    const now = this.now();
    const inserted = !r;
    if (!r) {
      // A refund asked for here whose answer was lost keeps the id and the author it was asked with.
      const named = String(re.metadata?.atc_refund_id ?? '');
      const own = PaymentService.REFUND_ID.test(named) && !this.store.refund(named);
      const created = { id: own ? named : PaymentService.deriveId('rf', String(re.id)), payment_id: p.id, provider_id: String(re.id), status: /** @type {RefundStatus} */ ('pending'), amount: Number(re.amount), reason: re.reason ?? null, failure_reason: null, created_by: (own && this.store.request(named)?.created_by) || 'stripe', created_at: now, updated_at: now };
      this.store.insertRefund(created);
      r = created;
    }
    if (r.status === to) return inserted ? { outcome: 'applied', paymentId: p.id, detail: 'refund made at the provider recorded' } : { outcome: 'ignored', paymentId: p.id, detail: `refund already ${to}` };
    if (r.status === 'succeeded' && to === 'failed') return this.#reverseRefund(r, p, re, source);
    if (r.status !== 'pending') return { outcome: 'ignored', paymentId: p.id, detail: `refund ${r.status} → ${to} not applied` };
    const refund = r;
    this.store.tx(() => {
      this.store.setRefund(refund.id, to, to === 'failed' ? String(re.failure_reason ?? 'failed') : null, now);
      if (to === 'succeeded') {
        const cur = /** @type {PaymentRow} */ (this.store.payment(p.id));
        const paid = PaymentService.paidAmount(cur);
        const refunded = Math.min(paid, cur.amount_refunded + refund.amount);
        this.store.ledger(p.id, 'refund', -refund.amount, cur.currency, refund.provider_id, now);
        if (PaymentState.can(cur.status, PaymentState.afterRefund(paid, refunded))) this.store.setRefunded(p.id, PaymentState.afterRefund(paid, refunded), refunded, now);
        const after = /** @type {PaymentRow} */ (this.store.payment(p.id));
        this.#queue('refund.succeeded', { refund: { id: refund.id, amount: refund.amount, currency: cur.currency }, payment: this.#event(after) }, now, p.id);
        if (after.status === 'refunded') this.#queue('payment.refunded', this.#event(after), now, p.id);
      } else if (to !== 'pending') {
        this.#queue(`refund.${to}`, { refund: { id: refund.id, amount: refund.amount, failureReason: re.failure_reason ?? null }, payment: { id: p.id } }, now, p.id);
      }
      if (source) this.audit?.record({ action: `atc-payments.refund.${to}`, actor: { type: 'provider', id: 'stripe' }, target: { type: 'refund', id: refund.id }, meta: { payment: p.id, event: source.type, eventId: source.eventId } });
    });
    return { outcome: 'applied', paymentId: p.id, detail: null };
  }

  /**
   * A refund Stripe reports as failed after it was recorded as settled (the bank rejected it later):
   * the money comes back, so a `refund_reversal` entry undoes the ledger line, the payment's refunded
   * amount and status are derived again from the refunds that still stand, and `refund.failed` is
   * queued with `reversed: true`.
   * @param {RefundRow} r @param {PaymentRow} p @param {any} re @param {{ eventId: string, type: string }|null} source
   * @returns {{ outcome: 'applied', paymentId: string, detail: string }}
   */
  #reverseRefund(r, p, re, source) {
    const now = this.now();
    this.store.tx(() => {
      this.store.setRefund(r.id, 'failed', String(re.failure_reason ?? 'failed'), now);
      this.store.ledger(p.id, 'refund_reversal', r.amount, p.currency, r.provider_id, now);
      this.#rederiveRefunded(p.id, now);
      this.#queue('refund.failed', { refund: { id: r.id, amount: r.amount, failureReason: re.failure_reason ?? null }, payment: { id: p.id }, reversed: true }, now, p.id);
      if (source) this.audit?.record({ action: 'atc-payments.refund.reversed', actor: { type: 'provider', id: 'stripe' }, target: { type: 'refund', id: r.id }, meta: { payment: p.id, amount: r.amount, event: source.type, eventId: source.eventId } });
    });
    return { outcome: 'applied', paymentId: p.id, detail: 'settled refund failed later; ledger and payment reversed' };
  }

  /** Queue an event for atc-webhook-out (inside the caller's transaction); nothing when it is not configured. @param {string} type @param {object} data @param {number} now @param {string|null} subject  The payment it is about: its events stay in order. */
  #queue(type, data, now, subject) {
    this.outbox.add(type, data, { now, subject });
  }

  /** @param {PaymentRow} p */
  #event(p) {
    return { id: p.id, status: p.status, amount: p.amount, currency: p.currency, amountRefunded: p.amount_refunded, amountCaptured: p.amount_captured, captureMethod: p.capture_method, customerId: p.customer_id, metadata: JSON.parse(p.metadata), providerId: p.provider_id };
  }

  // ---- disputes

  /** Text evidence fields Stripe accepts on a dispute (files are uploaded in the Stripe dashboard). */
  static EVIDENCE_FIELDS = ['access_activity_log', 'billing_address', 'cancellation_policy_disclosure', 'cancellation_rebuttal', 'customer_email_address', 'customer_name', 'customer_purchase_ip',
    'duplicate_charge_explanation', 'duplicate_charge_id', 'product_description', 'refund_policy_disclosure', 'refund_refusal_explanation', 'service_date', 'shipping_address',
    'shipping_carrier', 'shipping_date', 'shipping_tracking_number', 'uncategorized_text'];
  static EVIDENCE_MAX = 20_000;

  /** @param {string} id */
  dispute(id) {
    const d = this.store.dispute(id);
    if (!d) throw new PaymentError('DISPUTE_NOT_FOUND', `dispute ${id} not found`);
    return d;
  }

  /** @param {import('../types.js').DisputeRow} d */
  static #open(d) {
    if (!PaymentStore.RESPONDABLE_DISPUTE.includes(d.status)) throw new PaymentError('INVALID_STATE', `dispute ${d.id} is ${d.status}; only disputes that need a response take evidence or can be accepted`);
  }

  /**
   * Save evidence on Stripe (merged with what was sent before); `submit` sends it to the issuer. For an
   * anonymized payment it goes to Stripe only, no copy is kept here.
   * @param {string} id @param {{ evidence: Record<string, string>, submit?: boolean }} input @param {string} actor
   */
  async disputeEvidence(id, input, actor) {
    const d = this.dispute(id);
    PaymentService.#open(d);
    for (const [k, v] of Object.entries(input.evidence)) {
      if (!PaymentService.EVIDENCE_FIELDS.includes(k)) throw new PaymentError('INVALID_ARGUMENT', `"${k}" is not a text evidence field`, { allowed: PaymentService.EVIDENCE_FIELDS });
      if (typeof v !== 'string' || v.length > PaymentService.EVIDENCE_MAX) throw new PaymentError('INVALID_ARGUMENT', `evidence "${k}" must be a string up to ${PaymentService.EVIDENCE_MAX} characters`);
    }
    const stripe = this.#provider();
    const res = await this.#call(() => stripe.updateDispute(d.id, input.evidence, input.submit === true));
    const now = this.now();
    // Read again: other evidence, or an anonymization, may have come while Stripe was asked.
    const cur = this.dispute(id);
    const evidence = this.get(cur.payment_id).anonymized_at ? {} : { ...JSON.parse(cur.evidence), ...input.evidence };
    this.store.disputeEvidence(id, JSON.stringify(evidence), String(res.status ?? cur.status), input.submit ? now : cur.submitted_at, input.submit ? actor : cur.submitted_by, now);
    return this.dispute(d.id);
  }

  /** Concede an open dispute; Stripe closes it as lost. @param {string} id */
  async acceptDispute(id) {
    const d = this.dispute(id);
    PaymentService.#open(d);
    const stripe = this.#provider();
    const res = await this.#call(() => stripe.closeDispute(d.id));
    this.store.disputeStatus(d.id, String(res.status ?? 'lost'), this.now());
    return this.dispute(d.id);
  }

  #provider() {
    if (!this.stripe) throw new PaymentError('PROVIDER_DISABLED', 'STRIPE_SECRET_KEY is not set; payments are disabled');
    return this.stripe;
  }

  /** Map provider failures: declines 402, a state Stripe refuses 409, a reused key 409, other refusals 422, transient 502. @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  async #call(fn) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof StripeError)) throw err;
      if (err.transient) throw new PaymentError('PROVIDER_ERROR', `payment provider failed: ${err.message}`, { providerStatus: err.status });
      if (err.type === 'idempotency_error') throw new PaymentError('IDEMPOTENCY_MISMATCH', 'the provider has seen this Idempotency-Key with a different request');
      if (err.code === 'payment_intent_unexpected_state') throw new PaymentError('INVALID_STATE', err.message, { providerCode: err.code });
      if (err.status === 402 || err.type === 'card_error') throw new PaymentError('PROVIDER_DECLINED', err.message, { providerCode: err.code });
      throw new PaymentError('PROVIDER_REJECTED', err.message, { providerStatus: err.status, providerCode: err.code });
    }
  }

  /** @param {Record<string, unknown>} m @returns {Record<string, string>} */
  static #metadata(m) {
    const L = PaymentService.METADATA_LIMITS;
    const entries = Object.entries(m);
    if (entries.length > L.keys) throw new PaymentError('INVALID_ARGUMENT', `metadata may have at most ${L.keys} keys`);
    for (const [k, v] of entries) {
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k) || k.startsWith('atc_')) throw new PaymentError('INVALID_ARGUMENT', `metadata key "${k}" must be 1-${L.key} letters, digits or _.- and not start with atc_`);
      if (typeof v !== 'string' || v.length > L.value) throw new PaymentError('INVALID_ARGUMENT', `metadata value of "${k}" must be a string up to ${L.value} characters`);
    }
    return /** @type {Record<string, string>} */ (Object.fromEntries(entries));
  }
}
