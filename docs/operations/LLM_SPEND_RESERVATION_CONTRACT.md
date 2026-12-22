---
status: active
owner: helm-core
created: 2026-10-03
review_after: 2026-11-03
public_safety: Generic charge-contract candidate; no customer, credential, endpoint, or production evidence.
---

# LLM spend charge contract v2

Status: Core contract, additive schema, and Prisma/MySQL transaction adapter. The governed model gateway now joins reserve+dispatch claim and terminal+settlement in their respective transactions, but its trusted charge authority port has no default implementation. Thus default gateway dispatch is closed; no authoritative price/FX/policy verifier, production migration, deployment, or full-provider enforcement is claimed. Ledger and counter amounts are micros of the row's budget currency. The schema admits USD or CNY budgets (`20261218090000_llm_spend_budget_currency`); a month keeps one currency. The Prisma store creates the monthly counter in the reservation's budget currency, matches on it in its reservation update and refuses another currency in that month (`period_currency_conflict`); settle, unknown and release move micros only between a ledger row and a counter of the same currency (`spend_counter_currency_conflict`, a v1 row counting as USD). The `20261218100000_llm_spend_currency_triggers` triggers refuse the same mixtures from any writer: a counter's currency never changes, and a v2 ledger row is written or changed only in the currency of its month's existing counter. A read inside a trigger is a locking (shared) read, so every write path of the store takes its locks in one order: the period's compatibility fence, then the counter row (created first if absent, then `SELECT … FOR UPDATE`), then ledger rows; settle, unknown and release lock the counter before the ledger row. Every locking statement names the unique key with a plain equality next to its byte-exact comparison, so it locks that key's rows, not the whole index. Concurrency safety also relies on the Workspace row lock: governed egress locks the Workspace row (`SELECT … FOR UPDATE`) in the same transaction before it reaches this store, which serializes a workspace's spend writes; any caller wired in later, a recovery job included (`recoverExpiredReservations` has no runtime caller yet), must take the Workspace lock first as well. Known limit: a v2 ledger row written before its month has a counter is not checked, so a writer of both tables could pair a CNY row with a USD counter; the store never writes in that order and the runtime role holds no `DELETE`. A counter-insert trigger reading the ledger would close it, but its shared gap locks on the ledger index deadlock reservations of neighbouring months. The previous store wrote the ledger row before locking the counter, and with the triggers two of its reservations of one month always deadlock, so the code ships first and the triggers follow in a later window; their rollback runs before an application rollback. Governed egress charges a route in its declared cost currency (`costCurrency` on the route, USD when absent, which keeps an existing route's policy hash): the budget currency must equal it, and a CNY budget must be priced in CNY without an FX record (`egress_cost_currency_mismatch`, refused before any reservation or provider request); the claim compares `maximumChargeMicros` with the route cap `maxCostUsdMicros` only in that currency; the terminal receipt's `costCurrency` must be the route's (`terminal_cost_currency_route_mismatch`) and the reservation's budget currency (`terminal_spend_currency_mismatch`), and `actualCostUsdMicros` holds micro-units of that currency (the column name predates CNY). CNY receipts need `20261222090000_model_egress_cost_currency`, which widens the receipt CHECK constraints; that migration runs after the currency triggers and before the code that admits CNY. A CNY price in a USD budget requires an immutable FX snapshot reference and hash; the reference is recorded evidence, not proof that its issuer is trusted.

## Pre-call contract

`reserveSpend` accepts one immutable `SpendChargeQuote` per provider attempt. It requires an explicit non-negative `maximumChargeMicros`, USD budget currency, provider currency, operation and quote identity, price-book version/hash, policy approval reference, and a matching positive budget config version. USD quotes must not carry FX fields. CNY quotes must carry a complete FX snapshot reference/hash. Invalid or negative bounds fail before a store write; they are never clamped to zero.

The unique `(workspaceId, attemptRef)` row owns the attempt. A retry with the same complete identity is a duplicate and cannot authorize another call. Any changed quote, price, FX, policy mode/limit, period, model, provider, or maximum is a conflict. A period counter freezes the budget config version, mode, limit, and approval reference; a caller cannot reuse one config version with a larger ceiling or silently mix two policies.

The adapter commits the attempt row and counter change in one transaction. It admits only when:

```text
reserved + settled + unknown_bound + invariant_breach_bound + new_maximum <= monthly_budget
```

