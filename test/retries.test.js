import assert from 'node:assert/strict';
import { after, beforeEach, afterEach, test } from 'node:test';
import { StripeClient } from '../src/net/stripe-client.js';
import { FakeStripe } from './fake-stripe.js';
import { WRITE_KEY, buildApp, headers, manualClock, testService } from './helpers.js';

/**
 * Retries after a lost or failed answer. Stripe refuses a reused idempotency key whose parameters
 * differ and replays what it answered first, errors included, so every retry must send the same
 * request and only Stripe's word about the request itself may be stored as the answer.
 */
const WH = { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) };
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;
/** @type {FakeStripe} */ let fake;
/** @type {Awaited<ReturnType<typeof buildApp>>} */ let t;
const clock = manualClock();
beforeEach(async () => { fake = await new FakeStripe().start(); clock.t = Date.now(); t = await buildApp(fake, WH, {}, { now: clock.now }); });
afterEach(async () => { await t.app.close(); await fake.close(); });
after(() => {});

/** @param {string} url @param {string} key @param {object} [payload] */
const post = (url, key, payload = {}) => t.app.inject({ method: 'POST', url, headers: headers(WRITE_KEY, key), payload });
/** @param {string} key @param {object} [body] @returns {Promise<any>} */
const paid = async (key, body = { amount: 1000, currency: 'eur' }) => {
  const { payment } = (await post('/v1/payments', key, body)).json();
  const ok = fake.transition(payment.provider.id, 'succeeded');
  t.service.webhook(ok.body, ok.signature);
  return payment;
};

test('the fake refuses a reused key with other parameters or another endpoint, and replays the answer of that moment', async () => {
  const c = new StripeClient({ secretKey: FakeStripe.SECRET_KEY, apiUrl: fake.url, timeoutMs: 2000 });
  const pi = await c.createPaymentIntent({ amount: 500, currency: 'eur', metadata: { a: '1' } }, 'k-1');
  fake.transition(pi.id, 'succeeded');
  assert.equal((await c.createPaymentIntent({ amount: 500, currency: 'eur', metadata: { a: '1' } }, 'k-1')).status, 'requires_payment_method', 'the first snapshot');
  await assert.rejects(c.createPaymentIntent({ amount: 500, currency: 'eur', metadata: { a: '2' } }, 'k-1'), (/** @type {any} */ e) => e.status === 400 && e.type === 'idempotency_error');
  await assert.rejects(c.createCustomer({ metadata: {} }, 'k-1'), (/** @type {any} */ e) => e.type === 'idempotency_error');
});

test('payment, customer, setup intent and refund: a retry after a lost answer sends the identical request and answers the same object', async () => {
  fake.dropNext = 1;
  assert.equal((await post('/v1/payments', 'lost-payment', { amount: 1000, currency: 'eur', metadata: { order: '1' } })).statusCode, 502);
  clock.advance(60_000); // the ids must not depend on the time
  const p = await post('/v1/payments', 'lost-payment', { amount: 1000, currency: 'eur', metadata: { order: '1' } });
  assert.equal(p.statusCode, 201, p.body);
  assert.deepEqual([fake.intents.size, fake.intents.get(p.json().payment.provider.id).metadata.atc_payment_id], [1, p.json().payment.id]);

  fake.dropNext = 1;
  assert.equal((await post('/v1/customers', 'lost-customer', { email: 'ana@example.com' })).statusCode, 502);
  clock.advance(60_000);
  const cus = await post('/v1/customers', 'lost-customer', { email: 'ana@example.com' });
  assert.deepEqual([cus.statusCode, fake.customers.size], [201, 1], cus.body);
  assert.equal([...fake.customers.values()][0].metadata.atc_customer_id, cus.json().customer.id);

  fake.dropNext = 1;
  assert.equal((await post(`/v1/customers/${cus.json().customer.id}/setup-intents`, 'lost-setup-1')).statusCode, 502);
  assert.equal((await post(`/v1/customers/${cus.json().customer.id}/setup-intents`, 'lost-setup-1')).statusCode, 201);

  const payment = await paid('refund-target');
  fake.dropNext = 1;
  assert.equal((await post(`/v1/payments/${payment.id}/refunds`, 'lost-refund-1', { amount: 300 })).statusCode, 502);
  clock.advance(60_000);
  const re = await post(`/v1/payments/${payment.id}/refunds`, 'lost-refund-1', { amount: 300 });
  assert.equal(re.statusCode, 201, re.body);
  assert.deepEqual([fake.refunds.size, [...fake.refunds.values()][0].metadata.atc_refund_id, re.json().payment.amountRefunded], [1, re.json().refund.id, 300]);
});

test('refund of all that is left: the retry asks for the first amount, also when the webhook or another refund came in between', async () => {
  const payment = await paid('rest-target');
  const url = `/v1/payments/${payment.id}/refunds`;
  fake.dropNext = 1;
  assert.equal((await post(url, 'refund-the-rest')).statusCode, 502);
  // The webhook of the refund whose answer was lost: recorded under the id and author it was asked with.
  const re = [...fake.refunds.values()][0];
  const ev = fake.event('refund.created', re);
  t.service.webhook(ev.body, ev.signature);
  const again = await post(url, 'refund-the-rest');
  assert.deepEqual([again.statusCode, again.json().refund?.amount, again.json().refund?.createdBy, again.json().refund?.id, again.json().payment?.status], [201, 1000, 'shop', re.metadata.atc_refund_id, 'refunded'], again.body);
  assert.equal(fake.refunds.size, 1);

  const other = await paid('rest-target-2');
  const url2 = `/v1/payments/${other.id}/refunds`;
  fake.failNext = { count: 1, status: 503, method: 'POST' };
  assert.equal((await post(url2, 'rest-after-partial')).statusCode, 502, 'nothing was refunded');
  assert.equal((await post(url2, 'partial-between', { amount: 400 })).statusCode, 201);
  const refused = await post(url2, 'rest-after-partial');
  assert.deepEqual([refused.statusCode, fake.requests.at(-1)?.params.amount], [201, '1000'], 'still the first request; the real Stripe refuses it as more than what is left');
});

