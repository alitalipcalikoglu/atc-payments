import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { PaymentService } from '../src/domain/payment-service.js';
import { FakeStripe } from './fake-stripe.js';
import { manualClock, testService } from './helpers.js';

/** Money at Stripe without a payment here, and a reconciliation that ends in time and reports what it did. */
const WH = { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) };
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;
/** @type {FakeStripe} */ let fake;
/** @type {ReturnType<typeof manualClock>} */ let clock;
/** @type {any[]} */ let ops;
/** @type {any[]} */ let audited;
/** @type {ReturnType<typeof testService>} */ let t;
beforeEach(async () => {
  fake = await new FakeStripe().start();
  clock = manualClock();
  ops = [];
  audited = [];
  t = testService(fake, WH, { now: clock.now, ops: { publish: (/** @type {string} */ type, /** @type {any} */ data) => ops.push({ type, data }) }, audit: { record: (/** @type {any} */ e) => { audited.push(e); return true; } } });
});
afterEach(() => fake.close());

const body = { amount: 1000, currency: 'eur', metadata: { order: '42' } };
/** @param {string} key */
const create = (key) => t.service.idempotent('shop', key, 'create', body, (pk) => t.service.create(body, 'shop', pk).then((r) => ({ status: 201, body: r }))).then((r) => /** @type {any} */ (r.body).payment);
/** An intent whose create was cut off after Stripe answered. @param {string} key @param {string} status */
const orphan = async (key, status = 'succeeded') => {
  fake.dropNext = 1;
  await assert.rejects(create(key), code('PROVIDER_ERROR'));
  const pi = [...fake.intents.values()].at(-1);
  return { pi, event: fake.transition(pi.id, status) };
};
const events = () => t.store.raw.prepare('SELECT type, data FROM outbox ORDER BY seq').all().map((r) => ({ type: String(r.type), data: JSON.parse(String(r.data)) }));
const window = () => ({ from: clock.now() - 3_600_000, to: clock.now() + 1000 });

test('a paid intent without a payment is announced once, after the grace period, and counted', async () => {
  const { pi, event } = await orphan('orphan-alert-1');
  assert.equal(t.service.webhook(event.body, event.signature).outcome, 'unknown');
  assert.equal(t.service.alerts().orphansAlerted, 0, 'its create may still be running');
  assert.equal(t.service.stats().alerts.orphanIntents, 0);
  clock.advance(PaymentService.ORPHAN_GRACE_MS);
  assert.equal(t.service.stats().alerts.orphanIntents, 1);
  assert.equal(t.service.alerts().orphansAlerted, 1);
  assert.equal(t.service.alerts().orphansAlerted, 0, 'once');
  const [e] = events();
  assert.deepEqual([e.type, e.data.providerId, e.data.paymentId, e.data.status, e.data.amount], ['payment.orphaned', pi.id, pi.metadata.atc_payment_id, 'succeeded', 1000]);
  assert.deepEqual(ops.map((o) => o.type), ['ops.payments.orphan_intent']);
  assert.equal(/** @type {any} */ (ops[0]).data.subject, /** @type {any} */ (ops[0]).data.providerId);
  const foreign = fake.event('payment_intent.succeeded', { ...pi, id: 'pi_foreign1', metadata: {} });
  t.service.webhook(foreign.body, foreign.signature);
  clock.advance(PaymentService.ORPHAN_GRACE_MS);
  assert.equal(t.service.alerts().orphansAlerted, 0, 'other intents of the Stripe account are none of our business');
});

test('the webhook that came before the row is not lost: the retry answers the payment as it is now and the orphan is gone', async () => {
  const { event } = await orphan('orphan-retry-1');
  t.service.webhook(event.body, event.signature);
  const p = await create('orphan-retry-1');
  assert.deepEqual([p.status, p.amount_captured, t.store.ledgerOf(p.id).length], ['succeeded', 1000, 1]);
  clock.advance(PaymentService.ORPHAN_GRACE_MS);
  assert.deepEqual([t.service.alerts().orphansAlerted, events().map((e) => e.type)], [0, ['payment.created', 'payment.succeeded']]);
});