Explicit unlimited policy still records every maximum. Unconfigured policy fails closed. A signature-shaped string or stored reference never authenticates a price, FX snapshot, or approval; the gateway's separately governed charge authority must verify them inside the claim transaction before reservation.

## Settlement states

- `settled`: a known actual amount at or below the maximum releases the full maximum and adds the actual amount to settled spend.
- `unknown`: missing or ambiguous usage moves the maximum into `unknownBoundMicros`; it remains occupied and duplicates stay terminal.
- `released`: a confirmed non-consumed attempt releases the maximum.
- `invariant_breach`: a known actual amount above the maximum records the observation, moves the admitted maximum into a separate breach bound, and closes that period to new reservations. The adapter does not hide the overrun in the settled counter or free its occupancy.

Missing counters, overflow, state races, and transaction outcomes that are not confirmed roll back or surface as errors. Only confirmed Prisma unique/write conflicts receive bounded transaction retries. A lost commit acknowledgement must be reconciled with the same immutable key; it is not evidence that no write occurred.

## Upgrade and rollback boundary

The historical `20260917200000_llm_spend_ledger_candidate` migration remains byte-identical. The additive `20261003120000_llm_spend_charge_contract_v2` migration marks pre-v2 rows and counters as `contractVersion=1` and `legacy_unknown`; no price, currency, FX, or policy facts are invented. V2 refuses admission against a legacy counter until a future governed reconciliation flow resolves it.

The new columns default new writes from rolled-back v1 code to the same explicit legacy state. A zero-amount compatibility fence serializes v2 admission with a database trigger on legacy ledger inserts; it never stores or derives money. Once a legacy insert commits, the fence remains `legacy_unknown`, later v2 admission refuses, and `readTotals` exposes the quarantine while already-reserved attempts can still use the v2 adapter to settle, become unknown, or release. Database state checks reject an old v1 adapter's settlement of a v2 attempt because v1 cannot record the observed actual or enforce the over-maximum breach state; that transaction leaves the reservation occupied for v2 recovery. Old v1 release/unknown transitions remain compatible. This supports an application-code rollback while retaining the additive schema, but a rollback must still stop new provider dispatch because old code cannot supply v2 price provenance or safely settle v2 known usage. There is deliberately no destructive down migration: once v2 rows exist, removing their columns would destroy charge evidence. Database rollback is forward repair or restore from an independently approved backup.

The `20261218090000_llm_spend_budget_currency` migration widens the Workspace and ledger CHECK constraints to USD or CNY and adds `LLMSpendPeriodCounter.budgetCurrency` (NOT NULL, default USD). Its rollback, `prisma/rollback/20261218_rollback_llm_spend_budget_currency.sql`, runs whole with a stop-on-error client (`mysql --batch --default-character-set=utf8mb4`, never `--force`), after the application rollback and after `prisma/rollback/20261218_rollback_llm_spend_currency_triggers.sql` (it refuses while those triggers exist, since they read the counter column); the file also starts with `SET NAMES utf8mb4`, because string literals in the re-created CHECK clauses take the connection character set and a latin1 client would write `_latin1` literals. The identity running it needs SELECT, DELETE, ALTER, CREATE ROUTINE and ALTER ROUTINE on the database and relies on `automatic_sp_privileges=1` (otherwise grant EXECUTE); without ALTER ROUTINE the leading `DROP PROCEDURE IF EXISTS` fails with 1370 on every run, the first run on a database without the procedure included. Once the runtime that admits CNY is live, it applies only to a database without any CNY data. It refuses while any CNY budget, CNY ledger row or CNY counter exists (fix forward). Otherwise it narrows first, each copy validating every row (Workspace and the ledger back to USD-only, the counter CHECK to USD-only, added if it was dropped by hand), then drops the counter CHECK and column, and removes the migration record last. Every step reads `information_schema` and is skipped when already done, so a run interrupted by a lock wait timeout, a killed session or a CNY row committed after the checks is rerun as is. Until it completes the migration record stays, so `prisma migrate deploy` re-applies nothing of it: rerun the rollback, not the deploy. A deploy run anyway re-applies only the rolled-back trigger migration: while the counter column is there it re-creates the triggers (and the rollback refuses until they are rolled back again); once the column is gone it fails on that migration (1054) and records it as failed. In both cases rerun the trigger rollback, whose DELETE also removes a failed record, then this one. A CNY row committed after the checks makes the rerun refuse; that database holds CNY spend and fixes forward by re-running the migration's two widening statements (each drops and re-adds the same CHECK) through `mysql --batch --default-character-set=utf8mb4`, since the migration SQL has no `SET NAMES`. A failed run leaves the procedure behind; remove it with ``DROP PROCEDURE IF EXISTS `rollback_llm_spend_budget_currency`;``. `scripts/ci/verify-llm-budget-currency-rollback.sh` exercises completion (through a latin1 client), both interruptions, a late CNY ledger row and a late CNY counter, a counter whose CHECK was dropped by hand, each refusal and the comparison with a baseline schema on a real MySQL server.

