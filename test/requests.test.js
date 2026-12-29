import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FakeStripe } from './fake-stripe.js';
import { WRITE_KEY, buildApp, headers, manualClock } from './helpers.js';

/**
 * What an idempotency key may do long after its stored answer is gone (another caller, other fields,
 * a key Stripe has forgotten), and what happens when something changes here while Stripe is asked.
 */
const WH = { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) };
const DAY = 86_400_000;
/** @type {FakeStripe} */ let fake;
/** @type {Awaited<ReturnType<typeof buildApp>>} */ let t;
const clock = manualClock();
beforeEach(async () => { fake = await new FakeStripe().start(); clock.t = Date.now(); t = await buildApp(fake, WH, {}, { now: clock.now }); });
afterEach(async () => { await t.app.close(); await fake.close(); });

/** @param {string} url @param {string|undefined} key @param {object} [payload] @param {string} [actor] */
const post = async (url, key, payload = {}, actor) => {
  const res = await t.app.inject({ method: 'POST', url, headers: { ...headers(WRITE_KEY, key), ...(actor ? { 'x-actor': actor } : {}) }, payload });
  return { status: res.statusCode, code: res.json().error?.code, body: res.json() };
};
/** Time passes until neither the stored answer nor Stripe's memory of the key is left. */
const forget = () => { clock.advance(40 * DAY); t.service.maintain(); fake.idempotency.clear(); };
/** Run `fn` once, after Stripe carried out the first request whose path matches and before the service sees the answer. @param {RegExp} path @param {() => Promise<unknown>} fn */
const during = (path, fn) => {
  const stripe = /** @type {any} */ (t.service.stripe);
  const real = stripe.fetch;
  stripe.fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    const res = await real(url, init);
    if (init.method === 'POST' && path.test(url)) { stripe.fetch = real; await fn(); }
    return res;
  };
};
const holding = (/** @type {string} */ word) => t.store.raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((r) => String(r.name))
  .filter((name) => JSON.stringify(t.store.raw.prepare(`SELECT * FROM "${name}"`).all()).includes(word));
const customer = async (key = 'customer-ana') => (await post('/v1/customers', key, { email: 'ana@example.com', name: 'Ana Lopez' })).body.customer;

test('a key answers only the caller who used it: another one gets neither the payment nor a client secret, whatever has expired', async () => {
  const body = { amount: 1000, currency: 'eur', description: 'Order 1' };
  const first = await post('/v1/payments', 'shared-key-1', body, 'user:ana');
  assert.equal(first.status, 201);
  forget();
  const other = await post('/v1/payments', 'shared-key-1', body, 'user:bob');
  assert.deepEqual([other.status, other.code, other.body.clientSecret, fake.intents.size], [409, 'IDEMPOTENCY_MISMATCH', undefined, 1]);
  assert.equal((await post('/v1/payments', 'shared-key-1', { ...body, description: 'Order 2' }, 'user:ana')).status, 409, 'every field counts, not only the amount');
  const same = await post('/v1/payments', 'shared-key-1', body, 'user:ana');
  assert.deepEqual([same.status, same.body.payment.id, same.body.clientSecret], [201, first.body.payment.id, first.body.clientSecret]);

  // A lost answer releases the key at once; Stripe would replay the first caller's object.
  fake.dropNext = 1;
  assert.equal((await post('/v1/payments', 'shared-key-2', body, 'user:ana')).status, 502);
  assert.equal((await post('/v1/payments', 'shared-key-2', body, 'user:bob')).status, 409);
  const c = await customer();
  assert.equal((await post(`/v1/customers/${c.id}/setup-intents`, 'shared-key-3', {}, 'user:ana')).status, 201);
  t.store.raw.exec('DELETE FROM idempotency');
  const setup = await post(`/v1/customers/${c.id}/setup-intents`, 'shared-key-3', {}, 'user:bob');
  assert.deepEqual([setup.status, setup.body.clientSecret], [409, undefined]);
  fake.dropNext = 1;
  assert.equal((await post('/v1/customers', 'shared-key-4', { email: 'x@example.com' }, 'user:ana')).status, 502);
  assert.equal((await post('/v1/customers', 'shared-key-4', { email: 'x@example.com' }, 'user:bob')).status, 409);
});

