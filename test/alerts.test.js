import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FakeStripe } from './fake-stripe.js';
import { READ_KEY, WRITE_KEY, buildApp, headers, manualClock } from './helpers.js';

/** @type {FakeStripe} */ let fake;
before(async () => { fake = await new FakeStripe().start(); });
after(() => fake.close());
const idem = () => `al-${Math.random().toString(36).slice(2, 12)}`;
const WH = { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) };
const ops = () => { const buffer = /** @type {{ type: string, data: unknown }[]} */ ([]); return { buffer, publish: (/** @type {string} */ type, /** @type {unknown} */ data) => { buffer.push({ type, data }); return true; }, metricLines: () => [], close: async () => {} }; };
/** @param {any} app @param {{ body: string, signature: string }} ev */
const deliver = async (app, ev) => (await app.inject({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'stripe-signature': ev.signature, 'content-type': 'application/json' }, payload: ev.body })).json();
/** @returns {[string, any][]} */
const outbox = (/** @type {any} */ store) => store.raw.prepare('SELECT type, data FROM outbox ORDER BY seq').all().map((/** @type {any} */ r) => [String(r.type), JSON.parse(String(r.data))]);

test('dispute.evidence_due: warned once per open dispute inside DISPUTE_WARN_HOURS, shown as dueSoon, counted in the metric', async () => {
  const clock = manualClock();
  const o = ops();
  const { app, store, service } = await buildApp(fake, { ...WH, DISPUTE_WARN_HOURS: '48' }, {}, { now: clock.now, ops: o });
  const p = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 4200, currency: 'eur' } })).json().payment;
  await deliver(app, fake.transition(p.provider.id, 'succeeded'));
  const ev = fake.openDispute(p.provider.id);
  await deliver(app, ev);
  const dp = JSON.parse(ev.body).data.object;
  // Due in 7 days: nothing yet.
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  let list = (await app.inject({ url: '/v1/disputes?open=true', headers: headers(READ_KEY) })).json().items;
  assert.deepEqual([list[0].dueSoon, list[0].dueWarnedAt], [false, null]);
  assert.match((await app.inject({ url: '/metrics', headers: headers(READ_KEY) })).body, /payments_disputes_due_soon 0\n/);
  // Five days later the deadline is 2 days away: one warning, then silence. The fake stamps the
  // deadline in whole seconds from the wall clock, which may have ticked past the manual clock's
  // start, so one extra minute keeps the deadline inside the window on any second boundary.
  clock.advance(5 * 86_400_000 + 60_000);
  assert.deepEqual(service.alerts(), { disputesWarned: 1, webhookSilent: false, orphansAlerted: 0 });
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  const due = outbox(store).filter(([t]) => t === 'dispute.evidence_due');
  assert.equal(due.length, 1);
  assert.deepEqual([due[0][1].dispute.id, due[0][1].dispute.status, due[0][1].payment.id, typeof due[0][1].dispute.evidenceDueBy], [dp.id, 'needs_response', p.id, 'string']);
  assert.deepEqual(o.buffer.map((e) => e.type), ['ops.payments.dispute_due']);
  const warned = /** @type {any} */ (o.buffer[0]).data;
  assert.deepEqual([warned.subject, warned.evidenceDueBy], [warned.dispute.id, warned.dispute.evidenceDueBy], 'names the dispute where the alert hub looks');
  list = (await app.inject({ url: '/v1/disputes?open=true', headers: headers(READ_KEY) })).json().items;
  assert.deepEqual([list[0].dueSoon, typeof list[0].dueWarnedAt], [true, 'string']);
  assert.match((await app.inject({ url: '/metrics', headers: headers(READ_KEY) })).body, /payments_disputes_due_soon 1\n/);
  assert.equal((await app.inject({ url: '/v1/stats', headers: headers(READ_KEY) })).json().alerts.disputesDueSoon, 1);
  // Submitting the evidence takes the dispute out of the window; a closed dispute is never dueSoon.
  await app.inject({ method: 'POST', url: `/v1/disputes/${dp.id}/evidence`, headers: headers(WRITE_KEY), payload: { evidence: { customer_name: 'Ada' }, submit: true } });
  list = (await app.inject({ url: `/v1/disputes?payment=${p.id}`, headers: headers(READ_KEY) })).json().items;
  assert.deepEqual([list[0].status, list[0].dueSoon], ['under_review', false]);
  assert.match((await app.inject({ url: '/metrics', headers: headers(READ_KEY) })).body, /payments_disputes_due_soon 0\n/);
  await app.close();
});

