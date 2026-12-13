# API keys and roles

```bash
PAYMENTS_API_KEYS=shop:<64 hex>:write,atc-console:<64 hex>:write,finance:<64 hex>:read
```

| Role | Can |
|---|---|
| `read` | Payments, refunds, ledger, provider events, stats, metrics |
| `write` | Also create, cancel, sync and refund (a `write` key reads too: every write flow looks its payment up) |
| `readwrite`, `admin` | Same as `write`; accepted so one key scheme works across the platform |

The role is required. A key without the role gets `403 FORBIDDEN` before the body is validated, so a wrong key with a broken body is a permission error first. Idempotency keys are per API key. The webhook endpoint takes no key.