test('a charge whose answer was lost is found when the retry comes after Stripe forgot the key, not made again', async () => {
  const c = await customer();
  /** @type {any} */ const pm = fake.attachPaymentMethod(c.provider.id);
  const body = { amount: 1500, currency: 'eur', customerId: c.id, paymentMethodId: pm.id };
  fake.dropNext = 1;
  assert.equal((await post('/v1/payments', 'late-charge', body)).status, 502);
  forget();
  pm.customer = null; // detached since: the charge stands all the same
  fake.failNext = { count: 1, status: 503, method: 'GET' };
  assert.deepEqual([(await post('/v1/payments', 'late-charge', body)).status, fake.intents.size], [502, 1], 'not known = not charged');
  const again = await post('/v1/payments', 'late-charge', body);
  assert.deepEqual([again.status, again.body.payment.status, fake.intents.size], [201, 'succeeded', 1]);
  assert.equal(t.store.ledgerOf(again.body.payment.id).length, 1);
});

test('a charge that never reached Stripe is made by the late retry, but only once the list is sure to show it', async () => {
  const body = { amount: 1500, currency: 'eur' };
  fake.failNext = { count: 1, status: 503 };
  assert.equal((await post('/v1/payments', 'never-arrived', body)).status, 502);
  clock.advance(22 * 3_600_000);
  fake.failNext = { count: 1, status: 503 };
  assert.equal((await post('/v1/payments', 'never-arrived', body)).status, 502);
  fake.idempotency.clear();
  clock.advance(3_600_000 + 1000);
  t.service.maintain();
  // The last attempt is an hour old, the first one 23: Stripe may have forgotten the key by now.
  assert.equal((await post('/v1/payments', 'never-arrived', body)).status, 201);
  assert.equal(fake.intents.size, 1);
  assert.ok(fake.requests.some((r) => r.method === 'GET' && r.path === '/v1/payment_intents'), 'asked first');

  fake.failNext = { count: 1, status: 503 };
  await post('/v1/payments', 'just-now-key', body);
  t.store.raw.prepare('UPDATE provider_requests SET first_sent_at = first_sent_at - ? WHERE last_sent_at = ?').run(DAY, clock.now());
  const early = await post('/v1/payments', 'just-now-key', body);
  assert.deepEqual([early.status, early.code, fake.intents.size], [502, 'PROVIDER_ERROR', 1], 'the last attempt may still be running');
  clock.advance(10 * 60_000);
  assert.equal((await post('/v1/payments', 'just-now-key', body)).status, 201);
});

test('an intent known only from a webhook is never charged a second time under its key', async () => {
  const body = { amount: 1500, currency: 'eur' };
  fake.dropNext = 1;
  await post('/v1/payments', 'only-webhook', body);
  const [pi] = fake.intents.values();
  const ok = fake.transition(pi.id, 'succeeded');
  t.service.webhook(ok.body, ok.signature);
  t.store.raw.exec('DELETE FROM provider_requests'); // a restored database that missed the request
  fake.idempotency.clear();
  assert.deepEqual([(await post('/v1/payments', 'only-webhook', body)).code, fake.intents.size], ['IDEMPOTENCY_MISMATCH', 1]);
});

test('a refund whose answer was lost is found after any time, and even when nothing is known of it here', async () => {
  const { payment } = (await post('/v1/payments', 'refund-late-pay', { amount: 1000, currency: 'eur' })).body;
  const ok = fake.transition(payment.provider.id, 'succeeded');
  t.service.webhook(ok.body, ok.signature);
  const url = `/v1/payments/${payment.id}/refunds`;
  for (const [key, lose] of /** @type {const} */ ([['refund-late-1', forget], ['refund-late-2', () => { forget(); t.store.raw.exec("DELETE FROM provider_requests WHERE kind = 'refund'"); }]])) {
    const n = fake.refunds.size;
    fake.dropNext = 1;
    assert.equal((await post(url, key, { amount: 300 })).status, 502);
    lose();
    const again = await post(url, key, { amount: 300 });
    assert.deepEqual([again.status, again.body.refund.amount, fake.refunds.size], [201, 300, n + 1], key);
  }
  assert.equal(t.service.get(payment.id).amount_refunded, 600);
});

