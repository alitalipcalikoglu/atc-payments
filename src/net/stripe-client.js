import { ResponseBody } from '@atc-web/atc-service-core/http';

/** A failed Stripe call: HTTP status (0 for network/timeout), Stripe error type and code. */
export class StripeError extends Error {
  /**
   * @param {string} message
   * @param {{ status: number, type?: string|null, code?: string|null }} info
   */
  constructor(message, { status, type = null, code = null }) {
    super(message);
    this.name = 'StripeError';
    this.status = status;
    this.type = type;
    this.code = code;
  }

  /** Answers that say nothing about the request itself: no connection, a wrong or rotated key (401, 403), a conflict or a key in use (409), rate limits, 5xx. */
  static TRANSIENT = Object.freeze([0, 401, 403, 408, 409, 424, 425, 429]);

  /** May succeed when repeated later with the same idempotency key, so it must never be stored as the answer. */
  get transient() {
    return StripeError.TRANSIENT.includes(this.status) || this.status >= 500;
  }
}

/**
 * Minimal Stripe REST client over fetch (no SDK): form-encoded requests, bearer secret key,
 * `Idempotency-Key` on every create, pinned API version, bounded time, no redirects.
 */
export class StripeClient {
  static API_VERSION = '2024-06-20';

  /**
   * @param {{ secretKey: string, apiUrl: string, timeoutMs: number }} o
   * @param {typeof fetch} [fetchImpl]
   */
  constructor({ secretKey, apiUrl, timeoutMs }, fetchImpl = fetch) {
    this.secretKey = secretKey;
    this.apiUrl = apiUrl;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    /** Epoch ms after which no call may still run (see {@link within}). */
    this.deadline = Infinity;
  }

  /** The same client with `ms` left in all: every call is cut at the common deadline, however many there are. @param {number} ms */
  within(ms) {
    const c = new StripeClient({ secretKey: this.secretKey, apiUrl: this.apiUrl, timeoutMs: this.timeoutMs }, this.fetch);
    c.deadline = Math.min(this.deadline, Date.now() + ms);
    return c;
  }

