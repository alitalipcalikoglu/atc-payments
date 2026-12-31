import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';

const check = (/** @type {Database} */ db, /** @type {string} */ table) => String(/** @type {any} */ (db.raw.prepare('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table)).sql);

test('schema: the current version has the widened status and ledger kind constraints and every table', () => {
  const db = new Database(':memory:');
  assert.equal(db.schemaVersion, 7);
  assert.match(check(db, 'payments'), /'requires_capture'/);
  assert.match(check(db, 'ledger'), /'refund_reversal'/);
  const tables = db.raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_migrations%' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tables, ['audit_outbox', 'customers', 'disputes', 'idempotency', 'ledger', 'meta', 'orphan_intents', 'outbox', 'payments', 'payouts', 'provider_events', 'provider_requests', 'refunds']);
  const now = Date.now();
  const insert = (/** @type {string} */ id, /** @type {string} */ status) => db.raw.prepare("INSERT INTO payments (id, provider_id, status, amount, currency, created_by, created_at, updated_at) VALUES (?, ?, ?, 100, 'eur', 't', ?, ?)").run(id, `pi_${id}`, status, now, now);
  insert('pay_a', 'requires_capture');
  assert.throws(() => insert('pay_b', 'authorised'), /CHECK constraint failed/);
  assert.throws(() => db.raw.prepare("INSERT INTO payments (id, provider_id, status, amount, currency, capture_method, created_by, created_at, updated_at) VALUES ('pay_c', 'pi_c', 'pending', 100, 'eur', 'later', 't', 1, 1)").run(), /CHECK constraint failed/);
  const ledger = (/** @type {string} */ kind) => db.raw.prepare("INSERT INTO ledger (payment_id, kind, amount, currency, ref, at) VALUES ('pay_a', ?, 100, 'eur', ?, 1)").run(kind, `${kind}_ref`);
  ledger('refund_reversal');
  assert.throws(() => ledger('fee'), /CHECK constraint failed/);
  assert.throws(() => db.raw.prepare("UPDATE ledger SET amount = 1").run(), /append-only/);
  assert.equal(/** @type {any} */ (db.raw.prepare('PRAGMA integrity_check').get()).integrity_check, 'ok');
  db.close();
});

test('schema: upgrading a populated v3 database keeps rows and foreign keys and enforces the new constraints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atc-payments-db-'));
  const path = join(dir, 'payments.db');
  class V3 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 3); }
  const old = new V3(path);
  assert.equal(old.schemaVersion, 3);
  const now = Date.now();
  old.raw.prepare("INSERT INTO payments (id, provider_id, status, amount, currency, created_by, created_at, updated_at) VALUES ('pay_old', 'pi_old', 'refunded', 500, 'eur', 'shop', ?, ?)").run(now, now);
  old.raw.prepare("INSERT INTO refunds (id, payment_id, provider_id, status, amount, created_by, created_at, updated_at) VALUES ('rf_old', 'pay_old', 're_old', 'succeeded', 500, 'shop', ?, ?)").run(now, now);
  old.raw.prepare("INSERT INTO ledger (payment_id, kind, amount, currency, ref, at) VALUES ('pay_old', 'charge', 500, 'eur', 'pi_old', ?), ('pay_old', 'refund', -500, 'eur', 're_old', ?)").run(now, now);
  old.raw.prepare("INSERT INTO disputes (id, payment_id, amount, currency, reason, status, created_at, updated_at) VALUES ('dp_old', 'pay_old', 500, 'eur', 'fraudulent', 'won', ?, ?)").run(now, now);
  assert.throws(() => old.raw.prepare("UPDATE payments SET status = 'requires_capture' WHERE id = 'pay_old'").run(), /CHECK constraint failed/);
  old.close();
  try {
    const db = new Database(path);
    assert.equal(db.schemaVersion, 7);
    assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(/** @type {any} */ (db.raw.prepare('PRAGMA integrity_check').get()).integrity_check, 'ok');
    const p = /** @type {any} */ (db.raw.prepare("SELECT * FROM payments WHERE id = 'pay_old'").get());
    assert.deepEqual([p.status, p.amount, p.capture_method, p.amount_captured, p.customer_id], ['refunded', 500, 'automatic', null, null]);
    assert.deepEqual(db.raw.prepare("SELECT kind, amount, seq FROM ledger ORDER BY seq").all().map((r) => [r.kind, r.amount, r.seq]), [['charge', 500, 1], ['refund', -500, 2]]);
    assert.equal(/** @type {any} */ (db.raw.prepare("SELECT due_warned_at FROM disputes WHERE id = 'dp_old'").get()).due_warned_at, null);
    // The child tables still point at `payments`, and the constraint now accepts the new values and refuses others.
    assert.match(check(db, 'refunds'), /REFERENCES payments\(id\)/);
    db.raw.prepare("UPDATE payments SET status = 'requires_capture' WHERE id = 'pay_old'").run();
    assert.throws(() => db.raw.prepare("UPDATE payments SET status = 'nope' WHERE id = 'pay_old'").run(), /CHECK constraint failed/);
    assert.throws(() => db.raw.prepare("INSERT INTO refunds (id, payment_id, provider_id, status, amount, created_by, created_at, updated_at) VALUES ('rf_x', 'pay_missing', 're_x', 'pending', 1, 'shop', 1, 1)").run(), /FOREIGN KEY constraint failed/);
    db.raw.prepare("INSERT INTO ledger (payment_id, kind, amount, currency, ref, at) VALUES ('pay_old', 'refund_reversal', 500, 'eur', 're_old', ?)").run(now);
    assert.equal(/** @type {any} */ (db.raw.prepare('SELECT SUM(amount) AS net FROM ledger').get()).net, 500);
    db.close();
    // A second open is a no-op.
    const again = new Database(path);
    assert.equal(again.schemaVersion, 7);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema: version 5 gives the events of an older outbox their payment and leaves none dead', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atc-payments-db-'));
  const path = join(dir, 'payments.db');
  class V4 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 4); }
  const old = new V4(path);
  const add = (/** @type {string} */ type, /** @type {object} */ data) => old.raw.prepare('INSERT INTO outbox (type, data, created_at, next_at) VALUES (?, ?, 1, 1)').run(type, JSON.stringify(data));
  add('payment.created', { id: 'pay_a' });
  add('refund.succeeded', { refund: { id: 'rf_a' }, payment: { id: 'pay_a' } });
  add('webhook.silent', { paymentsCreated: 1 });
  old.close();
  try {
    const db = new Database(path);
    assert.deepEqual(db.raw.prepare('SELECT subject, dead_at, event_id FROM outbox ORDER BY seq').all().map((r) => [r.subject, r.dead_at, r.event_id]), [['pay_a', null, '1'], ['pay_a', null, '2'], [null, null, '3']], 'version 7 keeps the key an event may already have been sent with');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema: version 6 keeps the refund requests of version 5, answerable to nobody', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atc-payments-db-'));
  const path = join(dir, 'payments.db');
  class V5 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 5); }
  const old = new V5(path);
  old.raw.exec("INSERT INTO payments (id, provider_id, status, amount, currency, created_by, created_at, updated_at) VALUES ('pay_a', 'pi_a', 'succeeded', 100, 'eur', 'shop', 1, 1)");
  old.raw.exec("INSERT INTO refund_attempts (id, payment_id, amount, reason, created_by, created_at) VALUES ('rf_a', 'pay_a', 40, NULL, 'shop', 7)");
  old.close();
  try {
    const db = new Database(path);
    assert.deepEqual({ ...db.raw.prepare('SELECT * FROM provider_requests').get() }, { id: 'rf_a', kind: 'refund', request_hash: null, amount: 40, created_by: 'shop', first_sent_at: 7, last_sent_at: 7 });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