test('a customer anonymized while a charge is running: nothing of the person is written back, here or at Stripe', async () => {
  const c = await customer();
  const pm = fake.attachPaymentMethod(c.provider.id);
  during(/\/payment_intents$/, () => t.service.anonymizeCustomer(c.id, 'ops'));
  const r = await post('/v1/payments', 'race-create-1', { amount: 900, currency: 'eur', customerId: c.id, paymentMethodId: pm.id, description: 'Ana Lopez', metadata: { who: 'Ana Lopez' } });
  assert.deepEqual([r.status, r.body.payment.status, r.body.payment.customerEmail, typeof r.body.payment.anonymizedAt], [201, 'succeeded', null, 'string']);
  assert.deepEqual([holding('Ana Lopez'), holding('ana@example.com')], [[], []]);
  const pi = fake.intents.get(r.body.payment.provider.id);
  assert.deepEqual([pi.description, pi.receipt_email, Object.keys(pi.metadata)], [null, null, ['atc_payment_id']]);

  const d = await customer('customer-ana-2');
  during(/\/setup_intents$/, () => t.service.anonymizeCustomer(d.id, 'ops'));
  const setup = await post(`/v1/customers/${d.id}/setup-intents`, 'race-setup-1');
  assert.deepEqual([setup.status, setup.body.clientSecret], [409, undefined], 'no new method for an anonymized customer');
});

test('anonymizing a customer reaches intents without a payment here; adopting one or retrying its create brings nobody back', async () => {
  const c = await customer();
  const body = { amount: 900, currency: 'eur', customerId: c.id, description: 'Ana Lopez', metadata: { who: 'Ana Lopez' } };
  for (const k of ['rowless-1', 'rowless-2']) { fake.dropNext = 1; assert.equal((await post('/v1/payments', k, body)).status, 502); }
  const [one, two] = [...fake.intents.values()];
  const r = (await post(`/v1/customers/${c.id}/anonymize`, undefined)).body;
  assert.deepEqual([r.paymentsAnonymized, r.remaining], [2, 0]);
  for (const pi of [one, two]) assert.deepEqual([pi.description, pi.receipt_email, Object.keys(pi.metadata)], [null, null, ['atc_payment_id']]);

  // Put back at Stripe, as if the clearing had not come that far.
  for (const pi of [one, two]) Object.assign(pi, { description: 'Ana Lopez', receipt_email: 'ana@example.com', metadata: { ...pi.metadata, who: 'Ana Lopez' } });
  fake.transition(one.id, 'succeeded');
  clock.advance(10 * 60_000);
  const report = await t.service.reconcile({ from: clock.now() - DAY, to: clock.now(), repair: true });
  assert.deepEqual(report.orphans.map((o) => o.adopted), [true]);
  const retry = await post('/v1/payments', 'rowless-2', body);
  assert.deepEqual([retry.status, retry.body.payment.provider.id, retry.body.payment.customerEmail, fake.intents.size], [201, two.id, null, 2], 'found, not charged again');
  assert.deepEqual([holding('Ana Lopez'), holding('ana@example.com')], [[], []]);
  for (const pi of [one, two]) assert.deepEqual([pi.description, pi.receipt_email, Object.keys(pi.metadata)], [null, null, ['atc_payment_id']]);
  assert.equal((await post('/v1/payments', 'rowless-1', body)).status, 409, 'an anonymized payment is nobody’s to ask for again');
});

test('evidence sent while the payment is anonymized, or other evidence is sent, does not write back what it read before', async () => {
  const { payment } = (await post('/v1/payments', 'evidence-pay', { amount: 1000, currency: 'eur' })).body;
  for (const e of [fake.transition(payment.provider.id, 'succeeded'), fake.openDispute(payment.provider.id)]) t.service.webhook(e.body, e.signature);
  const [{ id }] = fake.disputes.values();
  const send = (/** @type {Record<string, string>} */ evidence) => t.service.disputeEvidence(id, { evidence }, 'ops');
  during(/\/disputes\//, () => send({ customer_purchase_ip: '203.0.113.7' }));
  assert.deepEqual(JSON.parse((await send({ customer_name: 'Ana Lopez' })).evidence), { customer_purchase_ip: '203.0.113.7', customer_name: 'Ana Lopez' });
  during(/\/disputes\//, () => t.service.anonymize(payment.id, 'ops'));
  assert.equal((await send({ billing_address: 'Ana Lopez, Main St 1' })).evidence, '{}');
  assert.equal((await send({ customer_name: 'Ana Lopez' })).evidence, '{}', 'nor afterwards: it goes to Stripe only');
  assert.deepEqual([holding('Ana Lopez'), fake.disputes.get(id).evidence.customer_name], [[], 'Ana Lopez']);
});
