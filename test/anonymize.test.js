import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { PaymentService } from '../src/domain/payment-service.js';
import { FakeStripe } from './fake-stripe.js';
import { READ_KEY, WRITE_KEY, buildApp, headers, manualClock } from './helpers.js';

const WH = { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) };
/** @type {FakeStripe} */ let fake;
/** @type {Awaited<ReturnType<typeof buildApp>>} */ let t;
const clock = manualClock();
beforeEach(async () => { fake = await new FakeStripe().start(); clock.t = Date.now(); t = await buildApp(fake, WH, {}, { now: clock.now }); });
afterEach(async () => { await t.app.close(); await fake.close(); });

/** @param {string} url @param {string|undefined} idem @param {object} [payload] */
const post = (url, idem, payload) => t.app.inject({ method: 'POST', url, headers: headers(WRITE_KEY, idem), ...(payload ? { payload } : {}) });
/** Every table that still holds one of the words. @param {string[]} words */
const holding = (words) => t.store.raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((r) => String(r.name))
  .filter((name) => { const text = JSON.stringify(t.store.raw.prepare(`SELECT * FROM "${name}"`).all()); return words.some((w) => text.includes(w)); });

test('anonymizing a payment leaves the person in no local table: evidence, stored answers and outbox events included', async () => {
  const { payment } = (await post('/v1/payments', 'anon-payment-1', { amount: 1500, currency: 'eur', description: 'Order of Ana Lopez', customerEmail: 'ana@example.com', metadata: { name: 'Ana Lopez' } })).json();
  const ok = fake.transition(payment.provider.id, 'succeeded');
  t.service.webhook(ok.body, ok.signature);
  const dp = fake.openDispute(payment.provider.id);
  t.service.webhook(dp.body, dp.signature);
  const id = JSON.parse(dp.body).data.object.id;
  assert.equal((await post(`/v1/disputes/${id}/evidence`, undefined, { evidence: { customer_name: 'Ana Lopez', customer_email_address: 'ana@example.com' } })).statusCode, 200);
  await post(`/v1/payments/${payment.id}/refunds`, 'anon-refund-1', { amount: 100 });
  const words = ['Ana Lopez', 'ana@example.com'];
  assert.deepEqual(holding(words).sort(), ['disputes', 'idempotency', 'outbox', 'payments']);
  const done = await post(`/v1/payments/${payment.id}/anonymize`, undefined);
  assert.deepEqual([done.statusCode, typeof done.json().payment.anonymizedAt], [200, 'string']);
  assert.deepEqual(holding(words), []);
  const replay = await post('/v1/payments', 'anon-payment-1', { amount: 1500, currency: 'eur', description: 'Order of Ana Lopez', customerEmail: 'ana@example.com', metadata: { name: 'Ana Lopez' } });
  assert.deepEqual([replay.headers['idempotent-replayed'], replay.json().payment.id, replay.json().payment.customerEmail], ['true', payment.id, null]);
  assert.equal(t.store.balance()[0].net, 1400, 'the ledger stays');
});

test('anonymizing a customer clears it here and at Stripe, detaches its methods and anonymizes its payments', async () => {
  const { customer } = (await post('/v1/customers', 'anon-customer-1', { email: 'ana@example.com', name: 'Ana Lopez', metadata: { crm: 'Ana Lopez' } })).json();
  const pm = fake.attachPaymentMethod(customer.provider.id);
  for (const k of ['anon-charge-1', 'anon-charge-2']) assert.equal((await post('/v1/payments', k, { amount: 900, currency: 'eur', customerId: customer.id, paymentMethodId: pm.id, description: 'Ana Lopez' })).statusCode, 201);
  const url = `/v1/customers/${customer.id}/anonymize`;
  assert.equal((await t.app.inject({ method: 'POST', url, headers: headers(READ_KEY) })).statusCode, 403);

  // A failure half way through is finished by the next call.
  fake.failNext = { count: 0, status: 503 };
  const clear = t.service.anonymize;
  let calls = 0;
  t.service.anonymize = async function (...a) { if (++calls === 2) fake.failNext.count = 1; return clear.apply(this, a); };
  assert.equal((await post(url, undefined)).statusCode, 502);
  t.service.anonymize = clear;
  const r = (await post(url, undefined)).json();
  assert.deepEqual([r.customer.email, r.customer.name, r.customer.metadata, typeof r.customer.anonymizedAt, r.paymentsAnonymized, r.remaining], [null, null, {}, 'string', 1, 0]);
  assert.deepEqual(holding(['Ana Lopez', 'ana@example.com']), []);
  const cus = fake.customers.get(customer.provider.id);
  assert.deepEqual([cus.email, cus.name, cus.metadata.crm, fake.paymentMethods.get(pm.id).customer], [null, null, undefined, null]);
  assert.deepEqual([...fake.intents.values()].map((pi) => [pi.description, pi.receipt_email]), [[null, null], [null, null]]);
  for (const [path, key, payload] of /** @type {const} */ ([['/v1/payments', 'anon-again-1', { amount: 900, currency: 'eur', customerId: customer.id }], [`/v1/customers/${customer.id}/setup-intents`, 'anon-again-2', undefined]])) {
    assert.deepEqual([(await post(path, key, payload)).statusCode], [409], 'an anonymized customer is not used again');
  }
  assert.equal((await post(`/v1/customers/cst_${'0'.repeat(28)}/anonymize`, undefined)).statusCode, 404);
});

test('anonymizing a customer with many payments stops at its budget and says how many remain', async () => {
  const { customer } = (await post('/v1/customers', 'anon-budget-1', { email: 'ana@example.com' })).json();
  for (let i = 0; i < 3; i++) await post('/v1/payments', `anon-budget-pay-${i}`, { amount: 900, currency: 'eur', customerId: customer.id });
  const { anonymize } = t.service;
  t.service.anonymize = async function (...a) { clock.advance(PaymentService.RECONCILE_BUDGET_MS / 2); return anonymize.apply(this, a); };
  const url = `/v1/customers/${customer.id}/anonymize`;
  assert.deepEqual([(await post(url, undefined)).json()].map((r) => [r.paymentsAnonymized, r.remaining]), [[2, 1]]);
  assert.deepEqual([(await post(url, undefined)).json()].map((r) => [r.paymentsAnonymized, r.remaining]), [[1, 0]]);
});
