import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FakeStripe } from './fake-stripe.js';
import { READ_KEY, WRITE_KEY, buildApp, headers } from './helpers.js';

/** @type {FakeStripe} */ let fake;
before(async () => { fake = await new FakeStripe().start(); });
after(() => fake.close());
const idem = () => `rev-${Math.random().toString(36).slice(2, 12)}`;
/** @param {any} app @param {{ body: string, signature: string }} ev */
const deliver = async (app, ev) => (await app.inject({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'stripe-signature': ev.signature, 'content-type': 'application/json' }, payload: ev.body })).json();

/** A succeeded 10 000 payment with a settled refund of `amount` (0 = all). @param {any} app @param {number} amount */
async function refunded(app, amount) {
  const p = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 10_000, currency: 'eur' } })).json().payment;
  await deliver(app, fake.transition(p.provider.id, 'succeeded'));
  const r = (await app.inject({ method: 'POST', url: `/v1/payments/${p.id}/refunds`, headers: headers(WRITE_KEY, idem()), payload: amount ? { amount } : {} })).json();
  assert.equal(r.refund.status, 'succeeded');
  return { payment: p, refund: r.refund };
}

test('refund.failed after a settled refund reverses the ledger line, restores the refunded amount and moves the payment back', async () => {
  const audit = { buffer: /** @type {any[]} */ ([]), record: (/** @type {any} */ e) => { audit.buffer.push(e); return true; } };
  const { app, store } = await buildApp(fake, { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) }, { audit });
  const { payment, refund } = await refunded(app, 4000);
  let d = (await app.inject({ url: `/v1/payments/${payment.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([d.payment.status, d.payment.amountRefunded, d.refundable], ['partially_refunded', 4000, 6000]);
  // The bank rejects the refund days later.
  const failed = fake.refundTo(refund.providerId, 'failed');
  assert.deepEqual(await deliver(app, failed), { received: true, id: JSON.parse(failed.body).id, type: 'refund.failed', outcome: 'applied' });
  d = (await app.inject({ url: `/v1/payments/${payment.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([d.payment.status, d.payment.amountRefunded, d.refundable], ['succeeded', 0, 10_000]);
  assert.deepEqual(d.refunds.map((/** @type {any} */ r) => [r.status, r.failureReason]), [['failed', 'expired_or_canceled_card']]);
  assert.deepEqual(d.ledger.map((/** @type {any} */ l) => [l.kind, l.amount, l.ref]), [['charge', 10_000, payment.provider.id], ['refund', -4000, refund.providerId], ['refund_reversal', 4000, refund.providerId]], 'append-only: the reversal is a new line');
  assert.deepEqual(store.balance(), [{ currency: 'eur', charged: 10_000, refunded: 0, disputed: 0, net: 10_000, entries: 3 }]);
  const metrics = (await app.inject({ url: '/metrics', headers: headers(READ_KEY) })).body;
  assert.match(metrics, /payments_ledger_net\{currency="eur"\} 10000/);
  const events = store.raw.prepare('SELECT type, data FROM outbox ORDER BY seq').all().map((r) => [String(r.type), JSON.parse(String(r.data))]);
  assert.deepEqual(events.map(([t]) => t), ['payment.created', 'payment.succeeded', 'refund.succeeded', 'payment.succeeded', 'refund.failed']);
  assert.deepEqual([events[3][1].amountRefunded, events[4][1].reversed, events[4][1].refund.failureReason], [0, true, 'expired_or_canceled_card']);
  assert.deepEqual(audit.buffer.at(-1)?.action, 'atc-payments.refund.reversed');
  // The same event again is a duplicate; a repeat `refund.failed` for the same refund is ignored; the reversal never doubles.
  assert.equal((await deliver(app, failed)).outcome, 'duplicate');
  assert.equal((await deliver(app, fake.refundTo(refund.providerId, 'failed'))).outcome, 'ignored');
  assert.equal(store.ledgerOf(payment.id).length, 3);
  await app.close();
});

test('refund reversal: out-of-order events (failed before succeeded, succeeded after failed), several refunds, and a sync that discovers the reversal', async () => {
  const { app, store } = await buildApp(fake);
  // A refund.failed that arrives before refund.updated(succeeded) wins; the late success is ignored.
  const a = await refunded(app, 1000);
  const b = (await app.inject({ method: 'POST', url: `/v1/payments/${a.payment.id}/refunds`, headers: headers(WRITE_KEY, idem()), payload: { amount: 2000 } })).json().refund;
  let d = (await app.inject({ url: `/v1/payments/${a.payment.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([d.payment.status, d.payment.amountRefunded], ['partially_refunded', 3000]);
  assert.equal((await deliver(app, fake.refundTo(b.providerId, 'failed'))).outcome, 'applied');
  const lateOk = fake.refundTo(b.providerId, 'succeeded');
  assert.equal((await deliver(app, lateOk)).outcome, 'ignored', 'failed is final here');
  d = (await app.inject({ url: `/v1/payments/${a.payment.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([d.payment.status, d.payment.amountRefunded, d.refundable], ['partially_refunded', 1000, 9000]);
  assert.deepEqual(d.ledger.map((/** @type {any} */ l) => [l.kind, l.amount]), [['charge', 10_000], ['refund', -1000], ['refund', -2000], ['refund_reversal', 2000]]);

  // Fully refunded, then the only refund fails: back to succeeded. A stale payment_intent.succeeded afterwards changes nothing.
  const full = await refunded(app, 0);
  assert.equal((await app.inject({ url: `/v1/payments/${full.payment.id}`, headers: headers(READ_KEY) })).json().payment.status, 'refunded');
  await deliver(app, fake.refundTo(full.refund.providerId, 'failed'));
  d = (await app.inject({ url: `/v1/payments/${full.payment.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([d.payment.status, d.payment.amountRefunded], ['succeeded', 0]);
  assert.equal((await deliver(app, fake.transition(full.payment.provider.id, 'succeeded'))).outcome, 'ignored');

  // No webhook at all: the dashboard shows the refund failed and a sync catches up through the refund list.
  const silent = await refunded(app, 0);
  fake.refunds.get(silent.refund.providerId).status = 'failed';
  fake.refunds.get(silent.refund.providerId).failure_reason = 'lost_or_stolen_card';
  const sync = (await app.inject({ method: 'POST', url: `/v1/payments/${silent.payment.id}/sync`, headers: headers(WRITE_KEY) })).json();
  assert.deepEqual([sync.changed, sync.payment.status, sync.payment.amountRefunded, sync.refunds[0].failureReason], [true, 'succeeded', 0, 'lost_or_stolen_card']);
  assert.deepEqual(store.ledgerOf(silent.payment.id).map((l) => l.kind), ['charge', 'refund', 'refund_reversal']);
  // The regular failure path (pending → failed) is unchanged: no ledger line was written, so none is reversed.
  const q = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 10_000, currency: 'eur' } })).json().payment;
  await deliver(app, fake.transition(q.provider.id, 'succeeded'));
  const pending = (await app.inject({ method: 'POST', url: `/v1/payments/${q.id}/refunds`, headers: headers(WRITE_KEY, idem()), payload: { amount: 1234 } })).json().refund;
  assert.equal(pending.status, 'pending');
  assert.equal((await deliver(app, fake.refundTo(pending.providerId, 'failed'))).outcome, 'applied');
  const dq = (await app.inject({ url: `/v1/payments/${q.id}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([dq.payment.status, dq.payment.amountRefunded, dq.refunds[0].status, dq.ledger.map((/** @type {any} */ l) => l.kind)], ['succeeded', 0, 'failed', ['charge']]);
  await app.close();
});