  /**
   * Stripe's bracket form encoding: `metadata[order]=42`, `automatic_payment_methods[enabled]=true`.
   * @param {Record<string, unknown>} params @param {string} [prefix] @param {URLSearchParams} [out]
   */
  static encode(params, prefix = '', out = new URLSearchParams()) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      const key = prefix ? `${prefix}[${k}]` : k;
      if (typeof v === 'object' && !Array.isArray(v)) StripeClient.encode(/** @type {Record<string, unknown>} */ (v), key, out);
      else out.append(key, String(v));
    }
    return out;
  }

  /**
   * With `paymentMethod` the intent is confirmed here, off-session, against a saved method of
   * `customer` (no redirect-based methods, there is no browser to send anywhere). `captureMethod`
   * `manual` authorises only; {@link capturePaymentIntent} takes the money later.
   * @param {{ amount: number, currency: string, description?: string, receiptEmail?: string|null, metadata: Record<string, string>, customer?: string|null, paymentMethod?: string|null, captureMethod?: 'automatic'|'manual' }} p
   * @param {string} idempotencyKey
   */
  createPaymentIntent(p, idempotencyKey) {
    const offSession = Boolean(p.paymentMethod);
    return this.#call('POST', '/v1/payment_intents', {
      amount: p.amount, currency: p.currency, description: p.description || undefined, receipt_email: p.receiptEmail || undefined,
      metadata: p.metadata, customer: p.customer || undefined, payment_method: p.paymentMethod || undefined,
      capture_method: p.captureMethod === 'manual' ? 'manual' : undefined,
      ...(offSession ? { confirm: 'true', off_session: 'true', automatic_payment_methods: { enabled: true, allow_redirects: 'never' } } : { automatic_payment_methods: { enabled: true } }),
    }, idempotencyKey);
  }

  /** Capture an authorised intent, all of it or `amount` (the rest is released). @param {string} id @param {number|undefined} amount @param {string} idempotencyKey */
  capturePaymentIntent(id, amount, idempotencyKey) {
    return this.#call('POST', `/v1/payment_intents/${encodeURIComponent(id)}/capture`, { amount_to_capture: amount }, idempotencyKey);
  }

  /** @param {{ email?: string|null, name?: string|null, metadata: Record<string, string> }} c @param {string} idempotencyKey */
  createCustomer(c, idempotencyKey) {
    return this.#call('POST', '/v1/customers', { email: c.email || undefined, name: c.name || undefined, metadata: c.metadata }, idempotencyKey);
  }

  /** Remove the person from a customer: empty strings unset e-mail, name and metadata keys. @param {string} id @param {string[]} metadataKeys */
  clearCustomer(id, metadataKeys) {
    return this.#call('POST', `/v1/customers/${encodeURIComponent(id)}`, { email: '', name: '', metadata: Object.fromEntries(metadataKeys.map((k) => [k, ''])) });
  }

  /** A SetupIntent the browser confirms to save a payment method for later off-session use. @param {string} customer @param {Record<string, string>} metadata @param {string} idempotencyKey */
  createSetupIntent(customer, metadata, idempotencyKey) {
    return this.#call('POST', '/v1/setup_intents', { customer, usage: 'off_session', metadata, automatic_payment_methods: { enabled: true } }, idempotencyKey);
  }

  /** Saved payment methods of a customer (first 100). @param {string} customer @returns {Promise<any[]>} */
  async listPaymentMethods(customer) {
    const list = await this.#call('GET', `/v1/customers/${encodeURIComponent(customer)}/payment_methods?limit=100`);
    return Array.isArray(list.data) ? list.data : [];
  }

  /** @param {string} id */
  retrievePaymentMethod(id) {
    return this.#call('GET', `/v1/payment_methods/${encodeURIComponent(id)}`);
  }

  /** Unlink a payment method from its customer; it can no longer be charged. @param {string} id */
  detachPaymentMethod(id) {
    return this.#call('POST', `/v1/payment_methods/${encodeURIComponent(id)}/detach`, {});
  }

  /** The newest payouts (one page, up to 100). @returns {Promise<any[]>} */
  async listPayouts(limit = 100) {
    const list = await this.#call('GET', `/v1/payouts?limit=${limit}`);
    return Array.isArray(list.data) ? list.data : [];
  }

  /** Available and pending balance per currency. */
  retrieveBalance() {
    return this.#call('GET', '/v1/balance');
  }

  /**
   * Remove personal data from an intent: empty strings unset `receipt_email`, `description` and metadata keys at Stripe.
   * @param {string} id @param {string[]} metadataKeys
   */
  clearPersonalData(id, metadataKeys) {
    return this.#call('POST', `/v1/payment_intents/${encodeURIComponent(id)}`, { receipt_email: '', description: '', metadata: Object.fromEntries(metadataKeys.map((k) => [k, ''])) });
  }

  /** @param {string} id */
  retrievePaymentIntent(id) {
    return this.#call('GET', `/v1/payment_intents/${encodeURIComponent(id)}`);
  }

  /**
   * One page (100, newest first) of the intents created in a window, or of one customer.
   * @param {{ from?: number, to?: number, customer?: string, after?: string }} q  Epoch ms; Stripe counts in seconds, so the window is widened to whole ones.
   * @returns {Promise<{ items: any[], more: boolean }>}
   */
  async listPaymentIntents({ from, to, customer, after }) {
    const q = new URLSearchParams({ ...(from === undefined ? {} : { 'created[gte]': String(Math.floor(from / 1000)) }), ...(to === undefined ? {} : { 'created[lt]': String(Math.ceil(to / 1000)) }), ...(customer ? { customer } : {}), limit: '100', ...(after ? { starting_after: after } : {}) });
    const list = await this.#call('GET', `/v1/payment_intents?${q}`);
    const items = Array.isArray(list.data) ? list.data : [];
    return { items, more: Boolean(list.has_more) && items.length > 0 };
  }

  /**
   * Refunds of one PaymentIntent. A PaymentIntent only carries `latest_charge` as an id, and a
   * Charge no longer embeds its refunds, so the refund list endpoint is the way to read them.
   * @param {string} paymentIntentId
   * @returns {Promise<any[]>}
   */
  async listRefunds(paymentIntentId) {
    /** @type {any[]} */
    const out = [];
    let after = '';
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ payment_intent: paymentIntentId, limit: '100', ...(after ? { starting_after: after } : {}) });
      const list = await this.#call('GET', `/v1/refunds?${q}`);
      const data = Array.isArray(list.data) ? list.data : [];
      out.push(...data);
      if (!list.has_more || !data.length) break;
      after = String(data.at(-1).id);
    }
    return out;
  }

  /**
   * No idempotency key: canceling twice is harmless (`payment_intent_unexpected_state`), while a key
   * would replay a remembered failure, a 500 included, for 24 hours.
   * @param {string} id
   */
  cancelPaymentIntent(id) {
    return this.#call('POST', `/v1/payment_intents/${encodeURIComponent(id)}/cancel`, {});
  }

  /**
   * @param {{ paymentIntent: string, amount: number, reason?: string|null, metadata: Record<string, string> }} p
   * @param {string} idempotencyKey
   */
  createRefund(p, idempotencyKey) {
    return this.#call('POST', '/v1/refunds', { payment_intent: p.paymentIntent, amount: p.amount, reason: p.reason || undefined, metadata: p.metadata }, idempotencyKey);
  }

  /**
   * Save text evidence on a dispute; `submit: true` sends it to the card issuer (final, no more edits).
   * @param {string} id @param {Record<string, string>} evidence @param {boolean} submit
   */
  updateDispute(id, evidence, submit) {
    return this.#call('POST', `/v1/disputes/${encodeURIComponent(id)}`, { evidence, submit: submit ? 'true' : 'false' });
  }

  /** Accept a dispute (concede it): Stripe marks it lost. @param {string} id */
  closeDispute(id) {
    return this.#call('POST', `/v1/disputes/${encodeURIComponent(id)}/close`, {});
  }

  /**
   * @param {'GET'|'POST'} method @param {string} path @param {Record<string, unknown>} [params] @param {string} [idempotencyKey]
   * @returns {Promise<any>}
   */
  async #call(method, path, params, idempotencyKey) {
    /** @type {Record<string, string>} */
    const headers = { authorization: `Bearer ${this.secretKey}`, 'stripe-version': StripeClient.API_VERSION, accept: 'application/json' };
    let body;
    if (method === 'POST') {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = StripeClient.encode(params ?? {}).toString();
      if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    }
    const left = this.deadline - Date.now();
    if (left <= 0) throw new StripeError('no time left for another Stripe call in this request', { status: 0, type: 'budget' });
    const timeoutMs = Math.ceil(Math.min(this.timeoutMs, left));
    let res;
    let text;
    try {
      res = await this.fetch(`${this.apiUrl}${path}`, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      text = res.ok ? await ResponseBody.text(res) : await ResponseBody.snippet(res, 1_048_576); // a card error carries the whole payment intent
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new StripeError(timeout ? `Stripe timed out after ${timeoutMs}ms` : `Stripe unreachable: ${err instanceof Error ? err.message : String(err)}`, { status: 0 });
    }
    /** @type {any} */
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const e = data?.error ?? {};
      throw new StripeError(String(e.message ?? `Stripe responded ${res.status}`).slice(0, 500), { status: res.status, type: e.type ?? null, code: e.decline_code ?? e.code ?? null });
    }
    if (!data || typeof data !== 'object') throw new StripeError('Stripe returned a body that is not JSON', { status: 502 });
    return data;
  }
}
