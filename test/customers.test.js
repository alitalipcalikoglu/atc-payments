import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FakeStripe } from './fake-stripe.js';
import { READ_KEY, WRITE_KEY, buildApp, headers } from './helpers.js';

/** @type {FakeStripe} */ let fake;
before(async () => { fake = await new FakeStripe().start(); });
after(() => fake.close());
const idem = () => `cus-${Math.random().toString(36).slice(2, 12)}`;

test('customers: created once per idempotency key, listed and read; setup intents answer a client secret that is never replayed from the store', async () => {
  const { app, store } = await buildApp(fake);
  const key = idem();
  const res = await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(WRITE_KEY, key), payload: { email: 'Ada@Example.com', name: 'Ada', metadata: { crm: '77' } } });
  assert.equal(res.statusCode, 201, res.body);
  const c = res.json().customer;
  assert.match(c.id, /^cst_/);
  assert.deepEqual([c.email, c.name, c.metadata, c.provider.name, c.createdBy], ['Ada@Example.com', 'Ada', { crm: '77' }, 'stripe', 'shop']);
  assert.equal(fake.customers.get(c.provider.id).metadata.atc_customer_id, c.id);
  const again = await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(WRITE_KEY, key), payload: { email: 'Ada@Example.com', name: 'Ada', metadata: { crm: '77' } } });
  assert.deepEqual([again.statusCode, again.headers['idempotent-replayed'], again.json().customer.id, fake.customers.size], [201, 'true', c.id, 1]);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(WRITE_KEY), payload: {} })).json().error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(READ_KEY, idem()), payload: {} })).statusCode, 403);
  // A second customer, then the list (newest first) and the exact e-mail filter.
  await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(WRITE_KEY, idem()), payload: { email: 'bob@example.com' } });
  const list = (await app.inject({ url: '/v1/customers?limit=1', headers: headers(READ_KEY) })).json();
  assert.deepEqual([list.items.length, list.items[0].email, typeof list.nextCursor], [1, 'bob@example.com', 'string']);
  const page2 = (await app.inject({ url: `/v1/customers?limit=1&cursor=${encodeURIComponent(list.nextCursor)}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([page2.items[0].id, page2.nextCursor], [c.id, null]);
  assert.equal((await app.inject({ url: '/v1/customers?email=ada%40example.com', headers: headers(READ_KEY) })).json().items[0].id, c.id, 'e-mail filter is case-insensitive');
  assert.equal((await app.inject({ url: `/v1/customers/${c.id}`, headers: headers(READ_KEY) })).json().customer.id, c.id);
  assert.equal((await app.inject({ url: '/v1/customers/cst_000000ffffffffffffffffff', headers: headers(READ_KEY) })).json().error.code, 'CUSTOMER_NOT_FOUND');
  // Setup intent: 201 with the secret; the replay store holds only the public part and the replay fetches nothing (secret absent).
  const sKey = idem();
  const si = await app.inject({ method: 'POST', url: `/v1/customers/${c.id}/setup-intents`, headers: headers(WRITE_KEY, sKey) });
  assert.equal(si.statusCode, 201, si.body);
  assert.match(si.json().clientSecret, /^seti_[0-9a-f]+_secret_/);
  assert.deepEqual([si.json().setupIntent.customerId, si.json().setupIntent.status], [c.id, 'requires_payment_method']);
  assert.equal(JSON.parse(String(store.idem('shop', sKey)?.response)).clientSecret, undefined, 'client secret not in the replay store');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/customers/cst_000000ffffffffffffffffff/setup-intents', headers: headers(WRITE_KEY, idem()) })).statusCode, 404);
  await app.close();
});

test('customers: saved methods are listed live, charged off-session (success, decline, manual capture) and detached', async () => {
  const { app, store } = await buildApp(fake);
  const c = (await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(WRITE_KEY, idem()), payload: { email: 'ada@example.com' } })).json().customer;
  assert.deepEqual((await app.inject({ url: `/v1/customers/${c.id}/payment-methods`, headers: headers(READ_KEY) })).json(), { items: [], nextCursor: null });
  const pm = fake.attachPaymentMethod(c.provider.id);
  const bad = fake.attachPaymentMethod(c.provider.id, { decline: true, last4: '0002' });
  const other = fake.attachPaymentMethod('cus_someone_else');
  const methods = (await app.inject({ url: `/v1/customers/${c.id}/payment-methods`, headers: headers(READ_KEY) })).json().items;
  assert.deepEqual(methods.map((/** @type {any} */ m) => [m.id, m.type, m.brand, m.last4, m.expMonth, m.expYear]), [[pm.id, 'card', 'visa', '4242', 12, 2030], [bad.id, 'card', 'visa', '0002', 12, 2030]]);
  assert.match(methods[0].createdAt, /^\d{4}-/);

  // Off-session charge: confirmed at once, no client secret to hand to a browser; the customer's e-mail is the receipt address.
  const paid = await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1500, currency: 'EUR', customerId: c.id, paymentMethodId: pm.id, description: 'Renewal' } });
  assert.equal(paid.statusCode, 201, paid.body);
  const p = paid.json().payment;
  assert.deepEqual([p.status, p.customerId, p.paymentMethodId, p.customerEmail, p.captureMethod, p.amountCaptured], ['succeeded', c.id, pm.id, 'ada@example.com', 'automatic', 1500]);
  assert.deepEqual(store.ledgerOf(p.id).map((l) => [l.kind, l.amount]), [['charge', 1500]]);
  const sent = fake.requests.filter((r) => r.path === '/v1/payment_intents').at(-1);
  assert.deepEqual([sent?.params.customer, sent?.params.payment_method, sent?.params.confirm, sent?.params.off_session, sent?.params['automatic_payment_methods[allow_redirects]']], [c.provider.id, pm.id, 'true', 'true', 'never']);
  assert.deepEqual((await app.inject({ url: `/v1/payments?customer=${c.id}`, headers: headers(READ_KEY) })).json().items.map((/** @type {any} */ x) => x.id), [p.id]);

  const declined = await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1500, currency: 'eur', customerId: c.id, paymentMethodId: bad.id } });
  assert.deepEqual([declined.statusCode, declined.json().error.code], [402, 'PROVIDER_DECLINED']);
  const foreign = await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1500, currency: 'eur', customerId: c.id, paymentMethodId: other.id } });
  assert.deepEqual([foreign.statusCode, foreign.json().error.code], [404, 'PAYMENT_METHOD_NOT_FOUND']);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1500, currency: 'eur', paymentMethodId: pm.id } })).json().error.code, 'INVALID_ARGUMENT', 'a method needs its customer');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1500, currency: 'eur', customerId: 'cst_000000ffffffffffffffffff' } })).json().error.code, 'CUSTOMER_NOT_FOUND');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1500, currency: 'eur', customerId: c.id, paymentMethodId: 'pm_missing00' } })).json().error.code, 'PAYMENT_METHOD_NOT_FOUND');

  // Off-session with manual capture authorises only.
  const auth = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 900, currency: 'eur', customerId: c.id, paymentMethodId: pm.id, capture: 'manual' } })).json().payment;
  assert.deepEqual([auth.status, auth.captureMethod, auth.amountCaptured, auth.provider.status], ['requires_capture', 'manual', null, 'requires_capture']);
  assert.deepEqual(store.ledgerOf(auth.id), []);

  // Detach: 204, gone from the list, 404 afterwards; a method of someone else is 404 too.
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/customers/${c.id}/payment-methods/${bad.id}`, headers: headers(WRITE_KEY) })).statusCode, 204);
  assert.deepEqual((await app.inject({ url: `/v1/customers/${c.id}/payment-methods`, headers: headers(READ_KEY) })).json().items.map((/** @type {any} */ m) => m.id), [pm.id]);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/customers/${c.id}/payment-methods/${bad.id}`, headers: headers(WRITE_KEY) })).json().error.code, 'PAYMENT_METHOD_NOT_FOUND');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/customers/${c.id}/payment-methods/${other.id}`, headers: headers(WRITE_KEY) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/customers/${c.id}/payment-methods/${pm.id}`, headers: headers(READ_KEY) })).statusCode, 403);
  assert.equal((await app.inject({ url: '/v1/stats', headers: headers(READ_KEY) })).json().customers, 1);
  await app.close();
});

test('customers: everything answers 503 PROVIDER_DISABLED without a Stripe key', async () => {
  const { app } = await buildApp(null);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/customers', headers: headers(WRITE_KEY, idem()), payload: {} })).json().error.code, 'PROVIDER_DISABLED');
  assert.equal((await app.inject({ url: '/v1/balance', headers: headers(READ_KEY) })).json().error.code, 'PROVIDER_DISABLED');
  assert.deepEqual((await app.inject({ url: '/v1/payouts', headers: headers(READ_KEY) })).json(), { items: [], syncedAt: null, nextCursor: null });
  await app.close();
});
