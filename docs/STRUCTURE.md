# App Structure Standard: Mini Payments Rail

Archetype **B, developer platform / API service with a console** (`App_Structure_Standard.md`, section 4).
The product is the `/v1` API and its guarantees; the console is an operator view onto it. Sections that would
only exist to match the template are marked N/A with the reason, per the standard's rule "no claim without
evidence".

| # | Section | Status | Notes or reason |
|---|---|---|---|
| 1 | Landing | **Build** | `/`: one-sentence intro, four of the seven guarantees as cards each tied to a test or drill, drill results, measured load numbers, design, limits and questions, primary CTA "Open the console", secondary "Read the source". States "simulation" above the fold. No user counts, logos or testimonials. |
| 2 | Explore | **Adapt** | No public demo is deployed (local build only). With `npm run dev` running, `npm run seed` loads demo merchants, payments, refunds, a dead-lettered delivery and a reconciliation report, so the console shows real state within two minutes of a clean install. |
| 2 | Pricing | **N/A** | A simulation that moves no money has nothing to price. Simulated tiers would imply charges; the landing says "free, portfolio simulation" instead. |
| 2 | About | **Adapt** | A section on the landing page and the README: who built it, why, status ("portfolio project, simulation, not for production use") and the limits. |
| 2 | Contact | **Adapt** | Repository issues link on the landing page. A contact form would be surface area (spam, rate limits) with no operator to read it. |
| 2 | Documentation | **Build** | `README.md` (quick start, design, decisions, testing, limits), `docs/api.md` (reference, error codes, webhook contract), `docs/GUARANTEES.md`, `docs/THREATS.md`, `docs/DRILLS.md`, `docs/LOAD.md`. All exist. |
| 3 | Sign up / Log in | **Adapt** | No end-user accounts. Merchants are created by the operator (`POST /admin/merchants`); the console signs in with an operator token held only in `sessionStorage`. Merchants authenticate with API keys (section 7, keys). |
| 4 | Email verification | **N/A** | No email addresses are collected; merchants are operator-created demo records. |
| 4 | OTP | **N/A** | Single operator token for a local console; a second factor would be theatre without real users. |
| 4 | OAuth | **N/A** | No third-party sign-in: there are no user accounts to link. |
| 4 | Password recovery | **N/A** | No passwords. A lost API key is revoked and a new one issued (shown once). |
| 5 | Onboarding | **Adapt** | "First API call" guide: the README quick start and `docs/api.md` walk through create key → account → top-up → payment → webhook → refund with `curl`. |
| 6 | Main workspace | **Build** | The console (`/console`): payments, ledger entries per payment, webhook deliveries with retry status, reconciliation report. |
| 7 | Dashboard | **Build** | Console overview: invariant checker status, payment counts by status, webhook backlog by state, last reconciliation result, and the next action (e.g. "3 dead deliveries: replay"). |
| 7 | Explore / Discover | **Adapt** | Payment list filtered by merchant and status; delivery list filtered by state. No search engine. |
| 7 | Products / Services | **N/A** | The rail has no catalogue; payments carry an amount and a description only. |
| 7 | Projects / Workspace | **Build** | Merchants and their API keys: create a key (secret shown once), see prefix, scopes, last use, revoke. |
| 7 | Analytics / Reports | **Build** | Reconciliation report (matched, missing, extra, mismatched, duplicate, unknown outcome) and `GET /admin/metrics` (request counts and latency by route, webhook backlog, pool). |
| 7 | Notifications | **Adapt** | Webhooks are the notification channel. In the console, dead-lettered deliveries and reconciliation mismatches are flagged on the dashboard; no in-app inbox. |
| 7 | Messages / Inbox | **N/A** | Nobody messages anybody in a payments API. |
| 7 | User profile | **N/A** | No user accounts; a merchant record has a name only. |
| 8 | Settings | **Adapt** | Per-key rate and burst, per-merchant daily quota, per-endpoint retry policy: set through the admin API, shown in the console. No preferences screen. |
| 8 | Billing | **N/A** | Billing for a simulation would be a fake screen, and the standard asks for "Demo billing" labels on simulated ones. Nothing is charged; the landing page and README say so instead. |
| 8 | Subscription | **N/A** | No plans or tiers to subscribe to, for the same reason as Pricing. |
| 8 | Security settings | **Adapt** | Key revocation and the key list (prefix, scopes, last used) in the console. No sessions to list: the console token is a single operator secret from the environment. |
| 8 | Help and support | **Adapt** | `docs/` and the README "Runbook" section (restart, replay events, rerun reconciliation); issues link. |
| 9 | Logout | **Adapt** | Console "Sign out" clears the token from `sessionStorage`. There is no server session to invalidate. |
| 9 | Deactivation | **N/A** | No user accounts. A merchant's keys can be revoked, which stops all its API access immediately. |
| 9 | Deletion | **N/A** | Ledger and events are retained permanently by design (INV-3); there is no personal data to delete. Payment descriptions are the only free text and are demo data. |

## Quality gates that apply

- **End-to-end (8.1):** the account flows do not apply (no accounts). The flow that does is
  "create payment → bank → ledger → event → webhook → console", covered by `test/e2e.test.ts` (API level) and the
  Playwright screenshot script `scripts/screenshots.ts` (console renders the seeded state).
- **Security (8.2):** keys hashed and constant-time compared, rate limits per key, per-merchant authorization on
  every query, secrets only in the environment. `npm audit` was not run (see `docs/THREATS.md`, "Not mitigated").
- **Honesty (8.3):** "simulation" appears on the landing, the console header and the README.
