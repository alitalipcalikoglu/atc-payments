import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Config } from '../src/config.js';
import { PaymentService } from '../src/domain/payment-service.js';
import { testEnv } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight operation and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'https://wh.test', WEBHOOK_OUT_API_KEY: 'k'.repeat(40) }));
  const budget = c.forceExitMs(PaymentService.RECONCILE_BUDGET_MS);
  assert.equal(budget, PaymentService.RECONCILE_BUDGET_MS + 2 * c.stripe.timeoutMs + 10_000 + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(budget, 85_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(Config.fromEnv(testEnv({ AUDIT_DRAIN_MS: '30s' })).auditDrainMs, 30_000);
  assert.ok(ecosystem.kill_timeout > budget, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${budget}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});
