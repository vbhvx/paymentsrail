# User flow (simulation)

Payments Rail is an API-first, simulated payments rail. There is no real money, card or bank. The reference
"Rivet" user flow was applied in its lighter form: public pages plus merchant API-key management. Full merchant
self-signup with billing was deliberately not built (owner decision).

## What exists

Public pages (static, served by the API from `dist/web`, built from `web/`):

| Route | Content |
|---|---|
| `/` | Landing page, nav links to every public page, CTA to the console |
| `/explore/` | The six parts of the rail |
| `/pricing/` | Three simulated usage tiers (Sandbox, Growth, Scale): daily request quota and rate, no charge, no checkout |
| `/about/` | What it is and its principles |
| `/contact/` | A form that opens the visitor's mail program (a `mailto:` link, nothing is stored). No recipient is configured: set `data-to` on the form before publishing |
| `/docs/` | Quick start, configuration, authentication, API reference, deployment, testing |

Every public page ends with a call to action to `/console/` and to the docs.

Console (`/console/`, React, hash routes):

- Sign in with a merchant API key (`prk_...`) or the operator token (`ADMIN_TOKEN`). Kept in sessionStorage only.
- A merchant key opens the **API keys** page: list own keys, create a key (choose scopes and a label; the secret
  is shown once), revoke a key. It uses `GET/POST /v1/keys` and `POST /v1/keys/:id/revoke`.
- The operator token opens the existing operator console (overview, payments, deliveries, reconciliation,
  merchants and keys), unchanged.
- Sign out clears the token.

API rules for `/v1/keys`: needs `read` to list and `write` to create or revoke; a key can only create keys with
scopes it already has and a rate/burst no higher than its own; a merchant sees and revokes only its own keys
(another merchant's key id answers 404); revocation applies on the next request. The existing merchant and key
model (`merchants`, `api_keys`, `createKey`, `revokeKey`) is reused; no schema change.

## Flow sections intentionally not applicable

| Section | Why |
|---|---|
| Sign up, login, email verification, 2FA, OAuth, password recovery | Merchants are created by an operator and authenticate with API keys; there are no end-user accounts, passwords or emails to verify. Adding them would need a users and sessions model and a mailer for no benefit to an API product. |
| Onboarding (4 steps) | No profile, preferences or workspace to configure; the first action is creating a key. |
| Account settings, profile, deactivation, deletion | No user account. Revoking keys is the equivalent of disabling access. |
| Billing and subscription, cards, invoices | The "plans" are quota tiers an operator sets (`daily_quota`, `rate_per_sec`). Fake checkout would mislead. |
| Sessions list, change password, notifications, inbox, files | No sessions or passwords; ledger, webhooks and events already cover notifications; there is nothing to upload. |
| Help and support | Docs page and Contact `mailto:` only; no ticketing. |

Ledger, idempotency and webhook logic were not touched.

## Running the tests locally

```
eval "$(bash scripts/pg-local.sh start)"      # throwaway Postgres, exports TEST_DATABASE_URL
npm run typecheck
npm test                                      # includes test/merchant-keys.test.ts
npm run build
bash scripts/pg-local.sh stop
```

`test/merchant-keys.test.ts` covers `/v1/keys` (create, one-time secret, scope and rate caps, revoke, cross-merchant
isolation) and that every public page is served, links the others and has a console CTA.
