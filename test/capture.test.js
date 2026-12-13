import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FakeStripe } from './fake-stripe.js';
import { READ_KEY, WRITE_KEY, buildApp, headers } from './helpers.js';

/** @type {FakeStripe} */ let fake;
before(async () => { fake = await new FakeStripe().start(); });
after(() => fake.close());
const idem = () => `cap-${Math.random().toString(36).slice(2, 12)}`;
/** @param {any} app @param {{ body: string, signature: string }} ev */
const deliver = (app, ev) => app.inject({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'stripe-signature': ev.signature, 'content-type': 'application/json' }, payload: ev.body });

test('manual capture: the browser authorises, the webhook moves the payment to requires_capture, a partial capture settles it', async () => {
  const { app, store } = await buildApp(fake);
  const created = await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 5000, currency: 'EUR', capture: 'manual' } });
  assert.equal(created.statusCode, 201, created.body);
  const p = created.json().payment;
  assert.deepEqual([p.status, p.captureMethod, fake.intents.get(p.provider.id).capture_method], ['pending', 'manual', 'manual']);
  // Too early: nothing authorised yet.
  const early = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY, idem()), payload: {} });
  assert.deepEqual([early.statusCode, early.json().error.code], [409, 'INVALID_STATE']);
  assert.equal((await deliver(app, fake.transition(p.provider.id, 'requires_capture'))).json().outcome, 'applied');
  const authorised = (await app.inject({ url: `/v1/payments/${p.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([authorised.payment.status, authorised.refundable, authorised.ledger], ['requires_capture', 0, []]);
  assert.equal((await app.inject({ url: '/v1/payments?status=requires_capture', headers: headers(READ_KEY) })).json().items[0].id, p.id);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY), payload: {} })).json().error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY, idem()), payload: { amount: 5001 } })).json().error.code, 'INVALID_ARGUMENT');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(READ_KEY, idem()), payload: {} })).statusCode, 403);

  const key = idem();
  const cap = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY, key), payload: { amount: 3000 } });
  assert.equal(cap.statusCode, 200, cap.body);
  assert.deepEqual([cap.json().payment.status, cap.json().payment.amountCaptured, cap.json().payment.amount, cap.json().refundable], ['succeeded', 3000, 5000, 3000]);
  assert.deepEqual(store.ledgerOf(p.id).map((l) => [l.kind, l.amount]), [['charge', 3000]], 'the ledger records what was captured, not what was authorised');
  assert.equal(fake.requests.filter((r) => r.path.endsWith('/capture')).at(-1)?.params.amount_to_capture, '3000');
  const replay = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY, key), payload: { amount: 3000 } });
  assert.deepEqual([replay.statusCode, replay.headers['idempotent-replayed']], [200, 'true']);
  const twice = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY, idem()), payload: {} });
  assert.deepEqual([twice.statusCode, twice.json().error.code], [409, 'INVALID_STATE']);
  // The late webhook for the capture is a no-op; a refund is bounded by the captured amount.
  assert.equal((await deliver(app, fake.transition(p.provider.id, 'succeeded'))).json().outcome, 'ignored');
  const over = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/refunds`, headers: headers(WRITE_KEY, idem()), payload: { amount: 3001 } });
  assert.deepEqual([over.statusCode, over.json().error.code, over.json().error.details.remaining], [409, 'AMOUNT_EXCEEDS_REMAINING', 3000]);
  const full = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/refunds`, headers: headers(WRITE_KEY, idem()), payload: {} });
  assert.deepEqual([full.statusCode, full.json().refund.amount, full.json().payment.status], [201, 3000, 'refunded']);
  const types = store.raw.prepare('SELECT type FROM outbox ORDER BY seq').all().map((r) => r.type);
  assert.deepEqual(types, [], 'no outbox without WEBHOOK_OUT_URL');
  await app.close();
});

test('manual capture: an authorisation nobody captured expires through payment_intent.canceled and tells why', async () => {
  const { app, store } = await buildApp(fake, { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) });
  const p = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 2000, currency: 'eur', capture: 'manual' } })).json().payment;
  await deliver(app, fake.transition(p.provider.id, 'requires_capture'));
  assert.equal((await deliver(app, fake.transition(p.provider.id, 'canceled', { reason: 'automatic' }))).json().outcome, 'applied');
  const after = (await app.inject({ url: `/v1/payments/${p.id}`, headers: headers(READ_KEY) })).json().payment;
  assert.deepEqual([after.status, after.amountCaptured], ['canceled', null]);
  const events = store.raw.prepare('SELECT type, data FROM outbox ORDER BY seq').all().map((r) => [String(r.type), JSON.parse(String(r.data))]);
  assert.deepEqual(events.map(([t]) => t), ['payment.created', 'payment.requires_capture', 'payment.canceled']);
  assert.deepEqual([events[1][1].captureMethod, events[2][1].cancellationReason], ['manual', 'automatic']);
  const late = await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/capture`, headers: headers(WRITE_KEY, idem()), payload: {} });
  assert.equal(late.json().error.code, 'INVALID_STATE');
  // An operator may also cancel an authorisation by hand.
  const q = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 2000, currency: 'eur', capture: 'manual' } })).json().payment;
  await deliver(app, fake.transition(q.provider.id, 'requires_capture'));
  assert.equal((await app.inject({ method: 'POST', url: `/v1/payments/${q.id}/cancel`, headers: headers(WRITE_KEY) })).json().payment.status, 'canceled');
  await app.close();
});
