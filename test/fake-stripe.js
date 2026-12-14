import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { StripeSignature } from '../src/net/stripe-signature.js';

/**
 * A local stand-in for the parts of the Stripe API this service uses: payment intents (create,
 * retrieve, cancel, capture, off-session confirm), customers, setup intents and payment methods,
 * refunds, disputes, payouts and the balance, idempotency keys, bearer auth, Stripe-shaped errors,
 * and signed webhook events. Tests never talk to the real Stripe and never need real keys.
 *
 * Standalone (manual checks): `node test/fake-stripe.js 12111` prints the key and signing secret;
 * `POST /_fake/payment_intents/<id>` with `status=succeeded` moves an intent and answers the event.
 */
export class FakeStripe {
  static SECRET_KEY = `sk_test_${'f'.repeat(24)}`;
  static WEBHOOK_SECRET = `whsec_${'w'.repeat(32)}`;

  constructor() {
    /** @type {Map<string, any>} */ this.intents = new Map();
    /** @type {Map<string, any>} */ this.refunds = new Map();
    /** @type {Map<string, any>} */ this.disputes = new Map();
    /** @type {Map<string, any>} */ this.customers = new Map();
    /** @type {Map<string, any>} */ this.paymentMethods = new Map();
    /** @type {Map<string, any>} */ this.setupIntents = new Map();
    /** @type {any[]} */ this.payouts = [];
    /** @type {{ available: { amount: number, currency: string }[], pending: { amount: number, currency: string }[] }} */ this.balance = { available: [], pending: [] };
    /** @type {Map<string, { status: number, body: any }>} */ this.idempotency = new Map();
    /** @type {{ method: string, path: string, idempotencyKey: string|null, params: Record<string, string> }[]} */ this.requests = [];
    /** Answer the next N requests with this status (transient-failure tests). */
    this.failNext = { count: 0, status: 500 };
    this.server = createServer((req, res) => this.#handle(req, res));
    this.url = '';
  }

  async start(port = 0) {
    await new Promise((r) => this.server.listen(port, '127.0.0.1', () => r(undefined)));
    this.url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (this.server.address()).port}`;
    return this;
  }

  close() {
    return new Promise((r) => { this.server.closeAllConnections(); this.server.close(() => r(undefined)); });
  }

  /** Move an intent to a status and return a signed `payment_intent.*` event for it. @param {string} id @param {string} status @param {{ error?: string, type?: string, reason?: string }} [o] */
  transition(id, status, o = {}) {
    const pi = this.intents.get(id);
    pi.status = status;
    pi.last_payment_error = o.error ? { message: o.error, type: 'card_error' } : null;
    if (status === 'succeeded' && !pi.amount_received) pi.amount_received = pi.amount;
    if (status === 'requires_capture') pi.amount_capturable = pi.amount;
    if (status === 'canceled' && o.reason) pi.cancellation_reason = o.reason;
    const type = o.type ?? { succeeded: 'payment_intent.succeeded', processing: 'payment_intent.processing', canceled: 'payment_intent.canceled', requires_payment_method: 'payment_intent.payment_failed', requires_capture: 'payment_intent.amount_capturable_updated' }[status] ?? 'payment_intent.updated';
    return this.event(type, pi);
  }

  /**
   * Save a card on a customer the way a confirmed SetupIntent would. `decline: true` makes every
   * off-session charge with it fail with a card error.
   * @param {string} customerId @param {{ decline?: boolean, last4?: string }} [o]
   */
  attachPaymentMethod(customerId, o = {}) {
    const id = `pm_${randomBytes(12).toString('hex')}`;
    const pm = { id, object: 'payment_method', type: 'card', customer: customerId, created: Math.floor(Date.now() / 1000), card: { brand: 'visa', last4: o.last4 ?? '4242', exp_month: 12, exp_year: 2030 }, _decline: o.decline === true };
    this.paymentMethods.set(id, pm);
    return pm;
  }

  /** Record a payout Stripe would list. @param {{ amount: number, currency?: string, status?: string, created?: number }} o */
  addPayout(o) {
    const id = `po_${randomBytes(12).toString('hex')}`;
    const created = o.created ?? Math.floor(Date.now() / 1000);
    const po = { id, object: 'payout', amount: o.amount, currency: o.currency ?? 'eur', status: o.status ?? 'paid', type: 'bank_account', method: 'standard', description: 'STRIPE PAYOUT', arrival_date: created + 2 * 86_400, created };
    this.payouts.push(po);
    return po;
  }

  /** The public shape of a payment method (no test-only fields). @param {any} pm */
  static #publicMethod(pm) {
    const { _decline, ...rest } = pm;
    return rest;
  }

  /** Move a refund to a status and return a signed `refund.updated` event. @param {string} id @param {string} status */
  refundTo(id, status) {
    const re = this.refunds.get(id);
    re.status = status;
    if (status === 'failed') re.failure_reason = 'expired_or_canceled_card';
    return this.event(status === 'failed' ? 'refund.failed' : 'refund.updated', re);
  }

  /**
   * Open a dispute on a succeeded intent and return the signed `charge.dispute.created` event.
   * @param {string} intentId @param {{ reason?: string, status?: string, amount?: number }} [o]
   */
  openDispute(intentId, o = {}) {
    const pi = this.intents.get(intentId);
    const id = `dp_${randomBytes(12).toString('hex')}`;
    const dp = { id, object: 'dispute', amount: o.amount ?? pi.amount, currency: pi.currency, payment_intent: pi.id, charge: `ch_${pi.id.slice(3)}`, reason: o.reason ?? 'product_not_received', status: o.status ?? 'needs_response',
      evidence: {}, evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86_400, submission_count: 0 } };
    this.disputes.set(id, dp);
    return this.event('charge.dispute.created', dp);
  }

  /**
   * The same `Stripe-Signature` header with its first `v1` value changed in its first hex digit.
   * Always different from the input: replacing that digit with a fixed one (the old `v1=0`) was a
   * no-op whenever the random signature already started with `0`, one run in sixteen.
   * @param {string} header
   */
  static tamper(header) {
    return header.replace(/v1=([0-9a-f])/, (_m, c) => `v1=${c === '0' ? '1' : '0'}`);
  }

  /** A signed event delivery. @param {string} type @param {any} object @param {{ secret?: string, t?: number }} [o] */
  event(type, object, o = {}) {
    const body = JSON.stringify({ id: `evt_${randomBytes(12).toString('hex')}`, object: 'event', type, created: Math.floor(Date.now() / 1000), data: { object: structuredClone(object) } });
    const t = o.t ?? Math.floor(Date.now() / 1000);
    return { body, signature: StripeSignature.header(body, o.secret ?? FakeStripe.WEBHOOK_SECRET, t) };
  }

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  #handle(req, res) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (/** @type {number} */ status, /** @type {any} */ body) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
      const fail = (/** @type {number} */ status, /** @type {string} */ type, /** @type {string} */ message, /** @type {string} */ code = '') => send(status, { error: { type, message, code } });
      const params = Object.fromEntries(new URLSearchParams(raw));
      const path = String(req.url).split('?')[0];
      const key = /** @type {string|undefined} */ (req.headers['idempotency-key']) ?? null;
      this.requests.push({ method: String(req.method), path, idempotencyKey: key, params });
      if (req.headers.authorization !== `Bearer ${FakeStripe.SECRET_KEY}`) return fail(401, 'invalid_request_error', 'Invalid API Key provided');
      // Manual checks only: move an intent the way a customer's browser would (`status=succeeded`).
      const manual = /^\/_fake\/payment_intents\/([^/]+)$/.exec(path);
      if (manual && req.method === 'POST') {
        const pi = this.intents.get(manual[1]);
        if (!pi) return fail(404, 'invalid_request_error', 'no such intent');
        return send(200, JSON.parse(this.transition(pi.id, params.status, { error: params.error }).body));
      }
      if (this.failNext.count > 0) { this.failNext.count--; return fail(this.failNext.status, 'api_error', 'Something went wrong on our end'); }
      const replay = key ? this.idempotency.get(`${req.method} ${path} ${key}`) : undefined;
      if (replay) return send(replay.status, replay.body);
      const remember = (/** @type {number} */ status, /** @type {any} */ body) => { if (key) this.idempotency.set(`${req.method} ${path} ${key}`, { status, body }); send(status, body); };
      const metadata = Object.fromEntries(Object.entries(params).filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v]));

      if (req.method === 'POST' && path === '/v1/payment_intents') {
        if (!params.amount || !params.currency) return fail(400, 'invalid_request_error', 'Missing required param: amount.', 'parameter_missing');
        if (params.amount === '402') return remember(402, { error: { type: 'card_error', message: 'Your card was declined.', code: 'card_declined', decline_code: 'generic_decline' } });
        const id = `pi_${randomBytes(12).toString('hex')}`;
        const pi = { id, object: 'payment_intent', amount: Number(params.amount), currency: params.currency, status: 'requires_payment_method', client_secret: `${id}_secret_${randomBytes(8).toString('hex')}`, description: params.description ?? null, receipt_email: params.receipt_email ?? null, metadata, last_payment_error: null, latest_charge: /** @type {string|null} */ (null),
          capture_method: params.capture_method === 'manual' ? 'manual' : 'automatic', customer: params.customer ?? null, payment_method: params.payment_method ?? null, amount_received: 0, amount_capturable: 0, cancellation_reason: /** @type {string|null} */ (null) };
        if (params.customer && !this.customers.has(params.customer)) return fail(400, 'invalid_request_error', `No such customer: '${params.customer}'`, 'resource_missing');
        if (params.confirm === 'true') {
          // Off-session confirmation against a saved method: the card answers at once.
          const pm = this.paymentMethods.get(params.payment_method);
          if (!pm || pm.customer !== params.customer) return fail(400, 'invalid_request_error', 'The payment method must be attached to the customer.', 'resource_missing');
          if (pm._decline) return remember(402, { error: { type: 'card_error', message: 'Your card was declined.', code: 'card_declined', decline_code: 'generic_decline', payment_intent: { ...pi, status: 'requires_payment_method' } } });
          if (pi.capture_method === 'manual') { pi.status = 'requires_capture'; pi.amount_capturable = pi.amount; } else { pi.status = 'succeeded'; pi.amount_received = pi.amount; pi.latest_charge = `ch_${id.slice(3)}`; }
        }
        this.intents.set(id, pi);
        return remember(200, pi);
      }
      const intent = /^\/v1\/payment_intents\/([^/]+)(\/cancel|\/capture)?$/.exec(path);
      if (intent) {
        const pi = this.intents.get(intent[1]);
        if (!pi) return fail(404, 'invalid_request_error', `No such payment_intent: '${intent[1]}'`, 'resource_missing');
        // Real shape: latest_charge is only an id; refunds are read through GET /v1/refunds.
        if (req.method === 'GET' && !intent[2]) return send(200, { ...pi, latest_charge: pi.status === 'succeeded' ? `ch_${pi.id.slice(3)}` : null });
        if (req.method === 'POST' && intent[2] === '/capture') {
          if (pi.status !== 'requires_capture') return remember(400, { error: { type: 'invalid_request_error', message: `You cannot capture this PaymentIntent because it has a status of ${pi.status}.`, code: 'payment_intent_unexpected_state' } });
          const take = params.amount_to_capture ? Number(params.amount_to_capture) : pi.amount;
          if (take <= 0 || take > pi.amount) return remember(400, { error: { type: 'invalid_request_error', message: 'amount_to_capture must be between 1 and the authorised amount.', code: 'amount_too_large' } });
          pi.status = 'succeeded'; pi.amount_received = take; pi.amount_capturable = 0; pi.latest_charge = `ch_${pi.id.slice(3)}`;
          return remember(200, pi);
        }
        if (req.method === 'POST' && !intent[2]) {
          // Update: empty strings unset a field or a metadata key, as the real API does.
          if ('receipt_email' in params) pi.receipt_email = params.receipt_email || null;
          if ('description' in params) pi.description = params.description || null;
          for (const [k, v] of Object.entries(metadata)) { if (v === '') delete pi.metadata[k]; else pi.metadata[k] = v; }
          return remember(200, pi);
        }
        if (req.method === 'POST' && intent[2] === '/cancel') {
          if (pi.status === 'succeeded' || pi.status === 'canceled') return remember(400, { error: { type: 'invalid_request_error', message: `You cannot cancel this PaymentIntent because it has a status of ${pi.status}.`, code: 'payment_intent_unexpected_state' } });
          pi.status = 'canceled'; pi.cancellation_reason = 'requested_by_customer'; pi.amount_capturable = 0;
          return remember(200, pi);
        }
      }
      if (req.method === 'POST' && path === '/v1/customers') {
        const id = `cus_${randomBytes(12).toString('hex')}`;
        const cus = { id, object: 'customer', email: params.email ?? null, name: params.name ?? null, metadata, created: Math.floor(Date.now() / 1000) };
        this.customers.set(id, cus);
        return remember(200, cus);
      }
      const customer = /^\/v1\/customers\/([^/]+)(\/payment_methods)?$/.exec(path);
      if (customer && req.method === 'GET') {
        const cus = this.customers.get(customer[1]);
        if (!cus) return fail(404, 'invalid_request_error', `No such customer: '${customer[1]}'`, 'resource_missing');
        if (!customer[2]) return send(200, cus);
        const data = [...this.paymentMethods.values()].filter((pm) => pm.customer === cus.id).map((pm) => FakeStripe.#publicMethod(pm));
        return send(200, { object: 'list', url: path, data, has_more: false });
      }
      if (req.method === 'POST' && path === '/v1/setup_intents') {
        if (!this.customers.has(params.customer)) return fail(400, 'invalid_request_error', `No such customer: '${params.customer}'`, 'resource_missing');
        const id = `seti_${randomBytes(12).toString('hex')}`;
        const si = { id, object: 'setup_intent', customer: params.customer, status: 'requires_payment_method', usage: params.usage ?? 'off_session', client_secret: `${id}_secret_${randomBytes(8).toString('hex')}`, metadata };
        this.setupIntents.set(id, si);
        return remember(200, si);
      }
      const method = /^\/v1\/payment_methods\/([^/]+)(\/detach)?$/.exec(path);
      if (method) {
        const pm = this.paymentMethods.get(method[1]);
        if (!pm) return fail(404, 'invalid_request_error', `No such PaymentMethod: '${method[1]}'`, 'resource_missing');
        if (req.method === 'GET' && !method[2]) return send(200, FakeStripe.#publicMethod(pm));
        if (req.method === 'POST' && method[2]) {
          if (!pm.customer) return fail(400, 'invalid_request_error', 'A payment method must be attached to a customer to be detached.', 'payment_method_unexpected_state');
          pm.customer = null;
          return send(200, FakeStripe.#publicMethod(pm));
        }
      }
      if (req.method === 'GET' && path === '/v1/payouts') {
        const q = new URL(String(req.url), 'http://x').searchParams;
        const data = [...this.payouts].sort((a, b) => b.created - a.created).slice(0, Number(q.get('limit') ?? 10));
        return send(200, { object: 'list', url: '/v1/payouts', data, has_more: false });
      }
      if (req.method === 'GET' && path === '/v1/balance') return send(200, { object: 'balance', livemode: false, available: this.balance.available, pending: this.balance.pending });
      const dispute = /^\/v1\/disputes\/([^/]+)(\/close)?$/.exec(path);
      if (dispute && req.method === 'POST') {
        const dp = this.disputes.get(decodeURIComponent(dispute[1]));
        if (!dp) return fail(404, 'invalid_request_error', `No such dispute: '${dispute[1]}'`, 'resource_missing');
        if (!['needs_response', 'warning_needs_response'].includes(dp.status)) return fail(400, 'invalid_request_error', `This dispute is already ${dp.status}.`, 'dispute_already_closed');
        if (dispute[2]) { dp.status = 'lost'; return send(200, dp); }
        for (const [k, v] of Object.entries(params)) { const m = /^evidence\[([a-z_]+)\]$/.exec(k); if (m) dp.evidence[m[1]] = v; }
        if (params.submit === 'true') { dp.status = 'under_review'; dp.evidence_details.submission_count++; }
        return send(200, dp);
      }
      if (req.method === 'GET' && path === '/v1/refunds') {
        const q = new URL(String(req.url), 'http://x').searchParams;
        const all = [...this.refunds.values()].filter((r) => r.payment_intent === q.get('payment_intent'));
        const start = q.get('starting_after') ? all.findIndex((r) => r.id === q.get('starting_after')) + 1 : 0;
        const limit = Number(q.get('limit') ?? 10);
        return send(200, { object: 'list', url: '/v1/refunds', data: all.slice(start, start + limit), has_more: start + limit < all.length });
      }
      if (req.method === 'POST' && path === '/v1/refunds') {
        const pi = this.intents.get(params.payment_intent);
        if (!pi) return fail(404, 'invalid_request_error', `No such payment_intent: '${params.payment_intent}'`, 'resource_missing');
        if (pi.status !== 'succeeded') return remember(400, { error: { type: 'invalid_request_error', message: 'This PaymentIntent has not succeeded.', code: 'charge_not_refundable' } });
        const id = `re_${randomBytes(12).toString('hex')}`;
        const re = { id, object: 'refund', amount: Number(params.amount ?? pi.amount), currency: pi.currency, payment_intent: pi.id, reason: params.reason ?? null, status: Number(params.amount) === 1234 ? 'pending' : 'succeeded', metadata, failure_reason: null };
        this.refunds.set(id, re);
        return remember(200, re);
      }
      fail(404, 'invalid_request_error', `Unrecognized request URL (${req.method}: ${path})`);
    });
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const f = await new FakeStripe().start(Number(process.argv[2] ?? 12111));
  console.log(JSON.stringify({ url: f.url, STRIPE_SECRET_KEY: FakeStripe.SECRET_KEY, STRIPE_WEBHOOK_SECRET: FakeStripe.WEBHOOK_SECRET }));
}
