import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { createErrorHandler, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { PaymentError } from '../domain/errors.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */
/** @typedef {import('fastify').FastifyReply} FastifyReply */

/**
 * Keyset positions behind the lists' opaque cursors (core `Cursor`): `{ at, id }` (sort time and id
 * of the previous page's last row) for payments, customers, payouts, disputes and provider events,
 * `{ seq }` for the ledger. A cursor of the wrong shape, or with an id of another list, is
 * `400 INVALID_CURSOR`.
 */
class ListCursors {
  static PAYMENT = /^pay_[0-9a-z]{6,12}[0-9a-f]{16}$/;
  static CUSTOMER = /^cst_[0-9a-z]{6,12}[0-9a-f]{16}$/;
  static PAYOUT = /^po_[A-Za-z0-9]{6,64}$/;
  static DISPUTE = /^(dp|du)_[A-Za-z0-9]{6,64}$/;
  static EVENT = /^[^\u0000-\u001f]{1,255}$/;

  /**
   * @param {string|undefined} raw
   * @param {RegExp} idPattern
   * @returns {{ at: number, id: string }|undefined}
   */
  static before(raw, idPattern) {
    if (!raw) return undefined;
    const check = /** @type {(c: Record<string, unknown>) => c is { at: number, id: string }} */ ((c) => Number.isSafeInteger(c.at) && typeof c.id === 'string' && idPattern.test(c.id));
    const p = Cursor.decode(raw, check);
    return { at: p.at, id: p.id };
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { seq: number }}
   */
  static isSeq(p) {
    return Number.isSafeInteger(p.seq) && /** @type {number} */ (p.seq) > 0;
  }
}

/**
 * HTTP surface. `/v1/*` needs a bearer key: `read` lists payments, customers, refunds, the ledger,
 * payouts, the balance and provider events; `write` creates payments, customers and setup intents
 * (Idempotency-Key required), captures and refunds (Idempotency-Key required), cancels, syncs,
 * detaches payment methods. `POST /v1/webhooks/stripe` takes no key; the Stripe signature is the
 * authentication.
 */
export class PaymentsApi {
  static READY_CACHE_MS = 10_000;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/payment-service.js').PaymentService} deps.service
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('../audit/durable-audit.js').AuditSink} [deps.audit]
   * @param {import('../events/event-publisher.js').EventPublisher} [deps.ops]
   */
  constructor({ config, audit, ops, service, db, version, logger }) {
    this.config = config;
    this.audit = audit;
    this.ops = ops ?? null;
    this.service = service;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ logger: this.logger, logLevel: config.logLevel }),
      trustProxy: config.trustProxy,
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustProxy: config.trustProxy });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    app.setErrorHandler(createErrorHandler(PaymentError));
    app.addHook('onSend', AuditClient.hook(/** @type {any} */ (this.audit)));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    });
    registerProbes(app, () => this.db.ping(), {
      cacheMs: PaymentsApi.READY_CACHE_MS,
      extra: () => ({ provider: this.service.enabled ? 'stripe' : 'disabled', webhooks: config.stripe.webhookSecret ? 'enabled' : 'disabled', webhookOut: config.webhookOut ? 'enabled' : 'disabled' }),
    });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, { service: 'atc-payments', version: this.version, capabilities: ['stripe', 'payment-intents', 'refunds', 'idempotency-keys', 'signed-webhooks', 'ledger', 'webhook-out-events', 'disputes', 'customers', 'manual-capture', 'payouts', 'alerts'], schemaVersion: this.db.schemaVersion });
    await app.register((wh) => this.#registerWebhooks(wh));
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }

  /** The raw body is what Stripe signed, so this route reads it as a string. @param {FastifyInstance} wh */
  async #registerWebhooks(wh) {
    wh.removeAllContentTypeParsers();
    wh.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    wh.post('/v1/webhooks/stripe', async (request) => {
      const raw = typeof request.body === 'string' ? request.body : '';
      const r = this.service.webhook(raw, /** @type {string|undefined} */ (request.headers['stripe-signature']), { ip: request.ip });
      return { received: true, ...r };
    });
  }

  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    // preValidation: a key without the role gets 403 before the body is validated.
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const pid = (/** @type {FastifyRequest} */ r) => /** @type {{ id: string }} */ (r.params).id;
    const idem = (/** @type {FastifyRequest} */ r) => /** @type {string|undefined} */ (r.headers['idempotency-key']);
    const target = (/** @type {FastifyRequest} */ r) => ({ type: 'payment', id: pid(r) });
    /** @param {FastifyReply} reply @param {import('../domain/payment-service.js').IdempotentResult} out */
    const send = (reply, out) => reply.code(out.status).header('idempotent-replayed', String(out.replayed)).send(out.body);
    const due = () => ({ now: s.now(), warnMs: this.config.alerts.disputeWarnHours * 3_600_000 });
    const dispute = (/** @type {import('../types.js').DisputeRow} */ d) => Views.dispute(d, due());
    const detail = (/** @type {string} */ id) => {
      const p = s.get(id);
      return { payment: Views.payment(p), refunds: s.store.refundsOf(p.id).map(Views.refund), disputes: s.store.disputesOf(p.id).map(dispute), ledger: s.store.ledgerOf(p.id).map(Views.ledger), refundable: s.refundable(p) };
    };

    // The stored answer belongs to the caller behind the key too (console X-Actor, end-user token), so another
    // person reusing the key gets 409 instead of the first answer (which carries a client secret on create).
    const scoped = (/** @type {FastifyRequest} */ r, /** @type {string} */ base) => {
      const who = Idempotency.defaultSubject(r);
      return who === '|' ? base : `${base}|${createHash('sha256').update(who).digest('hex').slice(0, 32)}`;
    };

    api.post('/payments', { config: { audit: AuditClient.route('atc-payments.payment.create', (_r, b) => (b?.payment?.id ? { type: 'payment', id: b.payment.id } : null), (_r, b) => (b?.payment ? { amount: b.payment.amount, currency: b.payment.currency } : undefined)) }, ...write, schema: { body: Schemas.create } }, async (request, reply) => {
      const body = /** @type {any} */ (request.body);
      // The client secret is never written to the replay store: a replay fetches it from Stripe again.
      const out = await s.idempotent(request.apiKey.id, idem(request), scoped(request, 'create'), body, async (providerKey) => {
        const r = await s.create(body, request.apiKey.id, providerKey);
        const payment = Views.payment(r.payment);
        return { status: 201, body: { payment, clientSecret: r.clientSecret }, stored: { payment } };
      });
      if (out.replayed && out.status === 201) out.body = { .../** @type {object} */ (out.body), clientSecret: await s.clientSecret(/** @type {any} */ (out.body).payment.id) };
      return send(reply, out);
    });

    api.get('/payments', { ...read, schema: { querystring: Schemas.listQuery } }, async (request) => {
      const q = /** @type {Record<string, string|undefined>} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const before = ListCursors.before(q.cursor, ListCursors.PAYMENT);
      const rows = s.store.payments({
        status: q.status, email: q.email, customerId: q.customer, currency: q.currency, minAmount: q.minAmount ? Number(q.minAmount) : undefined, maxAmount: q.maxAmount ? Number(q.maxAmount) : undefined,
        from: q.from ? Date.parse(q.from) : undefined, to: q.to ? Date.parse(q.to) : undefined, metaKey: q.metaKey, metaValue: q.metaValue,
        before, limit: limit + 1 });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: last.created_at, id: last.id }));
      return { items: items.map(Views.payment), nextCursor };
    });

    api.post('/payments/:id/anonymize', { config: { audit: AuditClient.route('atc-payments.payment.anonymize', target) }, ...write, schema: { params: Schemas.paymentParams } }, async (request) => {
      await s.anonymize(pid(request), request.apiKey.id);
      return detail(pid(request));
    });

    api.post('/reconciliation', { config: { audit: AuditClient.route('atc-payments.reconciliation.run', () => null, (r) => ({ repair: Boolean(/** @type {any} */ (r.body)?.repair), payouts: Boolean(/** @type {any} */ (r.body)?.payouts) })) }, ...write, schema: { body: Schemas.reconcile } }, async (request) => {
      const b = /** @type {{ from: string, to: string, repair?: boolean, payouts?: boolean }} */ (request.body);
      const from = Date.parse(b.from);
      const to = Date.parse(b.to);
      if (!(from < to)) throw new PaymentError('INVALID_ARGUMENT', 'from must be before to');
      return s.reconcile({ from, to, repair: b.repair === true, payouts: b.payouts === true, by: request.apiKey.id });
    });

    api.get('/payments/:id', { ...read, schema: { params: Schemas.paymentParams } }, async (request) => detail(pid(request)));

    api.post('/payments/:id/cancel', { config: { audit: AuditClient.route('atc-payments.payment.cancel', target) }, ...write, schema: { params: Schemas.paymentParams } }, async (request) => {
      await s.cancel(pid(request));
      return detail(pid(request));
    });

    api.post('/payments/:id/capture', { config: { audit: AuditClient.route('atc-payments.payment.capture', target, (r, b) => ({ amount: /** @type {any} */ (r.body)?.amount, captured: b?.payment?.amountCaptured, status: b?.payment?.status })) }, ...write, schema: { params: Schemas.paymentParams, body: Schemas.capture } }, async (request, reply) => {
      const body = /** @type {{ amount?: number }} */ (request.body ?? {});
      const id = pid(request);
      const out = await s.idempotent(request.apiKey.id, idem(request), scoped(request, `capture:${id}`), body, async (providerKey) => {
        await s.capture(id, body, providerKey);
        return { status: 200, body: detail(id) };
      });
      return send(reply, out);
    });

    api.post('/payments/:id/sync', { config: { audit: AuditClient.route('atc-payments.payment.sync', target, (_r, b) => ({ status: b?.payment?.status })) }, ...write, schema: { params: Schemas.paymentParams } }, async (request) => {
      const r = await s.sync(pid(request));
      return { ...detail(pid(request)), changed: r.changed };
    });

    api.post('/payments/:id/refunds', { config: { audit: AuditClient.route('atc-payments.refund.create', (_r, b) => (b?.refund?.id ? { type: 'refund', id: b.refund.id } : null), (r, b) => ({ payment: pid(r), amount: b?.refund?.amount, status: b?.refund?.status })) }, ...write, schema: { params: Schemas.paymentParams, body: Schemas.refund } }, async (request, reply) => {
      const body = /** @type {any} */ (request.body ?? {});
      const id = pid(request);
      const out = await s.idempotent(request.apiKey.id, idem(request), scoped(request, `refund:${id}`), body, async (providerKey) => {
        const r = await s.refund(id, body, request.apiKey.id, providerKey);
        return { status: 201, body: { refund: Views.refund(r.refund), payment: Views.payment(r.payment) } };
      });
      return send(reply, out);
    });

    api.get('/ledger', { ...read, schema: { querystring: Schemas.ledgerQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.store.ledgerPage(q.cursor ? Cursor.decode(q.cursor, ListCursors.isSeq).seq : Number.MAX_SAFE_INTEGER, limit + 1);
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ seq: last.seq }));
      return { items: items.map(Views.ledger), balance: s.store.balance(), nextCursor };
    });

    api.get('/provider-events', { ...read, schema: { querystring: Schemas.eventsQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const before = ListCursors.before(q.cursor, ListCursors.EVENT);
      const rows = /** @type {any[]} */ (s.store.events(limit + 1, before ? [before.at, before.id] : undefined));
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: Number(last.received_at), id: String(last.id) }));
      return { items: items.map(Views.event), nextCursor };
    });

    // ---- events for atc-webhook-out that used up their attempts
    api.get('/outbox/dead', { ...read, schema: { querystring: Schemas.deadQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.store.outboxDead(limit + 1, q.cursor ? Cursor.decode(q.cursor, ListCursors.isSeq).seq : undefined);
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ seq: last.seq }));
      return { items: items.map(Views.deadEvent), nextCursor };
    });
    api.post('/outbox/dead/requeue', { config: { audit: AuditClient.route('atc-payments.outbox.requeue', () => null, (r, b) => ({ seqs: /** @type {any} */ (r.body)?.seqs, all: /** @type {any} */ (r.body)?.all === true, requeued: b?.requeued })) }, ...write, schema: { body: Schemas.requeue } }, async (request) => ({ requeued: s.requeueDead(/** @type {any} */ (request.body)) }));

    // ---- customers and saved payment methods
    const cid = (/** @type {FastifyRequest} */ r) => /** @type {{ id: string }} */ (r.params).id;
    const customerTarget = (/** @type {FastifyRequest} */ r) => ({ type: 'customer', id: cid(r) });
    api.post('/customers', { config: { audit: AuditClient.route('atc-payments.customer.create', (_r, b) => (b?.customer?.id ? { type: 'customer', id: b.customer.id } : null)) }, ...write, schema: { body: Schemas.customer } }, async (request, reply) => {
      const body = /** @type {any} */ (request.body ?? {});
      const out = await s.idempotent(request.apiKey.id, idem(request), scoped(request, 'customer'), body, async (providerKey) => ({ status: 201, body: { customer: Views.customer(await s.createCustomer(body, request.apiKey.id, providerKey)) } }));
      return send(reply, out);
    });
    api.get('/customers', { ...read, schema: { querystring: Schemas.customersQuery } }, async (request) => {
      const q = /** @type {{ email?: string, limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.store.customers({ email: q.email, before: ListCursors.before(q.cursor, ListCursors.CUSTOMER), limit: limit + 1 });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: last.created_at, id: last.id }));
      return { items: items.map(Views.customer), nextCursor };
    });
    api.get('/customers/:id', { ...read, schema: { params: Schemas.customerParams } }, async (request) => ({ customer: Views.customer(s.customer(cid(request))) }));
    api.post('/customers/:id/anonymize', { config: { audit: AuditClient.route('atc-payments.customer.anonymize', customerTarget, (_r, b) => ({ payments: b?.paymentsAnonymized, remaining: b?.remaining })) }, ...write, schema: { params: Schemas.customerParams } }, async (request) => {
      const r = await s.anonymizeCustomer(cid(request), request.apiKey.id);
      return { ...r, customer: Views.customer(r.customer) };
    });
    api.post('/customers/:id/setup-intents', { config: { audit: AuditClient.route('atc-payments.setup_intent.create', customerTarget, (_r, b) => ({ setupIntent: b?.setupIntent?.id })) }, ...write, schema: { params: Schemas.customerParams } }, async (request, reply) => {
      const id = cid(request);
      // Like the payment client secret: answered live, never kept in the replay store.
      const out = await s.idempotent(request.apiKey.id, idem(request), scoped(request, `setup:${id}`), {}, async (providerKey) => {
        const r = await s.createSetupIntent(id, providerKey);
        return { status: 201, body: r, stored: { setupIntent: r.setupIntent } };
      });
      return send(reply, out);
    });
    api.get('/customers/:id/payment-methods', { ...read, schema: { params: Schemas.customerParams } }, async (request) => ({ items: (await s.paymentMethods(cid(request))).map(Views.paymentMethod), nextCursor: null }));
    api.delete('/customers/:id/payment-methods/:pmId', { config: { audit: AuditClient.route('atc-payments.payment_method.detach', customerTarget, (r) => ({ paymentMethod: /** @type {any} */ (r.params).pmId })) }, ...write, schema: { params: Schemas.paymentMethodParams } }, async (request, reply) => {
      await s.detachPaymentMethod(cid(request), /** @type {{ pmId: string }} */ (request.params).pmId);
      return reply.code(204).send();
    });

    // ---- payouts and balance
    api.get('/payouts', { ...read, schema: { querystring: Schemas.payoutsQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.store.payouts(limit + 1, ListCursors.before(q.cursor, ListCursors.PAYOUT));
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: last.provider_created, id: last.id }));
      return { items: items.map(Views.payout), syncedAt: Views.iso(s.payoutsSyncedAt()), nextCursor };
    });
    api.get('/balance', read, async () => s.balance());

    // ---- disputes
    const did = (/** @type {FastifyRequest} */ r) => /** @type {{ id: string }} */ (r.params).id;
    const disputeTarget = (/** @type {FastifyRequest} */ r) => ({ type: 'dispute', id: did(r) });
    api.get('/disputes', { ...read, schema: { querystring: Schemas.disputesQuery } }, async (request) => {
      const q = /** @type {Record<string, string|undefined>} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.store.disputes({ status: q.status, open: q.open === 'true', paymentId: q.payment, before: ListCursors.before(q.cursor, ListCursors.DISPUTE), limit: limit + 1 });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: last.created_at, id: last.id }));
      return { items: items.map(dispute), nextCursor };
    });
    api.get('/disputes/:id', { ...read, schema: { params: Schemas.disputeParams } }, async (request) => ({ dispute: dispute(s.dispute(did(request))) }));
    api.post('/disputes/:id/evidence', {
      config: { audit: AuditClient.route('atc-payments.dispute.evidence', disputeTarget, (r, b) => ({ fields: Object.keys(/** @type {any} */ (r.body)?.evidence ?? {}), submit: /** @type {any} */ (r.body)?.submit === true, status: b?.dispute?.status })) },
      ...write, schema: { params: Schemas.disputeParams, body: Schemas.evidence },
    }, async (request) => ({ dispute: dispute(await s.disputeEvidence(did(request), /** @type {any} */ (request.body), request.apiKey.id)) }));
    api.post('/disputes/:id/accept', { config: { audit: AuditClient.route('atc-payments.dispute.accept', disputeTarget, (_r, b) => ({ status: b?.dispute?.status })) }, ...write, schema: { params: Schemas.disputeParams } }, async (request) => ({
      dispute: dispute(await s.acceptDispute(did(request))),
    }));

    api.get('/stats', read, async () => s.stats());
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const st = this.service.stats();
      const label = (/** @type {string} */ v) => v.replace(/[\\"\n]/g, '\\$&');
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP payments_total Payments by status.',
        '# TYPE payments_total gauge',
        ...Object.entries(st.byStatus).map(([k, v]) => `payments_total{status="${label(k)}"} ${v}`),
        '# HELP payments_ledger_net Net ledger balance (minor units) by currency.',
        '# TYPE payments_ledger_net gauge',
        ...st.balance.map((b) => `payments_ledger_net{currency="${label(b.currency)}"} ${b.net}`),
        '# HELP payments_outbox_pending Events waiting for atc-webhook-out; dead = attempts used up.',
        '# TYPE payments_outbox_pending gauge',
        `payments_outbox_pending{state="pending"} ${st.outbox.pending}`,
        `payments_outbox_pending{state="dead"} ${st.outbox.dead}`,
        '# HELP payments_provider_enabled Whether STRIPE_SECRET_KEY is set.',
        '# TYPE payments_provider_enabled gauge',
        `payments_provider_enabled ${st.provider === 'stripe' ? 1 : 0}`,
        '# HELP payments_disputes_due_soon Open disputes whose evidence is due within DISPUTE_WARN_HOURS.',
        '# TYPE payments_disputes_due_soon gauge',
        `payments_disputes_due_soon ${st.alerts.disputesDueSoon}`,
        '# HELP payments_orphan_intents Stripe intents of this service that hold or moved money without a payment here.',
        '# TYPE payments_orphan_intents gauge',
        `payments_orphan_intents ${st.alerts.orphanIntents}`,
        '# HELP payments_webhook_last_received_seconds Seconds since the last provider webhook; -1 when none was ever recorded.',
        '# TYPE payments_webhook_last_received_seconds gauge',
        `payments_webhook_last_received_seconds ${st.alerts.webhookLastReceivedSeconds ?? -1}`,
        '# HELP payments_payouts_synced_seconds Seconds since the payouts were last mirrored from the provider; -1 when never.',
        '# TYPE payments_payouts_synced_seconds gauge',
        `payments_payouts_synced_seconds ${st.payouts.syncedAt === null ? -1 : Math.max(0, Math.round((this.service.now() - st.payouts.syncedAt) / 1000))}`,
        ...AuditMetrics.lines(this.audit),
        ...(this.ops?.metricLines() ?? []),
        '# HELP payments_process_uptime_seconds Process uptime.',
        '# TYPE payments_process_uptime_seconds gauge',
        `payments_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
