import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { DurableAudit } from '../src/audit/durable-audit.js';
import { Database } from '../src/db.js';
import { PaymentStore } from '../src/store/payment-store.js';

const target = { url: 'http://audit.test', apiKey: 'a'.repeat(40) };
const silent = { warn() {}, error() {} };

test('durable audit: events are rows first; a restart still delivers them; sent rows are purged', async () => {
  const db = new Database(':memory:');
  const store = new PaymentStore(db);
  const mk = (/** @type {typeof fetch} */ f) => {
    const a = new DurableAudit({ AuditClient: /** @type {any} */ (class extends AuditClient { constructor(/** @type {any} */ o) { super({ ...o, logger: silent, fetch: f, sleep: async () => {} }); } }), target, store, retentionDays: 1 });
    return a;
  };
  /** @type {any[]} */ const sent = [];
  const down = mk(async () => new Response('{}', { status: 503 }));
  assert.equal(down.record({ action: 'atc-payments.payment.create', actor: { type: 'apikey', id: 'shop' } }), true);
  down.record({ action: 'atc-payments.refund.create' });
  await down.flush();
  assert.equal(down.backlog, 2, 'audit service down: nothing lost, still queued');
  // "crash": a new instance on the same database delivers what was queued.
  const up = mk(async (_u, init) => { sent.push(...JSON.parse(String(init?.body)).events); return new Response('{}', { status: 200 }); });
  await up.flush();
  assert.deepEqual(sent.map((e) => e.action), ['atc-payments.payment.create', 'atc-payments.refund.create']);
  assert.ok(sent.every((e) => typeof e.id === 'string' && typeof e.at === 'string'));
  assert.equal(up.backlog, 0);
  assert.equal(store.auditPurge(Date.now() + 86_400_000 * 2), 2);
  const off = new DurableAudit({ AuditClient, target: null, store, retentionDays: 1 });
  assert.equal(off.record({ action: 'x' }), false, 'audit not configured: nothing is stored');
});

test('durable audit: drain delivers the whole backlog within its budget, close makes one bounded attempt, pendingCount is the outbox count', async () => {
  const db = new Database(':memory:');
  const store = new PaymentStore(db);
  let calls = 0;
  const flaky = new DurableAudit({ AuditClient: /** @type {any} */ (class extends AuditClient { constructor(/** @type {any} */ o) { super({ ...o, batchSize: 1, logger: silent, sleep: async () => {}, fetch: async () => new Response('{}', { status: ++calls === 1 ? 503 : 200 }) }); } }), target, store, retentionDays: 1 });
  for (let i = 0; i < 3; i++) flaky.record({ action: `e${i}` });
  assert.equal(flaky.pendingCount(), 3, 'the outbox count, not one batch');
  assert.deepEqual(await flaky.drain({ timeoutMs: 5_000 }), { pending: 0, timedOut: false });
  assert.equal(flaky.pendingCount(), 0);
  const down = new DurableAudit({ AuditClient: /** @type {any} */ (class extends AuditClient { constructor(/** @type {any} */ o) { super({ ...o, logger: silent, sleep: async () => {}, fetch: async () => { calls++; throw new Error('down'); } }); } }), target, store, retentionDays: 1 });
  down.record({ action: 'late' });
  calls = 0;
  await down.close();
  assert.deepEqual([calls, down.pendingCount()], [1, 1], 'close: one request, the row stays for the next start');
  db.close();
});

test('durable audit: a refused key keeps the rows and shows in the metrics; a malformed event neither throws nor blocks', async () => {
  const store = new PaymentStore(new Database(':memory:'));
  const audit = new DurableAudit({ AuditClient, target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, store, retentionDays: 30 });
  audit.logger = { warn() {}, error() {} };
  /** @type {any} */ const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(audit.record({ action: 'atc-payments.x', target: { type: 'payment', id: Object.create(null) }, meta: cyclic }), true);
  audit.record({ action: 'atc-payments.y' });
  audit.client.fetch = /** @type {any} */ (async () => new Response('{}', { status: 401 }));
  await audit.flush();
  assert.equal(audit.backlog, 2);
  assert.ok(AuditMetrics.lines(audit).includes('audit_forward_refused_status 401'));
  audit.client.fetch = /** @type {any} */ (async () => new Response('{}', { status: 201 }));
  await audit.flush();
  assert.deepEqual([audit.backlog, audit.stats.sent, audit.refusal], [0, 2, null]);
});