test('reconcile lists what Stripe has and this service does not, and repair adopts it with its refunds', async () => {
  const { pi } = await orphan('orphan-reconcile');
  fake.refunds.set('re_early', { id: 're_early', object: 'refund', amount: 400, payment_intent: pi.id, status: 'succeeded', reason: null, metadata: {} });
  await create('in-step-01');
  assert.deepEqual((await t.service.reconcile(window())).orphans, [], 'too young to call');
  clock.advance(PaymentService.ORPHAN_GRACE_MS + 1000);
  const report = await t.service.reconcile(window());
  assert.deepEqual([report.orphans.map((o) => [o.providerId, o.adopted]), report.provider, report.checked, report.errors], [[[pi.id, false]], { listed: 2, truncated: false }, 1, []]);
  const fixed = await t.service.reconcile({ ...window(), repair: true, by: 'ops' });
  const id = pi.metadata.atc_payment_id;
  assert.deepEqual([fixed.orphans.map((o) => [o.paymentId, o.adopted]), fixed.checked, fixed.mismatches], [[[id, true]], 2, []]);
  const p = t.service.get(id);
  assert.deepEqual([p.status, p.amount_refunded, p.created_by, p.created_at, JSON.parse(p.metadata)], ['partially_refunded', 400, 'stripe', pi.created * 1000, { order: '42' }]);
  assert.deepEqual(t.store.ledgerOf(id).map((l) => l.amount).sort(), [-400, 1000]);
  assert.deepEqual(audited.filter((e) => e.action === 'atc-payments.payment.adopt').map((e) => [e.actor.id, e.target.id]), [['ops', id]]);
  assert.equal((await create('orphan-reconcile')).id, id, 'the caller’s late retry finds the adopted payment');
  assert.deepEqual((await t.service.reconcile(window())).orphans, []);
});

test('reconcile ends within its budget however slow Stripe is, repairs what it found and says where to go on', async () => {
  const ids = [];
  for (let i = 0; i < 6; i++) { const p = await create(`slow-budget-${i}`); ids.push(p.id); fake.transition(p.provider_id, 'succeeded'); clock.advance(10); }
  const budget = PaymentService.RECONCILE_BUDGET_MS;
  PaymentService.RECONCILE_BUDGET_MS = 600;
  fake.delayMs = 60;
  t.service.now = Date.now;
  try {
    const started = Date.now();
    const r = await t.service.reconcile({ from: started - 3_600_000, to: started + 3_600_000, repair: true, payouts: true });
    const took = Date.now() - started;
    assert.ok(took < 900, `took ${took} ms with a budget of 600`);
    assert.ok(r.checked > 0 && r.checked < 6 && r.truncated && r.nextFrom !== null, JSON.stringify(r));
    assert.ok(r.repaired >= 1, 'a repair follows its finding at once instead of waiting for the whole window');
    assert.equal(t.service.get(ids[0]).status, 'succeeded');
  } finally {
    PaymentService.RECONCILE_BUDGET_MS = budget;
  }
});

test('reconcile keeps its report when single steps fail, resumes where Stripe stopped answering, and throws only when nothing worked', async () => {
  const p = await create('partial-01');
  clock.advance(10);
  const q = await create('partial-02');
  fake.transition(q.provider_id, 'succeeded');
  fake.intents.delete(p.provider_id); // Stripe answers 404 for this one, always
  const r = await t.service.reconcile({ ...window(), repair: true });
  assert.deepEqual([r.errors.map((e) => [e.step, e.id, e.code]), r.checked, r.repaired, r.truncated], [[['check', p.id, 'PROVIDER_REJECTED']], 1, 1, false]);

  for (let i = 0; i < 4; i++) { clock.advance(10); await create(`down-later-${i}`); }
  const rows = t.store.inWindow(0, clock.now() + 1, 100);
  fake.delayMs = 50; // time to cut Stripe off after the listing was asked for
  const down = t.service.reconcile(window());
  while (fake.requests.at(-1)?.path !== '/v1/payment_intents' || fake.requests.at(-1)?.method !== 'GET') await new Promise((ok) => { setImmediate(ok); });
  fake.failNext = { count: 1000, status: 503 };
  fake.delayMs = 0;
  const cut = await down;
  assert.deepEqual([cut.checked, cut.errors.length, cut.truncated, cut.nextFrom], [0, PaymentService.RECONCILE_MAX_FAILURES, true, rows[0].created_at], 'three in a row, then resume at the first of them');
  await assert.rejects(t.service.reconcile(window()), code('PROVIDER_ERROR'));
});