test('a refund retried long after Stripe forgot the key is found by its id, not made again', async () => {
  const payment = await paid('old-refund');
  fake.dropNext = 1;
  await post(`/v1/payments/${payment.id}/refunds`, 'old-refund-key', { amount: 300 });
  fake.idempotency.clear();
  assert.equal((await post(`/v1/payments/${payment.id}/refunds`, 'old-refund-key', { amount: 300 })).statusCode, 201);
  assert.equal(fake.refunds.size, 1);
});

test('an answer that says nothing about the request (401, 403, 409, 429) is never stored: the retry succeeds once the cause is gone', async () => {
  for (const status of [401, 403, 409, 429]) {
    fake.failNext = { count: 1, status };
    const first = await post('/v1/payments', `transient-${status}`, { amount: 1000, currency: 'eur' });
    assert.deepEqual([first.statusCode, first.json().error.code], [502, 'PROVIDER_ERROR'], String(status));
    const second = await post('/v1/payments', `transient-${status}`, { amount: 1000, currency: 'eur' });
    assert.deepEqual([second.statusCode, second.headers['idempotent-replayed']], [201, 'false'], String(status));
  }
});

test('a key that has outlived its stored answer still names the same payment; other parameters are a mismatch that is not stored', async () => {
  const body = { amount: 1000, currency: 'eur' };
  const first = (await post('/v1/payments', 'long-lived-key', body)).json();
  clock.advance(40 * 86_400_000);
  t.service.maintain();
  fake.idempotency.clear();
  const again = await post('/v1/payments', 'long-lived-key', body);
  assert.deepEqual([again.statusCode, again.json().payment?.id, again.json().clientSecret, fake.intents.size], [201, first.payment.id, first.clientSecret, 1]);
  clock.advance(40 * 86_400_000);
  t.service.maintain();
  const other = await post('/v1/payments', 'long-lived-key', { ...body, amount: 2000 });
  assert.deepEqual([other.statusCode, other.json().error?.code, fake.intents.size], [409, 'IDEMPOTENCY_MISMATCH', 1]);
  assert.equal((await post('/v1/payments', 'long-lived-key', body)).statusCode, 201, 'the mismatch did not take the key');
});

test('a client key of the full 255 characters stays within Stripe’s limit', async () => {
  assert.equal((await post('/v1/payments', 'k'.repeat(255), { amount: 1000, currency: 'eur' })).statusCode, 201);
  assert.ok(String(fake.requests.at(-1)?.idempotencyKey).length <= 255);
});

test('capture: a retry whose first answer was lost gets the captured payment; another capture is refused', async () => {
  const { payment } = (await post('/v1/payments', 'capture-lost', { amount: 1000, currency: 'eur', capture: 'manual' })).json();
  const auth = fake.transition(payment.provider.id, 'requires_capture');
  t.service.webhook(auth.body, auth.signature);
  fake.dropNext = 1;
  assert.equal((await post(`/v1/payments/${payment.id}/capture`, 'capture-key-1', { amount: 600 })).statusCode, 502);
  const ok = fake.event('payment_intent.succeeded', fake.intents.get(payment.provider.id));
  t.service.webhook(ok.body, ok.signature);
  const again = await post(`/v1/payments/${payment.id}/capture`, 'capture-key-1', { amount: 600 });
  assert.deepEqual([again.statusCode, again.json().payment?.amountCaptured, again.json().payment?.status], [200, 600, 'succeeded'], again.body);
  const second = await post(`/v1/payments/${payment.id}/capture`, 'capture-key-2', { amount: 100 });
  assert.deepEqual([second.statusCode, second.json().error?.code], [409, 'INVALID_STATE']);
});

test('cancel: a remembered 500 does not block it for a day; canceled at Stripe already counts as done; succeeded there is INVALID_STATE', async () => {
  const mk = async (/** @type {string} */ k) => (await post('/v1/payments', k, { amount: 1000, currency: 'eur' })).json().payment;
  const a = await mk('cancel-500');
  fake.failNext = { count: 1, status: 500, remember: true };
  await assert.rejects(t.service.cancel(a.id), code('PROVIDER_ERROR'));
  assert.equal((await t.service.cancel(a.id)).status, 'canceled');

  const b = await mk('cancel-lost');
  fake.dropNext = 1;
  await assert.rejects(t.service.cancel(b.id), code('PROVIDER_ERROR'));
  assert.equal((await t.service.cancel(b.id)).status, 'canceled');

  const c = await mk('cancel-late');
  fake.transition(c.provider.id, 'succeeded');
  await assert.rejects(t.service.cancel(c.id), code('INVALID_STATE'));
  assert.equal(t.service.get(c.id).status, 'succeeded', 'what Stripe said was applied');
});