Before the runtime admits CNY, the change that does so must, each with real-database evidence:

1. Create the monthly counter with an explicit `budgetCurrency` (this store's upsert does not set it, so every counter takes the default USD).
2. Match on currency in every UPDATE: the reservation update carries `budgetCurrency`, and settle, unknown and release check that the ledger row and the counter are in the same currency (no UPDATE here matches on currency).
3. Refuse, not reuse, a reservation in a new currency that meets the month's existing counter on the unique key `(workspaceId, periodKey)` after a mid-month switch.
4. Keep the Workspace, the signed approval, the quote, the ledger row and the counter in one currency, and prove a CNY reservation against a USD counter is refused.
5. In governed egress, establish the quote's currency before comparing `maximumChargeMicros` with the route cap `maxCostUsdMicros`, which is in the route's cost currency.
6. Add database triggers so that a counter's currency never changes and a v2 ledger row is in its month's counter currency, and prove that a restricted identity cannot change a counter's currency or write a CNY ledger row under a USD counter. Their upgrade note states the TRIGGER privilege and, with binary logging, the `log_bin_trust_function_creators` prerequisite; their own rollback drops them, covered by a case.
7. Remove the USD-only refusals of this store no later than item 6 is applied, and apply item 6 before governed egress admits CNY (item 8): the store's lock order must be live before the triggers (see the status above), and until egress admits CNY no CNY reservation reaches the store.
8. Keep refusing a non-USD budget in governed egress while the terminal receipt records `costCurrency: "USD"` and `actualCostUsdMicros` and the dispatch authority's terminal verification assumes USD; change them together, with real-database evidence, when egress admits CNY. (Done together: the route declares its cost currency, the receipt records it, the dispatch authority and the store refuse any mismatch, and the receipt constraints admit CNY through their own migration.)
9. State in the release runbook that once that runtime is live this migration's rollback applies only to a database without any CNY data.

## Minimal store API and database ACL

The runtime surface is limited to atomic `reserve`, `settle`, `markUnknown`, `release`, `readTotals`, and bounded expired-reservation listing. The store has no API for changing budget policy, approving price books, approving FX, deleting ledger rows, reopening breach periods, or dispatching a provider call.

A deployment role for this adapter must be denied `DELETE`, `TRUNCATE`, `DROP`, and policy/provenance administration. It may receive only the specific `SELECT`, `INSERT`, and `UPDATE` rights needed for `LLMSpendLedgerEntry`, `LLMSpendPeriodCounter`, and the amount-free `LLMSpendPeriodCompatibility` fence, plus read-only access to the later authoritative policy snapshot. It must not receive write access to Workspace budget configuration, price-book/FX authorities, provider credentials, or audit approval sources. CI uses a synthetic database owner to replay migrations, so its green result is transaction evidence and is not proof of least-privilege production grants.

| Role | Allowed | Must be denied |
|---|---|---|
| Runtime adapter | `SELECT`, `INSERT`, `UPDATE` on the two spend tables and compatibility fence; later, `SELECT` on approved policy/price/FX snapshots | `DELETE`, DDL, policy/price/FX writes, credential reads, approval writes |
| Reconciler | Bounded read plus named terminal reconciliation operation when implemented | Direct counter edits, reopening periods, policy/price/FX writes |
| Policy/price/FX authority | Versioned source administration under a separately approved role | Spend-ledger mutation and provider execution |
| Migrator | Time-bounded DDL during an approved window | Provider execution and standing runtime use |

For a staged application rollback, the old runtime role keeps its existing
`SELECT, INSERT, UPDATE` grants on the ledger and counter and receives **no**
grant on `LLMSpendPeriodCompatibility`. The migration-owned trigger runs with
its recorded definer and writes the fence when that old role inserts a legacy
ledger row. The v2 runtime additionally needs `SELECT`, `INSERT`, and only
`UPDATE (id)` on the fence for its idempotent lock statement; it must not have
direct `UPDATE (state)`. Site review must verify the trigger definer is the
approved migration principal and is not a reusable application login.

Site acceptance must save `SHOW GRANTS` for each role and negative executions showing that runtime `DELETE` on the ledger, runtime `UPDATE` on Workspace policy, and runtime DDL all fail. The repository does not create site users or embed grant credentials.

## Evidence and remaining activation gates

The unit suite verifies invalid bounds, immutable identities, config drift, CNY/FX shape, unknown occupancy, breach closure, idempotency, and recovery behavior. The isolated MySQL suite uses separate sessions and verifies contention for the last budget units, atomic rollback, duplicate ownership, terminal transitions, config and quote conflicts, legacy quarantine, overflow, breach closure, and ledger/counter reconciliation. It refuses a non-synthetic database target. CI replays all migrations on an ephemeral MySQL 8.4 service before running these tests.

Activation still requires both remaining layers:

1. A separately governed implementation of the gateway's charge authority must verify budget-policy approval, exact period rule, price book, FX snapshot where applicable, and provider cost observation inside the gateway transactions. The current default is `null` and refuses dispatch. A valid-looking reference or syntactic C1 declaration is not proof.
2. Every chargeable HTTP, worker, retry/provider-attempt, and CAIO path must use an atomic charged gateway. This slice covers the governed sync/deferred gateway only; other call paths have not been migrated. Unknown outcomes stay occupied and do not create zero-cost terminal receipts.

Until both layers and site-specific DDL/ACL approval are proven, this code is not a monthly hard limit. Adding environment keys or recording cost after a call does not close the gate.


## Protected signed authority registry candidate

`LLMSpendIssuerGrant` and `LLMSpendAuthorityRecord` are an empty-by-default,
same-database readback seam. A separately authenticated governance operator
must provision the workspace/key binding and independent reviewed grant pins.
Core supplies no key/grant/approval issuer API, automatic bootstrap or live
pricing authority. A reference, self-signed arbitrary key, content hash or
OWNER membership alone is not a credential. Runtime must have SELECT only on
both registry tables; issuance is a separate protected identity, and governance
revocation receives only UPDATE(revokedAt). Content fields are immutable and
revocation cannot be reversed. Database owners retain DDL authority and remain
part of the deployment trust boundary.

Signed canonical Ed25519 envelopes bind purpose, workspace, issuer, reviewer,
source receipt digest, version, payload and time. Noncanonical/duplicate JSON,
unknown keys, inactive reviewer, missing records, revoked/expired grants and
record/config/route/hash mismatches refuse. Workspace locking and current-lock
registry reads use the exact C2 reservation transaction. Time is read from the
DB after lock waits and must cover the actual C3 dispatch deadline. C3 derives
claim time/hash/lease from its transaction DB clock, then checks decision, policy,
projection, source authorization, readiness, runtime and lease again after
reservation and after audit waits. Caller `now` can only tighten rejection,
not supply future runtime authority; any expiry rolls the whole transaction back. Billing
period is an explicitly issued calendar-month policy and IANA zone; no default
period is inferred. Terminal transitions retain the original ledger period.

Only an issued `input-output-only-v1` SKU asserting that all charges are covered
by its two token rates is supported. Unknown cache/reasoning/tool/tier/tax
charges refuse. Rates and CNY-to-USD FX are bounded integer rationals; rounding
is upward. This metadata does not verify external provider pricing or usage.
`createRegisteredGovernedSpendAuthority` implements the existing C3 port as an
opt-in consumer, but all terminal verification refuses without a separate
trusted usage authority. An adapter-reported amount cannot settle/release;
unknown handling conservatively retains the original reservation. The default
gateway remains `spendAuthority:null`; ordinary executeLLMTask, direct provider
calls and other paid exits are not activated or covered by this candidate.

Run `npm run test:trusted-spend-authority` for canonical contracts. The explicit
`test:trusted-spend-authority:mysql` requires an owned disposable network-disabled
Unix socket, confirmed `helm_c4_budget_<digits>` database and synthetic issuer,
Workspace and users. It refuses absent targets rather than silently claiming a
DB pass. Existing C3 MySQL regression contains an opt-in registered-authority
chain that uses a real restricted Prisma transaction (only transport is
redirected; business and C2 implementations run unchanged). Its terminal refusal
is not proof of a provider-free outcome or a settled amount. Production schema,
ACL, issuance identity, actual price/FX/usage evidence and all-exit coverage
remain separate deployment gates.
