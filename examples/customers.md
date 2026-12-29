# Saved customers and off-session charges

A **customer** is a Stripe Customer this service knows by its own id (`cst_…`). Its saved payment methods live at Stripe and are read live; a payment with `customerId` + `paymentMethodId` is confirmed here, off-session, with no browser step: renewals, top-ups, pay-later orders.

## Create a customer

```bash
pay -X POST $PAY/v1/customers -H 'Idempotency-Key: user-501' -d '{"email":"ada@example.com","name":"Ada L.","metadata":{"userId":"501"}}'
```

```json
{ "customer": { "id": "cst_mv8…", "email": "ada@example.com", "name": "Ada L.", "metadata": { "userId": "501" }, "provider": { "name": "stripe", "id": "cus_…" }, "createdBy": "shop", "createdAt": "…", "updatedAt": "…" } }
```

`Idempotency-Key` is required (the same key replays the same customer). `GET /v1/customers?email=` finds one by address; `GET /v1/customers` pages newest first; `GET /v1/customers/:id` reads one.

## Save a method

```bash
pay -X POST $PAY/v1/customers/cst_mv8…/setup-intents -H 'Idempotency-Key: user-501-card-1'
# { "setupIntent": { "id": "seti_…", "status": "requires_payment_method", "customerId": "cst_mv8…" }, "clientSecret": "seti_…_secret_…" }
```

In the browser, Stripe.js collects the card and confirms the SetupIntent (`stripe.confirmSetup({ elements, clientSecret, confirmParams: { return_url } })`). The secret is answered once; a replay of the same key answers the setup intent without it. When the customer is done, the method is on the customer:

```bash
pay $PAY/v1/customers/cst_mv8…/payment-methods
# { "items": [ { "id": "pm_…", "type": "card", "brand": "visa", "last4": "4242", "expMonth": 12, "expYear": 2030, "createdAt": "…" } ], "nextCursor": null }
```

The list comes from Stripe at request time (first 100). Card numbers never reach this service.

## Charge off-session

```bash
pay -X POST $PAY/v1/payments -H 'Idempotency-Key: renewal-501-2026-11' -d '{"amount":1500,"currency":"eur","customerId":"cst_mv8…","paymentMethodId":"pm_…","description":"Renewal November"}'
```

```json
{ "payment": { "id": "pay_…", "status": "succeeded", "amount": 1500, "amountCaptured": 1500, "customerId": "cst_mv8…", "paymentMethodId": "pm_…", "customerEmail": "ada@example.com", "...": "..." }, "clientSecret": "" }
```

The answer is final: `succeeded` (ledger `charge` written, `payment.succeeded` queued), `requires_capture` with `capture: "manual"`, or `402 PROVIDER_DECLINED` when the card refuses (`details.providerCode`, for example `card_declined`; the decline is replayed for the same key, nothing was recorded). `customerEmail` defaults to the customer's address, so the Stripe receipt goes there. `GET /v1/payments?customer=cst_…` lists a customer's payments.

Checks before Stripe is called: the customer must exist here (`404 CUSTOMER_NOT_FOUND`), `paymentMethodId` needs `customerId` (`400 INVALID_ARGUMENT`), and the method must belong to that customer according to Stripe (`404 PAYMENT_METHOD_NOT_FOUND`), so a method id of another customer cannot be charged.

## Detach

```bash
pay -X DELETE $PAY/v1/customers/cst_mv8…/payment-methods/pm_…     # 204
```

The method can no longer be charged; past payments keep their `paymentMethodId`. The console's **Customers** page lists customers, shows the saved methods of one and detaches through a confirmation.

## Pitfalls

- A customer with `metadata.userId` is the normal link to your own user record; the service does not know your users.
- Off-session charges can fail with `authentication_required` when the bank insists on 3-D Secure; Stripe answers a decline. Fall back to an on-session payment (create without `paymentMethodId`, confirm in the browser).
- To forget a person, `POST /v1/customers/:id/anonymize` ([Finding and cleaning up payments](search-anonymize-reconcile.md#remove-the-person-from-a-customer)).
- Deleting the Customer at Stripe is a dashboard action; the row here stays and further charges answer `422 PROVIDER_REJECTED`.
