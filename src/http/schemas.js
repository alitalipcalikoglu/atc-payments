/** JSON Schemas for the HTTP surface. */
export class Schemas {
  static paymentId = { type: 'string', pattern: '^pay_[0-9a-z]{6,12}[0-9a-f]{16}$' };
  static customerId = { type: 'string', pattern: '^cst_[0-9a-z]{6,12}[0-9a-f]{16}$' };
  static paymentMethodId = { type: 'string', pattern: '^pm_[A-Za-z0-9]{6,64}$' };
  static STATUSES = ['pending', 'processing', 'requires_capture', 'succeeded', 'canceled', 'partially_refunded', 'refunded'];

  static create = {
    type: 'object', additionalProperties: false, required: ['amount', 'currency'],
    properties: {
      amount: { type: 'integer', minimum: 1, maximum: 99_999_999 },
      currency: { type: 'string', pattern: '^[A-Za-z]{3}$' },
      description: { type: 'string', maxLength: 500 },
      customerEmail: { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
      metadata: { type: 'object', maxProperties: 20, additionalProperties: { type: 'string', maxLength: 500 } },
      customerId: Schemas.customerId,
      paymentMethodId: Schemas.paymentMethodId,
      capture: { type: 'string', enum: ['automatic', 'manual'] },
    },
  };
  static capture = { type: 'object', additionalProperties: false, properties: { amount: { type: 'integer', minimum: 1, maximum: 99_999_999 } } };
  static customer = {
    type: 'object', additionalProperties: false,
    properties: {
      email: { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
      name: { type: 'string', minLength: 1, maxLength: 200 },
      metadata: { type: 'object', maxProperties: 20, additionalProperties: { type: 'string', maxLength: 500 } },
    },
  };
  static customerParams = { type: 'object', properties: { id: Schemas.customerId }, required: ['id'] };
  static paymentMethodParams = { type: 'object', properties: { id: Schemas.customerId, pmId: Schemas.paymentMethodId }, required: ['id', 'pmId'] };
  static customersQuery = {
    type: 'object', additionalProperties: false,
    properties: {
      email: { type: 'string', maxLength: 254 },
      limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
      cursor: { type: 'string', pattern: '^[0-9]{1,15}~cst_[0-9a-z]{6,12}[0-9a-f]{16}$' },
    },
  };
  static payoutsQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: { type: 'string', pattern: '^[0-9]{1,15}~po_[A-Za-z0-9]{6,64}$' } } };
  static refund = {
    type: 'object', additionalProperties: false,
    properties: { amount: { type: 'integer', minimum: 1, maximum: 99_999_999 }, reason: { type: 'string', enum: ['duplicate', 'fraudulent', 'requested_by_customer'] } },
  };

  static disputeParams = { type: 'object', properties: { id: { type: 'string', pattern: '^(dp|du)_[A-Za-z0-9]{6,64}$' } }, required: ['id'] };
  static disputesQuery = {
    type: 'object', additionalProperties: false,
    properties: {
      status: { type: 'string', pattern: '^[a-z_]{2,40}$' },
      open: { type: 'string', enum: ['true', 'false'] },
      payment: Schemas.paymentId,
      limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
      cursor: { type: 'string', pattern: '^[0-9]{1,15}~(dp|du)_[A-Za-z0-9]{6,64}$' },
    },
  };
  static evidence = {
    type: 'object', additionalProperties: false, required: ['evidence'],
    properties: {
      evidence: { type: 'object', minProperties: 1, maxProperties: 18, additionalProperties: { type: 'string', maxLength: 20_000 } },
      submit: { type: 'boolean' },
    },
  };

  static paymentParams = { type: 'object', properties: { id: Schemas.paymentId }, required: ['id'] };
  static listQuery = {
    type: 'object', additionalProperties: false,
    properties: {
      status: { type: 'string', enum: Schemas.STATUSES },
      email: { type: 'string', maxLength: 254 },
      customer: Schemas.customerId,
      currency: { type: 'string', pattern: '^[A-Za-z]{3}$' },
      minAmount: { type: 'string', pattern: '^[0-9]{1,9}$' },
      maxAmount: { type: 'string', pattern: '^[0-9]{1,9}$' },
      from: { type: 'string', format: 'date-time' },
      to: { type: 'string', format: 'date-time' },
      metaKey: { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,40}$' },
      metaValue: { type: 'string', maxLength: 500 },
      limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
      cursor: { type: 'string', pattern: '^[0-9]{1,15}~pay_[0-9a-z]{6,12}[0-9a-f]{16}$' },
    },
  };
  static reconcile = { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, repair: { type: 'boolean' }, payouts: { type: 'boolean' } } };
  static ledgerQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' }, cursor: { type: 'string', pattern: '^[0-9]{1,15}$' } } };
  static eventsQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: { type: 'string', pattern: '^[0-9]{1,15}~[^\\u0000-\\u001f]{1,255}$' } } };
}
