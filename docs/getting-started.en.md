---
status: active
owner: helm-core
created: 2026-04-29
review_after: 2026-07-28
# frontmatter backfilled by scripts/docs-frontmatter-backfill.ts on 2026-05-19
# rationale: default — no archive/dormant signal in path
---
> **Language / 语言**：**English** · [中文](getting-started.md)

# Developer Quickstart

This guide is for developers running Helm locally **for the first time**. By the end you should be able, in about 15 minutes, to:

1. Install dependencies
2. Bring up MySQL
3. Run migrations + seed
4. Start the dev server and see "Today's work" at `/dashboard`
5. Know which doc to read next

If you only want a 90-second demo, go back to [README.en.md](../README.en.md#90-seconds-to-see-helm) and use `docker compose up`.

---

## 0. Requirements

| Item | Min version | Notes |
|---|---|---|
| Node.js | 20.x (LTS recommended) | 16.x is no longer supported |
| npm | 10.x | The repo uses npm; no pnpm/yarn lockfile is configured |
| MySQL | 8.4 | Local or remote; local Docker recommended |
| Git | 2.30+ | LFS not required |
| OS | macOS / Linux / WSL2 | Native Windows is not part of the validated mainline |

Optional (as needed):

- Docker Desktop / OrbStack / colima — to run MySQL locally
- VS Code / Cursor / JetBrains — the repo ships with `.vscode/` recommendations

---

## 1. Clone

```bash
git clone https://github.com/Helm-OpenSource/helm-public.git
cd helm-public
```

---

## 1.1 Mainland China / restricted-network setup (optional)

If your network has unreliable access to Docker Hub or `registry.npmjs.org`,
treat mirrors as **local environment configuration**. Do not commit private
mirrors, tokens, or credentials.

For local `npm install`, copy the template:

```bash
cp .npmrc.example .npmrc
```

The template only sets:

```ini
registry=https://registry.npmmirror.com
```

For `npm ci` inside the Docker build, pass the same mirror:

```bash
NPM_REGISTRY=https://registry.npmmirror.com docker compose up --build
```

This build arg only affects npm downloads inside the image. `node:22-slim` and
`mysql:8.4` still come through your Docker daemon; if Docker Hub is unreliable,
configure an organization-approved registry mirror in Docker Desktop /
OrbStack / colima or your enterprise mirror gateway, for example:

```json
{
  "registry-mirrors": [
    "https://<your-org-approved-dockerhub-mirror>"
  ]
}
```

The image build also reaches Debian `apt` mirrors to install OpenSSL / CA
certificates. If your enterprise network blocks that path too, configure Docker
/ enterprise network proxy first, or replace the base image in your fork with
an organization-approved one.

Delete the local `.npmrc` file to return to the default npm registry.

---

## 2. Install dependencies

```bash
npm install
```

The `postinstall` step only runs the local macOS lightningcss signature helper;
it does **not** generate the Prisma client. After MySQL and `.env` are ready,
run `npm run db:generate` explicitly in step 5.

---

## 3. Bring up MySQL

Easiest path — run a local instance with Docker:

```bash
docker run -d --name helm-mysql \
  -e MYSQL_ROOT_PASSWORD=root \
  -e MYSQL_DATABASE=helm2026 \
  -p 3306:3306 \
  mysql:8.4
```

Default `DATABASE_URL` after that:

```
mysql://root:root@127.0.0.1:3306/helm2026?charset=utf8mb4
```

This matches `.env.example` and `docker-compose.yml`. If you already have MySQL,
skip this step and replace the URL in `.env`.

---

## 4. Configure environment variables

```bash
cp .env.example .env
```

`.env` is split into three tiers:

### MUST (minimal set, required)

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | MySQL connection string |
| `APP_URL` | Usually `http://localhost:3000` for local dev |
| `CONNECTOR_TOKEN_SECRET` | At least a 32-byte random string. Generate with `openssl rand -hex 32` |
| `CONNECTOR_TOKEN_SECRET_ID` | Current connector-token encryption key version; change it when rotating the secret |
| `CONNECTOR_TOKEN_SECRET_PREVIOUS` / `CONNECTOR_TOKEN_SECRET_PREVIOUS_ID` | Keep the previous secret and matching version during the rotation window, then clear them after old tokens are rewritten |

### OPTIONAL_AI (falls back to placeholder)

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY` | Any OpenAI-compatible endpoint works |
| `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL` | Qwen (DashScope) provider credential and endpoint |
| `LLM_BASE_URL` / `LLM_MODEL` | Local / alternative models |

When missing, the UI does not crash; it shows an "LLM not configured" notice.

LLM call logs keep only metadata such as output length, success state, and detected PII patterns. `LLMCallLog.outputSummary` does not persist raw LLM output or ASR transcript text.

### OPTIONAL_CONNECTORS (enable as needed)

DingTalk · WeCom · HubSpot · Salesforce · Stripe · Alipay · WeChat Pay.

Leave them all blank on a first run.

### OPTIONAL_SCHEDULERS (all off by default)

| Variable | Purpose |
|---|---|
| `SIGNAL_COLLECTION_SCHEDULER_ENABLED` | Signal collection scheduler; only starts when `true` |
| `LIGHT_CHAIN_FOLLOW_THROUGH_CRON_ENABLED` | Daily follow-through sweep for the light task chain: produces **internal reminders and audit entries** for overdue / stalled action items and commitments — no external sends, no task-state mutation. Deployment-level switch that sweeps every workspace in the database; validate the cadence on an internal workspace first, see [the self-tenant operating runbook §5](./product/HELM_SELF_TENANT_OPERATING_RUNBOOK.md) |
| `HELM_CAIO_ATTENTION_REMINDERS_ENABLED` | CAIO attention reminders, escalations and evaluation watchdog (every 5 minutes): targeted in-app notices only, no external send, no case-state change; starts only on `true` or `1`, and scans only after an overlay registers the tenant reminder policy (Not wired into process startup in this release, so setting it has no effect yet; it is wired with the next startup-file admission update.) |

None of these schedulers affects a first run; leave them blank / `false`.

### DEPLOYMENT_ENTRY (optional deployment entry)

| Variable | Purpose |
|---|---|
| `HELM_DEPLOYMENT_ENTRY_PROFILE` | Entry type: `public`, `cloud`, `tenant`, or `first-party` |
| `HELM_DEPLOYMENT_ENTRY_DISPLAY_NAME` | Product or workspace entry name |
| `HELM_DEPLOYMENT_ENTRY_COMPANY_NAME` | Optional owning-company label; Core reads generic configuration and embeds no company |
| `HELM_DEPLOYMENT_ENTRY_HOME_PATH` | Default same-origin path after successful sign-in |
| `HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS` | One required allowlist option for `tenant` / `first-party` |
| `HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS` | System-key allowlist that can replace or supplement slugs |
| `HELM_DEPLOYMENT_SELF_SERVE_SIGNUP` | Available only to `public` / `cloud`; private entries always disable it |
| `HELM_AUTH_EMAIL_ENTRY_ENABLED` | Compatibility sign-in with an email address alone, used by invited members and the built-in `/demo`. **Off by default**: unset, empty and invalid values are all off; only an explicit `true` turns it on. **The default changed**: an unset value used to mean on, so a deployment that still needs this entry must set `true`. While it is off the server refuses this sign-in and existing EMAIL_ENTRY, empty or unknown-provider sessions stop working; those members sign in again with a password or SSO; a phone code works only for a verified phone on a deployment that delivers SMS. **Before upgrading**, count the members without a password: for invited members, set `HELM_AUTH_MEMBER_ACTIVATION_ENABLED=true` and send activation links to set a first password; active members without one should sign in and set it while this entry is still on, or use SSO. Until that is done you can set `true` for the time being. Independent of self-serve signup. |
| `HELM_AUTH_MEMBER_ACTIVATION_ENABLED` | Disabled by default. Enable only after governed organization creation/approval and private administrator delivery are ready. `/settings/member-activation` issues first-password credentials; it does not reset existing passwords or attest email ownership. |
| `HELM_ORGANIZATION_CREATION_MODE` | Omitted or `self-service` preserves direct creation. `governed` rejects ordinary organization creation on the server; a deployment-owned approval transaction must use controlled provisioning. Invalid values reject creation. |

`first-party` uses a minimal internal sign-in home. An explicitly configured
company name containing control characters or more than 120 characters fails
closed. This display setting does not replace registration evidence or activate
the legal identity on public legal pages.

`/login` imports the fixed `app/(auth)/login/appearance.css` build target. In
Public Core it contains generic comments only, preserving the default appearance.
An approved deployment build may compose static CSS into this single target.
Deployment styles and assets remain deployment-owned; Core imports no customer
content and adds no runtime configuration key. Scope CSS to
`[data-helm-auth="login"]` and select parts through `data-helm-auth-part`:
`header`, `brand`, `controls`, `main`, `intro`, `eyebrow`, `title`, `description`,
`notice` or `panel`. The title uses the existing deployment display name and UI
language as an absolute title, preventing an inherited parent-layout brand template.
Style composition does not change signup, SSO, cookies, tabs or redirects.
The build may supply a public logo at `public/assets/logo.svg`. Only the exact
`/assets/logo.svg` path bypasses login and identity-setup redirects; the asset
directory and child paths are not exempted.

When a visitor opens a protected workspace link, the sign-in page carries the
original local destination in `callback`. After sign-in and any required
workspace selection or identity setup, the browser returns to the original
path and query. It also restores the fragment when the browser retains it
through the sign-in redirect. The destination still checks the active workspace
and access permissions. External members use their registered entry, and a
missing or invalid callback uses the default entry.

### RUNTIME_ATTESTATION (optional source-built release binding)

| Variable | Purpose |
|---|---|
| `HELM_HEALTH_ATTESTATION_MODE` | Missing, empty, or exact `reachability` preserves the existing public reachability check; only exact `artifact-bound` enables source-release binding |
| `HELM_RUNTIME_DEPLOYMENT_ID` | Non-secret opaque ID injected by the private release process; 1–128 ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._:-]*` |
| `HELM_RUNTIME_NODE_ID` | CAIO attention node identity of this host (one per host, non-secret, matching `[A-Za-z0-9][A-Za-z0-9._-]{0,95}`). Only together with an `artifact-bound` deployment ID does the process write its RuntimeNode heartbeat and does the local capability probe report this node, so a readiness proof can pass; missing or invalid means no heartbeat and intake stays paused (Not wired into process startup in this release, so setting it has no effect yet; it is wired with the next startup-file admission update.) |
| `HELM_RUNTIME_NODE_ROLE` | Process role reported by the heartbeat, matching `[a-z][a-z0-9_-]{0,31}`; missing or empty means `http`, an invalid value disables the heartbeat (Not wired into process startup in this release, so setting it has no effect yet; it is wired with the next startup-file admission update.) |

`artifact-bound` is explicit opt-in. A missing, oversized, whitespace-bearing,
control-character-bearing, or otherwise invalid ID makes `GET /api/health`
return a fixed `503` response without reflecting the rejected value. A valid ID
is returned as `data.runtimeDeploymentId` so a source-deployment heartbeat can
bind the running process to a verified release receipt. The existing `200`
contract remains unchanged in default `reachability` mode; public health still
does not prove database, customer workload, webhook, connector, or production
adoption readiness.

### PUBLIC_IDENTITY (optional, required review before a public production launch)

| Variable | Purpose |
|---|---|
| `HELM_PUBLIC_OPERATOR_DISPLAY_NAME` | Product/deployment operator display name on `/terms` and `/privacy`; not a legal-name claim |
| `HELM_PUBLIC_OPERATOR_LEGAL_NAME` | Legal operator name; set only after the deployment's private release process verifies registration evidence |
| `HELM_PUBLIC_OPERATOR_REGISTRATION_VERIFIED` | Accepts only `true` / `false`; the legal name renders only for exact `true` |

The public Core default stays tenant-neutral and `false`. `npm run validate:env`
fails when verification is ambiguous or set to `true` without a legal name. Public
Core carries no company-registration evidence. A production launch still requires
deployment-specific legal text, privacy, filing, domain, and contact-channel review.

### China delivery profile preflight (optional)

If this fork is being prepared for a China customer delivery, first align the
local `.env` profile and network mirror hints:

```bash
# .env
HELM_DEPLOYMENT_REGION="cn"
HELM_DATA_RESIDENCY="cn"
NPM_REGISTRY="https://registry.npmmirror.com"
LLM_DEFAULT_PROVIDER="qwen"
DASHSCOPE_API_KEY="<your-dashscope-key>"
ASR_ENABLED="false"
```

Then run the read-only static doctor:

```bash
npm run delivery:doctor -- --region cn
```

The command does not make network calls or read customer systems. It flags
common China-delivery misconfigurations: Qwen configured with only
`OPENAI_API_KEY`, region / residency still set to `global`, missing npm mirror
hints, or enabling ASR under a China profile while selecting OpenAI or selecting
DashScope without its required key.

---

## 5. Initialize the database

```bash
npm run db:generate    # generate Prisma client
npm run db:migrate     # apply migrations
npm run db:seed        # load development sample data
```

If migration fails with an extension-SQL related error, run:

```bash
npm run db:migrate     # rerun the migration entrypoint
```

If it still fails, first confirm that `.env` `DATABASE_URL` matches your MySQL
startup parameters.

To reset (**this destroys local data**):

```bash
npm run db:reset
```

---

## 6. Start the dev server

```bash
npm run dev
```

Open in a browser:

| URL | What you see |
|---|---|
| http://localhost:3000 | Public landing page |
| http://localhost:3000/dashboard | Today's work (login required) |
| http://localhost:3000/mobile | Mobile Ask Helm |
| http://localhost:3000/setup | 6-step setup wizard |

The seed data ships with demo accounts — sign in via `/login` using one of the seeded emails.

---

## 7. Verify your environment

Run the minimal verification chain:

```bash
npm run typecheck
npm run lint
npm run test
```

If you intend to submit a PR, run the full chain before committing:

```bash
npm run db:reset
npm run self-check
npm run check:boundaries
npm run typecheck
npm run lint
npm run test
npm run build
npm run e2e
npm run quality:regression
```

---

## 8. Troubleshooting

### `prisma generate` can't find a binary
Usually a Node-version issue. Confirm `node -v` ≥ 20, then delete `node_modules` and reinstall.

### MySQL 8.4 complains about `caching_sha2_password`
Make sure the password in your connection string matches the one you started MySQL with. Prisma uses the native protocol; no extra config needed.

### `npm run e2e` fails in CI but passes locally
Run `npx playwright install chromium` locally too, to ensure browsers are installed. E2E uses a random port in the 65xxx range by default.

### Dev server starts but `/dashboard` redirects to `/login`
Expected — the seed data requires a sign-in. If even `/login` won't submit, double-check that `CONNECTOR_TOKEN_SECRET` is set.

### Don't want MySQL — can I use SQLite?
**No.** SQLite has been fully retired; the SQLite schema and migration archive have been removed from the repository (history remains in git). Use MySQL 8.4.

---

## 9. Directory cheat sheet

| Path | Purpose |
|---|---|
| `app/` | Next.js App Router — current route owner |
| `features/<domain>/` | Domain logic, pages, server actions |
| `data/queries.ts` | Current query aggregation layer |
| `lib/<domain>/` | Domain services, memory, AI, connectors, billing |
| `components/` | Cross-domain reusable UI |
| `prisma/` | Schema, migrations, seed |
| `scripts/` | Verification, self-check, maintenance |
| `tests/e2e/` | Playwright E2E |
| `docs/` | Product / architecture / implementation docs (mostly Chinese) |
| `report-skills/` | BI-report proactive-push skill package spec (assets live per extension) |
| `external-resource-kit/` | External resource intake kit (standalone from product runtime; entry `kit:dry-run`) |

---

## 10. What to read next

- Architecture philosophy: [../AGENTS.md](../AGENTS.md) §1-§4 *(Chinese)*
- UI changes: [../DESIGN.md](../DESIGN.md) *(Chinese)*
- Adding a connector: [integrations/INTEGRATION_TEMPLATE.md](integrations/INTEGRATION_TEMPLATE.md)
- Current priorities: [../WORKING-CONTEXT.md](../WORKING-CONTEXT.md) *(Chinese)*
- Submitting a PR: [../CONTRIBUTING.en.md](../CONTRIBUTING.en.md)
- Full doc index: [README.md](README.md) *(Chinese)*

> The deeper internal docs are Chinese-only. They are plain Markdown — machine translation works well if you need a fast read.

---

## 11. Where to ask for help

- GitHub Issues — prefer public questions so others can find them
- WeChat `ffjw0821` — contact us / partnership topics / community coordination
- WeChat Official Account `Helm开源经营系统` (WeChat ID `HelmCoreCN`) — announcement channel, not the default support queue
- Security vulnerabilities — **do not** use public issues; see [../SECURITY.md](../SECURITY.md)