test('webhook.silent: raised once when payments were created but no webhook arrived for WEBHOOK_SILENCE_MINUTES, re-armed by the next webhook', async () => {
  const clock = manualClock();
  const o = ops();
  const { app, store, service } = await buildApp(fake, { ...WH, WEBHOOK_SILENCE_MINUTES: '30' }, {}, { now: clock.now, ops: o });
  const metric = async () => Number(/payments_webhook_last_received_seconds (-?\d+)/.exec((await app.inject({ url: '/metrics', headers: headers(READ_KEY) })).body)?.[1]);
  assert.equal(await metric(), -1, 'no webhook ever');
  // Quiet shop: no payments, no alert however long it stays silent.
  clock.advance(3_600_000);
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  const p = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1000, currency: 'eur' } })).json().payment;
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: true, orphansAlerted: 0 }, 'a payment with no webhook ever recorded');
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 }, 'once');
  const first = outbox(store).filter(([t]) => t === 'webhook.silent');
  assert.deepEqual([first.length, first[0][1].lastWebhookAt, first[0][1].paymentsCreated, first[0][1].silenceMinutes], [1, null, 1, 30]);
  assert.deepEqual(o.buffer.map((e) => e.type), ['ops.payments.webhook_silent']);
  // A webhook arrives (signed at the test clock's time, as the tolerance check reads that clock): metric drops, the alert is re-armed.
  clock.advance(60_000);
  const pi = fake.intents.get(p.provider.id);
  pi.status = 'succeeded'; pi.amount_received = pi.amount;
  assert.equal((await deliver(app, fake.event('payment_intent.succeeded', pi, { t: Math.floor(clock.now() / 1000) }))).outcome, 'applied');
  assert.equal(await metric(), 0);
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  // 29 minutes later with a new payment: still inside the window.
  clock.advance(29 * 60_000);
  await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1000, currency: 'eur' } });
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  assert.equal(await metric(), 29 * 60);
  // 31 minutes: silent again, once.
  clock.advance(2 * 60_000);
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: true, orphansAlerted: 0 });
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  const second = outbox(store).filter(([t]) => t === 'webhook.silent');
  assert.deepEqual([second.length, typeof second[1][1].lastWebhookAt, second[1][1].paymentsCreated], [2, 'string', 1]);
  assert.equal((await app.inject({ url: '/v1/stats', headers: headers(READ_KEY) })).json().alerts.webhookLastReceivedSeconds, 31 * 60);
  await app.close();
});

test('webhook.silent: never raised while the webhook endpoint is not configured', async () => {
  const clock = manualClock();
  const { app, service } = await buildApp(fake, { ...WH, STRIPE_WEBHOOK_SECRET: '' }, {}, { now: clock.now });
  await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 1000, currency: 'eur' } });
  clock.advance(7_200_000);
  assert.deepEqual(service.alerts(), { disputesWarned: 0, webhookSilent: false, orphansAlerted: 0 });
  await app.close();
});

test('payouts and balance: mirrored from the provider, paged newest first, statuses refreshed; the balance shows provider versus ledger per currency', async () => {
  const clock = manualClock();
  const { app, service } = await buildApp(fake, {}, {}, { now: clock.now });
  const base = Math.floor(clock.now() / 1000);
  const old = fake.addPayout({ amount: 12_000, status: 'paid', created: base - 3 * 86_400 });
  const fresh = fake.addPayout({ amount: 8_000, status: 'pending', created: base - 86_400 });
  fake.addPayout({ amount: 500, currency: 'usd', status: 'paid', created: base - 2 * 86_400 });
  assert.equal(await service.syncPayouts(), 3);
  let page = (await app.inject({ url: '/v1/payouts?limit=2', headers: headers(READ_KEY) })).json();
  assert.deepEqual(page.items.map((/** @type {any} */ x) => [x.id, x.amount, x.currency, x.status]), [[fresh.id, 8000, 'eur', 'pending'], [fake.payouts[2].id, 500, 'usd', 'paid']]);
  assert.deepEqual([page.syncedAt, typeof page.nextCursor], [new Date(clock.now()).toISOString(), 'string']);
  assert.match(page.items[0].arrivalDate, /^\d{4}-/);
  page = (await app.inject({ url: `/v1/payouts?limit=2&cursor=${encodeURIComponent(page.nextCursor)}`, headers: headers(READ_KEY) })).json();
  assert.deepEqual([page.items.map((/** @type {any} */ x) => x.id), page.nextCursor], [[old.id], null]);
  // The pending payout is paid now: the next sync updates the row in place.
  fresh.status = 'paid';
  clock.advance(60_000);
  await service.syncPayouts();
  assert.equal((await app.inject({ url: '/v1/payouts?limit=1', headers: headers(READ_KEY) })).json().items[0].status, 'paid');
  assert.equal((await app.inject({ url: '/v1/stats', headers: headers(READ_KEY) })).json().payouts.count, 3);
  assert.match((await app.inject({ url: '/metrics', headers: headers(READ_KEY) })).body, /payments_payouts_synced_seconds 0\n/);

  // Balance: one succeeded payment of 10 000 in the ledger; the provider holds 9 700 (fees) + 500 usd of which nothing is in the ledger.
  const p = (await app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, idem()), payload: { amount: 10_000, currency: 'eur' } })).json().payment;
  await deliver(app, fake.transition(p.provider.id, 'succeeded'));
  fake.balance = { available: [{ amount: 7_700, currency: 'eur' }, { amount: 500, currency: 'usd' }], pending: [{ amount: 2_000, currency: 'eur' }] };
  const b = (await app.inject({ url: '/v1/balance', headers: headers(READ_KEY) })).json();
  assert.deepEqual(b.currencies, [
    { currency: 'eur', provider: { available: 7_700, pending: 2_000, total: 9_700 }, ledgerNet: 10_000, delta: -300 },
    { currency: 'usd', provider: { available: 500, pending: 0, total: 500 }, ledgerNet: 0, delta: 500 },
  ]);
  assert.equal(b.checkedAt, new Date(clock.now()).toISOString());
  // Reconciliation with payouts: payment check plus payout sync plus balance in one answer.
  const rc = (await app.inject({ method: 'POST', url: '/v1/reconciliation', headers: headers(WRITE_KEY), payload: { from: new Date(clock.now() - 86_400_000).toISOString(), to: new Date(clock.now() + 1000).toISOString(), payouts: true } })).json();
  assert.deepEqual([rc.checked, rc.mismatches, rc.payouts.synced, rc.payouts.balance.currencies[0].delta], [1, [], 3, -300]);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/reconciliation', headers: headers(WRITE_KEY), payload: { from: new Date(clock.now() - 86_400_000).toISOString(), to: new Date(clock.now() + 1000).toISOString() } })).json().payouts, null);
  await app.close();
});
