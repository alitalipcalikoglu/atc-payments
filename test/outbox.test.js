import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FakeStripe } from './fake-stripe.js';
import { READ_KEY, WRITE_KEY, buildApp, headers, manualClock } from './helpers.js';

const WH = { WEBHOOK_OUT_URL: 'http://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) };
/** @type {FakeStripe} */ let fake;
before(async () => { fake = await new FakeStripe().start(); });
after(() => fake.close());

/** A service with two payments, both created and paid, and a publisher that refuses what `refuse` names. @param {Record<string, string>} [env] */
async function setup(env = {}) {
  const clock = manualClock();
  const t = await buildApp(fake, { ...WH, ...env }, {}, { now: clock.now });
  /** @type {string[]} */ const ids = [];
  for (const k of ['outbox-payment-a', 'outbox-payment-b']) {
    const { payment } = (await t.app.inject({ method: 'POST', url: '/v1/payments', headers: headers(WRITE_KEY, k), payload: { amount: 1000, currency: 'eur', metadata: { note: k } } })).json();
    const ok = fake.transition(payment.provider.id, 'succeeded');
    t.service.webhook(ok.body, ok.signature);
    ids.push(payment.id);
  }
  /** @type {string[]} */ const sent = [];
  const state = { refuse: (/** @type {any} */ _e) => false };
  const publisher = /** @type {any} */ ({ publish: async (/** @type {any} */ e) => { if (state.refuse(e)) throw new Error('503 from the target'); sent.push(`${e.subject === ids[0] ? 'a' : 'b'}:${e.type}`); } });
  return { ...t, clock, ids, sent, state, publisher };
}

test('outbox: the events of one payment stay in order through a retry while other payments go on', async () => {
  const t = await setup();
  const [a] = t.ids;
  t.state.refuse = (e) => e.subject === a && e.type === 'payment.created';
  await t.service.publishDue(t.publisher);
  assert.deepEqual(t.sent, [], 'the pass ends at the first failure');
  await t.service.publishDue(t.publisher);
  assert.deepEqual(t.sent, ['b:payment.created', 'b:payment.succeeded'], 'a:payment.succeeded waits behind its payment.created');
  t.state.refuse = () => false;
  t.clock.advance(5_000);
  await t.service.publishDue(t.publisher);
  assert.deepEqual(t.sent.slice(2), ['a:payment.created', 'a:payment.succeeded']);
  await t.app.close();
});

test('outbox: dead events are listed, requeued by seq or all, audited routes need the right key, and old ones are pruned', async () => {
  const t = await setup({ OUTBOX_MAX_ATTEMPTS: '1' });
  t.state.refuse = () => true;
  for (let i = 0; i < 4; i++) await t.service.publishDue(t.publisher);
  assert.deepEqual(t.service.stats().outbox, { pending: 0, dead: 4 });
  const get = (/** @type {string} */ q = '', key = READ_KEY) => t.app.inject({ url: `/v1/outbox/dead${q}`, headers: headers(key) });
  const requeue = (/** @type {any} */ payload, key = WRITE_KEY) => t.app.inject({ method: 'POST', url: '/v1/outbox/dead/requeue', headers: headers(key), payload });

  const page = (await get('?limit=3')).json();
  assert.deepEqual(page.items.map((/** @type {any} */ e) => e.type), ['payment.succeeded', 'payment.created', 'payment.succeeded'], 'newest first');
  const rest = (await get(`?limit=3&cursor=${page.nextCursor}`)).json();
  assert.deepEqual([rest.items.length, rest.nextCursor], [1, null]);
  const [e] = rest.items;
  assert.deepEqual([e.type, e.subject, e.data.id, e.attempts, e.lastError, typeof e.deadAt], ['payment.created', t.ids[0], t.ids[0], 1, '503 from the target', 'string']);

  assert.equal((await requeue({ all: true }, READ_KEY)).statusCode, 403);
  for (const bad of [{}, { all: false }, { all: true, seqs: [1] }, { seqs: [] }, { seqs: ['1'] }]) assert.equal((await requeue(bad)).statusCode, 400, JSON.stringify(bad));
  assert.equal((await get('?cursor=nonsense')).statusCode, 400);
  assert.deepEqual((await requeue({ seqs: [e.seq, 999_999] })).json(), { requeued: 1 });
  t.state.refuse = () => false;
  await t.service.publishDue(t.publisher);
  assert.deepEqual([t.sent, t.service.stats().outbox], [['a:payment.created'], { pending: 0, dead: 3 }]);
  assert.deepEqual((await requeue({ all: true })).json(), { requeued: 3 });
  assert.deepEqual((await requeue({ all: true })).json(), { requeued: 0 });
  t.state.refuse = () => true;
  for (let i = 0; i < 3; i++) await t.service.publishDue(t.publisher);
  assert.equal(t.service.stats().outbox.dead, 3);
  t.clock.advance(29 * 86_400_000);
  assert.equal(t.service.maintain().outbox, 0);
  t.clock.advance(2 * 86_400_000);
  assert.equal(t.service.maintain().outbox, 4, 'three dead and one delivered');
  assert.deepEqual(t.service.stats().outbox, { pending: 0, dead: 0 });
  await t.app.close();
});
