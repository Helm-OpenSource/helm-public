import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createPrismaSpendReservationStore, reserveSpendInTransaction, transitionSpendInTransaction,
} from "./spend-reservation-prisma-store";
import { recoverExpiredReservations, settleReservation } from "./spend-reservation";

const configuredUrl = process.env.SPEND_RESERVATION_MYSQL_DATABASE_URL;
if (process.env.SPEND_RESERVATION_MYSQL_REQUIRED === "1" && !configuredUrl) {
  throw new Error("isolated_spend_reservation_database_required");
}

function assertIsolatedTarget(databaseUrl: string): URL {
  const parsed = new URL(databaseUrl);
  const database = decodeURIComponent(parsed.pathname.slice(1));
  const expected = process.env.SPEND_RESERVATION_MYSQL_EXPECTED_DATABASE;
  if (parsed.protocol !== "mysql:" || !expected || database !== expected || !parsed.username) {
    throw new Error("isolated_database_identity_invalid");
  }
  const socket = parsed.searchParams.get("socket");
  const container = process.env.SPEND_RESERVATION_MYSQL_CONTAINER;
  if (socket !== null) {
    if (!/^helm_llm_budget_[0-9]{8}$/u.test(database) ||
      !["localhost", "127.0.0.1"].includes(parsed.hostname) || !isAbsolute(socket) || !socket || container) {
      throw new Error("synthetic_socket_target_invalid");
    }
    const socketStat = lstatSync(socket);
    const parentStat = statSync(dirname(socket));
    if (!socketStat.isSocket() || socketStat.uid !== process.getuid?.() ||
      parentStat.uid !== process.getuid?.() || (parentStat.mode & 0o022) !== 0) {
      throw new Error("synthetic_socket_permissions_invalid");
    }
  } else if (database !== "helm_caio_p1d_ci" || parsed.hostname !== "127.0.0.1" ||
    parsed.port !== "3306" || process.env.GITHUB_ACTIONS !== "true" ||
    !container || !/^[a-f0-9]{12,64}$/u.test(container)) {
    throw new Error("ephemeral_ci_target_invalid");
  }
  return parsed;
}

function mysqlDdl(sql: string): void {
  if (!configuredUrl) throw new Error("isolated_spend_reservation_database_required");
  const parsed = assertIsolatedTarget(configuredUrl);
  const socket = parsed.searchParams.get("socket");
  const password = decodeURIComponent(parsed.password);
  const mysqlArgs = socket
    ? ["--protocol=SOCKET", `--socket=${socket}`]
    : ["--protocol=tcp", "--host=127.0.0.1"];
  mysqlArgs.push(`--user=${decodeURIComponent(parsed.username)}`, decodeURIComponent(parsed.pathname.slice(1)));
  const container = process.env.SPEND_RESERVATION_MYSQL_CONTAINER;
  const result = container
    ? spawnSync("docker", ["exec", "-i", "-e", "MYSQL_PWD", container, "mysql", ...mysqlArgs], {
      input: sql, encoding: "utf8", env: { ...process.env, MYSQL_PWD: password },
    })
    : spawnSync("mysql", mysqlArgs, {
      input: sql, encoding: "utf8", env: { ...process.env, MYSQL_PWD: password },
    });
  if (result.status !== 0) throw new Error("isolated_mysql_ddl_failed");
}

describe.skipIf(!configuredUrl)("Prisma spend reservation in isolated MySQL", () => {
  // Vitest still evaluates a skipped describe callback. Return before any
  // client is constructed, so ordinary unit runs never attempt a DB connection.
  if (!configuredUrl) {
    it.skip("requires an explicit isolated MySQL target", () => {});
    return;
  }
  const url = configuredUrl;
  const a = new PrismaClient({ datasources: { db: { url } } });
  const b = new PrismaClient({ datasources: { db: { url } } });
  const storeA = createPrismaSpendReservationStore(a);
  const storeB = createPrismaSpendReservationStore(b);
  const workspaceId = `synthetic-${randomUUID()}`;
  const now = new Date("2026-10-03T04:00:00.000Z");
  let validatedTarget = false;

  const record = (attemptRef: string, maximumChargeMicros = BigInt(400), periodKey = "2026-10") => ({
    workspaceId, periodKey, periodPolicyVersion: "shanghai-month.v1", attemptRef,
    contractVersion: 2 as const, operationRef: `operation:${attemptRef}`,
    quoteRef: `quote:${attemptRef}`,
    quoteHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    maximumChargeMicros, budgetCurrency: "USD" as const, providerCurrency: "USD" as const,
    budgetConfigVersion: 7, priceBookRef: "price-book:synthetic", priceBookVersion: "2026-10-03",
    priceBookHash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    fxSnapshotRef: null, fxSnapshotHash: null, policyApprovalRef: "approval:synthetic",
    provenanceState: "complete" as const,
    budgetMode: "limited" as const, budgetLimitMicros: BigInt(1_000),
    provider: "synthetic", model: "synthetic-model",
    expiresAt: new Date(now.getTime() + 60_000),
  });

  // Mirrors the base v1 transaction shape: legacy ledger insert, counter
  // upsert, then conditional counter increment. It exists only to prove schema
  // compatibility and mixed-version quarantine against a real MySQL server.
  const legacyReserve = (client: PrismaClient, attemptRef: string, periodKey: string,
    reserveMicros = BigInt(100), legacyWorkspaceId = workspaceId) =>
    client.$transaction(async (tx) => {
      await tx.lLMSpendLedgerEntry.create({ data: {
        id: randomUUID(), workspaceId: legacyWorkspaceId, periodKey, periodPolicyVersion: "shanghai-month.v1",
        attemptRef, state: "reserved", reservedMicros: reserveMicros, provider: "synthetic-v1",
        model: "synthetic-v1", expiresAt: new Date(now.getTime() + 60_000),
      } });
      await tx.lLMSpendPeriodCounter.upsert({
        where: { workspaceId_periodKey: { workspaceId: legacyWorkspaceId, periodKey } },
        create: { id: randomUUID(), workspaceId: legacyWorkspaceId, periodKey,
          periodPolicyVersion: "shanghai-month.v1" },
        update: {},
      });
      const changed = await tx.$executeRaw`
        UPDATE LLMSpendPeriodCounter
        SET reservedMicros = reservedMicros + ${reserveMicros}, updatedAt = CURRENT_TIMESTAMP(3)
        WHERE workspaceId = ${legacyWorkspaceId} AND periodKey = ${periodKey}
          AND periodPolicyVersion = 'shanghai-month.v1'`;
      if (changed !== 1) throw new Error("synthetic_v1_counter_update_failed");
      return "reserved" as const;
    });

  // Mirrors the base v1 terminal transaction. It lacks observed-actual and
  // invariant-breach fields, so the v2 database shape must reject it for a v2
  // attempt and atomically preserve the counter reservation.
  const legacySettle = (client: PrismaClient, attemptRef: string, settledMicros: bigint) =>
    client.$transaction(async (tx) => {
      const row = await tx.lLMSpendLedgerEntry.findUniqueOrThrow({
        where: { workspaceId_attemptRef: { workspaceId, attemptRef } },
      });
      const changed = await tx.$executeRaw`
        UPDATE LLMSpendPeriodCounter
        SET reservedMicros = reservedMicros - ${row.reservedMicros},
            settledMicros = settledMicros + ${settledMicros}, updatedAt = CURRENT_TIMESTAMP(3)
        WHERE workspaceId = ${workspaceId} AND periodKey = ${row.periodKey}
          AND periodPolicyVersion = ${row.periodPolicyVersion}
          AND reservedMicros >= ${row.reservedMicros}`;
      if (changed !== 1) throw new Error("synthetic_v1_counter_update_failed");
      await tx.lLMSpendLedgerEntry.update({ where: { id: row.id }, data: {
        state: "settled", usageState: "known", settledMicros, settledAt: new Date(),
      } });
      return "settled" as const;
    });

  beforeAll(async () => {
    assertIsolatedTarget(url!);
    await Promise.all([a.$connect(), b.$connect()]);
    const tables = await a.$queryRaw<Array<{ name: string }>>`
      SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN
        ('LLMSpendLedgerEntry','LLMSpendPeriodCounter','LLMSpendPeriodCompatibility')`;
    if (tables.length !== 3) throw new Error("isolated_candidate_tables_required");
    validatedTarget = true;
  });
  afterAll(async () => {
    try {
      if (validatedTarget) {
        await a.lLMSpendLedgerEntry.deleteMany({ where: { workspaceId } });
        await a.lLMSpendPeriodCounter.deleteMany({ where: { workspaceId } });
        await a.lLMSpendPeriodCompatibility.deleteMany({ where: { workspaceId } });
      }
    } finally {
      await Promise.all([a.$disconnect(), b.$disconnect()]);
    }
  });

  it("admits at most the last two of eight distinct concurrent attempts across clients", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, n) =>
      (n % 2 ? storeA : storeB).reserve(record(`distinct-${n}`, BigInt(500), "2026-11"))));
    expect(results.filter((x) => x === "reserved")).toHaveLength(2);
    expect(results.filter((x) => x === "budget_exhausted")).toHaveLength(6);
    expect((await storeA.readTotals({ workspaceId, periodKey: "2026-11" })).reservedMicros).toBe(BigInt(1_000));
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, periodKey: "2026-11" } })).toBe(2);
  });

  it("grants one same-attempt owner and preserves its settlement", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, n) =>
      (n % 2 ? storeA : storeB).reserve(record("same", BigInt(400), "2026-12"))));
    expect(results.filter((x) => x === "reserved")).toHaveLength(1);
    expect(results.filter((x) => x === "duplicate")).toHaveLength(5);
    expect(await settleReservation({ store: storeB, workspaceId, attemptRef: "same",
      usage: { kind: "known", measuredMicros: BigInt(300) } })).toBe("settled");
    expect(await storeA.reserve(record("same", BigInt(400), "2026-12"))).toBe("duplicate");
    expect(await storeA.reserve({ ...record("same", BigInt(400), "2026-12"), model: "different" })).toBe("conflict");
    expect(await storeA.readTotals({ workspaceId, periodKey: "2026-12" })).toMatchObject({
      reservedMicros: BigInt(0), settledMicros: BigInt(300),
    });
  });

  it("refuses a terminal released key even in a later period", async () => {
    expect(await storeA.reserve(record("terminal", BigInt(200), "2027-01"))).toBe("reserved");
    expect(await storeB.release({ workspaceId, attemptRef: "terminal" })).toBe("released");
    expect(await storeA.reserve(record("terminal", BigInt(200), "2027-01"))).toBe("duplicate");
    expect(await storeA.reserve(record("terminal", BigInt(200), "2027-02"))).toBe("conflict");
    expect(await a.lLMSpendPeriodCounter.count({ where: { workspaceId, periodKey: "2027-02" } })).toBe(0);
  });

  it("retains unknown occupancy through recovery and rejects a new call", async () => {
    expect(await storeA.reserve({ ...record("unknown", BigInt(800), "2027-03"), expiresAt: new Date(now.getTime() - 1) })).toBe("reserved");
    const recovered = await recoverExpiredReservations({ store: storeB, now, limit: 100 });
    expect(recovered.converted).toBeGreaterThanOrEqual(1);
    expect(await storeA.reserve(record("after-unknown", BigInt(300), "2027-03"))).toBe("budget_exhausted");
    expect(await storeB.readTotals({ workspaceId, periodKey: "2027-03" })).toMatchObject({
      reservedMicros: BigInt(0), unknownBoundMicros: BigInt(800), unknownCalls: 1,
    });
  });

  it("rolls back inserted attempt on policy conflict, then admits it under the original period policy", async () => {
    expect(await storeA.reserve(record("policy-first", BigInt(100), "2027-04"))).toBe("reserved");
    expect(await storeB.reserve({ ...record("policy-second", BigInt(100), "2027-04"), periodPolicyVersion: "changed" }))
      .toBe("period_policy_conflict");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "policy-second" } })).toBe(0);
    expect(await storeA.reserve(record("policy-second", BigInt(100), "2027-04"))).toBe("reserved");
  });

  it("atomically rejects budget config drift without inserting the second attempt", async () => {
    expect(await storeA.reserve(record("config-first", BigInt(100), "2027-04-config"))).toBe("reserved");
    expect(await storeB.reserve({ ...record("config-second", BigInt(100), "2027-04-config"),
      budgetConfigVersion: 8 })).toBe("budget_config_conflict");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "config-second" } })).toBe(0);
  });

  it("atomically rejects a changed budget limit under the same config version", async () => {
    const periodKey = "2027-04-budget-snapshot";
    expect(await storeA.reserve(record("snapshot-first", BigInt(100), periodKey))).toBe("reserved");
    expect(await storeB.reserve({ ...record("snapshot-second", BigInt(100), periodKey),
      budgetLimitMicros: BigInt(10_000) })).toBe("budget_config_conflict");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "snapshot-second" } })).toBe(0);
  });

  it("treats immutable quote provenance drift as an attempt conflict", async () => {
    expect(await storeA.reserve(record("quote-conflict", BigInt(100), "2027-04-quote"))).toBe("reserved");
    expect(await storeB.reserve({ ...record("quote-conflict", BigInt(100), "2027-04-quote"),
      priceBookVersion: "changed" })).toBe("conflict");
  });

  it("uses byte-exact period and approval snapshot comparisons", async () => {
    const approvalPeriod = "2027-04-byte-approval";
    expect(await storeA.reserve(record("byte-approval-first", BigInt(100), approvalPeriod))).toBe("reserved");
    for (const [suffix, policyApprovalRef] of [
      ["case", "APPROVAL:SYNTHETIC"],
      ["accent", "approval:synthetíc"],
      ["space", "approval:synthetic "],
    ] as const) {
      const attemptRef = `byte-approval-${suffix}`;
      expect(await storeB.reserve({ ...record(attemptRef, BigInt(100), approvalPeriod), policyApprovalRef }))
        .toBe("budget_config_conflict");
      expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef } })).toBe(0);
    }

    const policyPeriod = "2027-04-byte-policy";
    expect(await storeA.reserve({ ...record("byte-policy-first", BigInt(100), policyPeriod),
      periodPolicyVersion: "policy.v1" })).toBe("reserved");
    for (const [suffix, periodPolicyVersion] of [
      ["case", "POLICY.V1"],
      ["accent", "polícy.v1"],
      ["space", "policy.v1 "],
    ] as const) {
      const attemptRef = `byte-policy-${suffix}`;
      expect(await storeB.reserve({ ...record(attemptRef, BigInt(100), policyPeriod), periodPolicyVersion }))
        .toBe("period_policy_conflict");
      expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef } })).toBe(0);
    }
  });

  it("holds one currency per counter, USD unless set, and accepts only the two currency shapes on a ledger row", async () => {
    // A USD admission opens a USD counter.
    expect(await storeA.reserve(record("currency-shape", BigInt(100), "2027-05-currency-shape"))).toBe("reserved");
    const counterKey = { workspaceId_periodKey: { workspaceId, periodKey: "2027-05-currency-shape" } };
    expect(await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: counterKey })).toMatchObject({ budgetCurrency: "USD" });
    for (const currency of ["EUR", "usd", "cny", ""]) {
      await expect(a.lLMSpendPeriodCounter.update({ where: counterKey, data: { budgetCurrency: currency } })).rejects.toThrow();
    }
    const hash = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    // In a USD month: a CNY price without FX is refused by the CHECK; another budget currency is refused first by
    // the currency trigger (a BEFORE trigger runs before the CHECK), and by the CHECK where no counter decides it.
    const where = { workspaceId_attemptRef: { workspaceId, attemptRef: "currency-shape" } };
    await expect(a.lLMSpendLedgerEntry.update({ where, data: { budgetCurrency: "USD", providerCurrency: "CNY" } }))
      .rejects.toThrow("LLMSpendLedgerEntry_v2_shape_check");
    await expect(a.lLMSpendLedgerEntry.update({ where, data: { budgetCurrency: "EUR", providerCurrency: "EUR" } }))
      .rejects.toThrow("llm_spend_ledger_currency_mismatch");
    await expect(a.lLMSpendLedgerEntry.create({ data: { id: randomUUID(),
      ...record("currency-shape-eur", BigInt(1), "2027-05-currency-shape-eur"), state: "reserved", reservedMicros: BigInt(1),
      budgetCurrency: "EUR", providerCurrency: "EUR" } })).rejects.toThrow("LLMSpendLedgerEntry_v2_shape_check");
    // In a CNY month: a CNY budget naming FX or with a USD price is refused by the CHECK, and the CNY price with no
    // FX record is the row the store writes (the old constraint allowed only USD budgets).
    expect(await storeA.reserve({ ...record("currency-shape-cny", BigInt(100), "2027-05-currency-shape-cny"),
      budgetCurrency: "CNY" as never, providerCurrency: "CNY" as const })).toBe("reserved");
    const cnyWhere = { workspaceId_attemptRef: { workspaceId, attemptRef: "currency-shape-cny" } };
    for (const data of [
      { fxSnapshotRef: "fx:synthetic", fxSnapshotHash: hash },
      { providerCurrency: "USD" },
    ]) {
      await expect(a.lLMSpendLedgerEntry.update({ where: cnyWhere, data })).rejects.toThrow("LLMSpendLedgerEntry_v2_shape_check");
    }
    expect(await a.lLMSpendLedgerEntry.findUniqueOrThrow({ where: cnyWhere })).toMatchObject({
      budgetCurrency: "CNY", providerCurrency: "CNY", fxSnapshotRef: null, fxSnapshotHash: null });
  });

  it("keeps a month in the currency it started in: a switch applies from the next month, in both directions", async () => {
    const inCurrency = (attemptRef: string, currency: "USD" | "CNY", periodKey: string, budgetConfigVersion: number) =>
      ({ ...record(attemptRef, BigInt(100), periodKey), budgetCurrency: currency, providerCurrency: currency, budgetConfigVersion });
    for (const [from, to] of [["USD", "CNY"], ["CNY", "USD"]] as const) {
      const month = `2027-06-${from}`, next = `2027-07-${to}`;
      const counter = (periodKey: string) =>
        a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: { workspaceId_periodKey: { workspaceId, periodKey } } });
      expect(await storeA.reserve(inCurrency(`open-${from}`, from, month, 7))).toBe("reserved");
      // The other currency is refused in this month, under the old config version or a new one.
      for (const version of [7, 8]) {
        const attemptRef = `switch-${from}-${version}`;
        expect(await storeB.reserve(inCurrency(attemptRef, to, month, version))).toBe("period_currency_conflict");
        expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef } })).toBe(0);
      }
      expect(await counter(month)).toMatchObject({ budgetCurrency: from, reservedMicros: BigInt(100) });
      // The amount still open in the old currency settles into its own month.
      expect(await storeB.settle({ workspaceId, attemptRef: `open-${from}`, settledMicros: BigInt(60) })).toBe("settled");
      expect(await counter(month)).toMatchObject({ budgetCurrency: from, reservedMicros: BigInt(0), settledMicros: BigInt(60) });
      // The next month opens in the new currency.
      expect(await storeB.reserve(inCurrency(`next-${to}`, to, next, 8))).toBe("reserved");
      expect(await counter(next)).toMatchObject({ budgetCurrency: to, reservedMicros: BigInt(100) });
    }
  });

  it("refuses CNY in a month an older writer opened, and never moves micros between a row and a counter of different currencies", async () => {
    // The base store opens a counter without naming the currency (the column did not exist), so the row is USD. It
    // holds nothing yet: the final reconciliation matches every counter with its ledger rows.
    const month = "2027-08-older-writer";
    await a.$executeRaw`INSERT INTO LLMSpendPeriodCounter (id, workspaceId, periodKey, periodPolicyVersion, contractVersion,
      budgetConfigVersion, budgetMode, budgetLimitMicros, policyApprovalRef, admissionState, updatedAt)
      VALUES (${randomUUID()}, ${workspaceId}, ${month}, 'shanghai-month.v1', 2, 7, 'limited', 1000, 'approval:synthetic',
      'open', CURRENT_TIMESTAMP(3))`;
    const where = { workspaceId_periodKey: { workspaceId, periodKey: month } };
    expect(await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where })).toMatchObject({ budgetCurrency: "USD" });
    const cny = { ...record("older-month-cny", BigInt(100), month), budgetCurrency: "CNY" as never, providerCurrency: "CNY" as const };
    expect(await storeA.reserve(cny)).toBe("period_currency_conflict");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "older-month-cny" } })).toBe(0);
    expect(await storeA.reserve(record("older-month-usd", BigInt(100), month))).toBe("reserved");

    // A CNY v2 row in this USD month is refused by the database, whoever writes it.
    await expect(a.lLMSpendLedgerEntry.create({ data: { id: randomUUID(), ...record("stray-cny", BigInt(100), month),
      state: "reserved", reservedMicros: BigInt(100), budgetCurrency: "CNY", providerCurrency: "CNY" } }))
      .rejects.toThrow("llm_spend_ledger_currency_mismatch");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "stray-cny" } })).toBe(0);

    // A v1 row has no budget currency and was charged in USD: in a CNY month it never moves micros, in either
    // direction, so the store refuses every transition and changes nothing.
    const cnyMonth = "2027-08-older-writer-cny";
    expect(await storeA.reserve({ ...record("cny-month-open", BigInt(100), cnyMonth), budgetCurrency: "CNY" as never,
      providerCurrency: "CNY" as const })).toBe("reserved");
    await a.lLMSpendLedgerEntry.create({ data: { id: randomUUID(), workspaceId, periodKey: cnyMonth,
      periodPolicyVersion: "shanghai-month.v1", attemptRef: "v1-in-cny-month", state: "reserved", reservedMicros: BigInt(50),
      provider: "synthetic-v1", model: "synthetic-v1", expiresAt: new Date(now.getTime() + 60_000) } });
    const cnyWhere = { workspaceId_periodKey: { workspaceId, periodKey: cnyMonth } };
    const before = await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: cnyWhere });
    for (const move of [
      () => storeA.release({ workspaceId, attemptRef: "v1-in-cny-month" }),
      () => storeA.markUnknown({ workspaceId, attemptRef: "v1-in-cny-month" }),
    ]) await expect(move()).rejects.toThrow("spend_counter_currency_conflict");
    expect(await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: cnyWhere })).toEqual(before);
    expect(await a.lLMSpendLedgerEntry.findUniqueOrThrow({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "v1-in-cny-month" } } }))
      .toMatchObject({ state: "reserved" });
    // The synthetic v1 row never reached the counter; remove it so the final reconciliation holds.
    await a.lLMSpendLedgerEntry.delete({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "v1-in-cny-month" } } });
  });

  // The reservation statements of the store before the counter carried a currency, run raw: it neither writes nor
  // compares budgetCurrency. Only the pinned increment differs from the current store.
  const previousStoreReserve = (client: PrismaClient, input: ReturnType<typeof record>,
    afterLedgerInsert?: () => Promise<void>) => client.$transaction(async (tx) => {
    await tx.lLMSpendLedgerEntry.create({ data: { id: randomUUID(), ...input, state: "reserved", reservedMicros: input.maximumChargeMicros } });
    await afterLedgerInsert?.();
    await tx.$executeRaw`INSERT INTO LLMSpendPeriodCompatibility (id, workspaceId, periodKey, state, createdAt, updatedAt)
      VALUES (${randomUUID()}, ${input.workspaceId}, ${input.periodKey}, 'open', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE id = id`;
    await tx.$queryRaw`SELECT state FROM LLMSpendPeriodCompatibility WHERE CAST(workspaceId AS BINARY) = CAST(${input.workspaceId} AS BINARY)
      AND CAST(periodKey AS BINARY) = CAST(${input.periodKey} AS BINARY) FOR UPDATE`;
    await tx.$executeRaw`INSERT INTO LLMSpendPeriodCounter (id, workspaceId, periodKey, periodPolicyVersion, contractVersion,
      budgetConfigVersion, budgetMode, budgetLimitMicros, policyApprovalRef, admissionState, updatedAt)
      VALUES (${randomUUID()}, ${input.workspaceId}, ${input.periodKey}, ${input.periodPolicyVersion}, 2, ${input.budgetConfigVersion},
      ${input.budgetMode}, ${input.budgetLimitMicros}, ${input.policyApprovalRef}, 'open', CURRENT_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE id = id`;
    const changed = await tx.$executeRaw`UPDATE LLMSpendPeriodCounter
      SET reservedMicros = reservedMicros + ${input.maximumChargeMicros}, updatedAt = CURRENT_TIMESTAMP(3)
      WHERE CAST(workspaceId AS BINARY) = CAST(${input.workspaceId} AS BINARY)
        AND CAST(periodKey AS BINARY) = CAST(${input.periodKey} AS BINARY)
        AND contractVersion = 2 AND admissionState = 'open'
        AND CAST(periodPolicyVersion AS BINARY) = CAST(${input.periodPolicyVersion} AS BINARY)
        AND budgetConfigVersion = ${input.budgetConfigVersion}
        AND CAST(budgetMode AS BINARY) = CAST(${input.budgetMode} AS BINARY)
        AND CAST(policyApprovalRef AS BINARY) = CAST(${input.policyApprovalRef} AS BINARY)
        AND ((budgetLimitMicros IS NULL AND ${input.budgetLimitMicros} IS NULL) OR budgetLimitMicros = ${input.budgetLimitMicros})
        AND (budgetMode = 'unlimited' OR CAST(reservedMicros AS DECIMAL(65,0)) + CAST(settledMicros AS DECIMAL(65,0)) +
          CAST(unknownBoundMicros AS DECIMAL(65,0)) + CAST(invariantBreachBoundMicros AS DECIMAL(65,0)) +
          ${input.maximumChargeMicros} <= budgetLimitMicros)`;
    if (changed !== 1) throw new Error("synthetic_previous_store_refused");
    return "reserved" as const;
  });

  it("refuses the previous store's write into a month the current store opened in another currency", async () => {
    // A signed approval names one currency, so a CNY month and a USD writer never share an approval reference.
    const cny = (attemptRef: string, periodKey: string) => ({ ...record(attemptRef, BigInt(100), periodKey),
      budgetCurrency: "CNY" as never, providerCurrency: "CNY" as const, policyApprovalRef: "approval:synthetic-cny" });
    const usd = (attemptRef: string, periodKey: string) => ({ ...record(attemptRef, BigInt(100), periodKey),
      policyApprovalRef: "approval:synthetic-usd" });
    const month = (periodKey: string) => Promise.all([
      a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: { workspaceId_periodKey: { workspaceId, periodKey } } }),
      a.lLMSpendLedgerEntry.findMany({ where: { workspaceId, periodKey } }),
    ]);
    // In a month the current store opened in CNY, the previous statements write nothing.
    expect(await storeA.reserve(cny("mixed-open", "2027-09-mixed"))).toBe("reserved");
    // Its USD ledger row is refused by the database backstop before the pinned update is reached.
    await expect(previousStoreReserve(b, usd("mixed-previous", "2027-09-mixed"))).rejects.toThrow("llm_spend_ledger_currency_mismatch");
    const [counter, rows] = await month("2027-09-mixed");
    expect(counter).toMatchObject({ budgetCurrency: "CNY", reservedMicros: BigInt(100) });
    expect(rows.map((row) => row.budgetCurrency)).toEqual(["CNY"]);
  });

  it("keeps every month in one currency when reservations in both currencies race to open it", async () => {
    const cny = (attemptRef: string, periodKey: string) => ({ ...record(attemptRef, BigInt(100), periodKey),
      budgetCurrency: "CNY" as never, providerCurrency: "CNY" as const, policyApprovalRef: "approval:synthetic-cny" });
    const usd = (attemptRef: string, periodKey: string) => ({ ...record(attemptRef, BigInt(100), periodKey),
      policyApprovalRef: "approval:synthetic-usd" });
    // Whichever opens a fresh month decides its currency; the other writes nothing. Neighbouring months race at the
    // same time, so the counter and ledger indexes are shared between the transactions.
    for (let round = 0; round < 6; round++) {
      const periodKey = `2027-10-race-${round}`;
      const [first, second] = await Promise.all([
        storeA.reserve(cny(`race-cny-${round}`, periodKey)), storeB.reserve(usd(`race-usd-${round}`, periodKey)),
        storeA.reserve(usd(`race-next-${round}`, `2027-10-race-${round}-next`)),
        storeB.reserve(cny(`race-prev-${round}`, `2027-10-race-${round}-prev`))]);
      const raced = await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: { workspaceId_periodKey: { workspaceId, periodKey } } });
      const racedRows = await a.lLMSpendLedgerEntry.findMany({ where: { workspaceId, periodKey } });
      expect(racedRows).toHaveLength(1);
      expect(racedRows[0].budgetCurrency).toBe(raced.budgetCurrency);
      expect(raced.reservedMicros).toBe(BigInt(100));
      expect([first, second]).toEqual(raced.budgetCurrency === "CNY"
        ? ["reserved", "period_currency_conflict"] : ["period_currency_conflict", "reserved"]);
    }
  });

  it("deadlocks, every time, two reservations of one month in the previous store's lock order once the triggers exist", async () => {
    // Why the triggers ship after the code: the previous store writes the ledger row before it locks the counter, and
    // the ledger trigger's read of the counter is a shared lock. Two such reservations of one month each hold it and
    // then wait for the other's to write the counter. Stepped so the cycle forms on every run.
    const periodKey = "2027-11-previous-order";
    expect(await storeA.reserve(record("previous-order-open", BigInt(100), periodKey))).toBe("reserved");
    const gate = () => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { open, opened }; };
    const [firstIn, secondIn, firstGo, secondGo] = [gate(), gate(), gate(), gate()];
    const first = previousStoreReserve(a, record("previous-order-1", BigInt(100), periodKey),
      async () => { firstIn.open(); await firstGo.opened; });
    const second = previousStoreReserve(b, record("previous-order-2", BigInt(100), periodKey),
      async () => { secondIn.open(); await secondGo.opened; });
    const outcomes = Promise.allSettled([first, second]);
    await Promise.all([firstIn.opened, secondIn.opened]);
    firstGo.open();
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i++) {
      const [row] = await a.$queryRaw<Array<{ waits: bigint }>>`SELECT COUNT(*) AS waits FROM performance_schema.data_lock_waits`;
      waiting = Number(row?.waits) > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    secondGo.open();
    const settled = await outcomes;
    const rejected = settled.filter((outcome) => outcome.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/1213|deadlock/iu);
    expect(settled.filter((outcome) => outcome.status === "fulfilled")).toEqual([{ status: "fulfilled", value: "reserved" }]);
    expect((await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: { workspaceId_periodKey: { workspaceId, periodKey } } }))
      .reservedMicros).toBe(BigInt(200));
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, periodKey } })).toBe(2);
  });

  it("rejects NULL in every nullable v2 ledger, CNY FX and breach requirement", async () => {
    const periodKey = "2027-04-null-ledger";
    const attemptRef = "null-ledger";
    expect(await storeA.reserve(record(attemptRef, BigInt(100), periodKey))).toBe("reserved");
    for (const field of [
      "operationRef", "maximumChargeMicros", "budgetCurrency", "providerCurrency",
      "budgetConfigVersion", "budgetMode", "quoteRef", "quoteHash", "priceBookRef",
      "priceBookVersion", "priceBookHash", "policyApprovalRef",
    ] as const) {
      await expect(a.lLMSpendLedgerEntry.update({
        where: { workspaceId_attemptRef: { workspaceId, attemptRef } }, data: { [field]: null },
      })).rejects.toThrow();
    }

    const cny = { ...record("null-cny", BigInt(100), "2027-04-null-cny"),
      providerCurrency: "CNY" as const, fxSnapshotRef: "fx:synthetic",
      fxSnapshotHash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" };
    expect(await storeA.reserve(cny)).toBe("reserved");
    for (const field of ["fxSnapshotRef", "fxSnapshotHash"] as const) {
      await expect(a.lLMSpendLedgerEntry.update({
        where: { workspaceId_attemptRef: { workspaceId, attemptRef: "null-cny" } },
        data: { [field]: null },
      })).rejects.toThrow();
    }
    // A USD budget with a CNY price and the FX record locked at issuance settles in USD.
    expect(await storeA.settle({ workspaceId, attemptRef: "null-cny", settledMicros: BigInt(90) })).toBe("settled");

    // A CNY budget prices in CNY with no FX record. The database refuses a CNY budget that names an FX record
    // or a price in another currency, and any currency outside USD and CNY.
    expect(await storeA.reserve({ ...record("cny-budget", BigInt(100), "2027-05-cny-budget"),
      budgetCurrency: "CNY" as never, providerCurrency: "CNY" as const })).toBe("reserved");
    expect(await storeA.settle({ workspaceId, attemptRef: "cny-budget", settledMicros: BigInt(60) })).toBe("settled");
    for (const [attempt, shape] of [
      ["cny-budget-fx", { budgetCurrency: "CNY", providerCurrency: "CNY", fxSnapshotRef: "fx:synthetic",
        fxSnapshotHash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" }],
      ["cny-budget-usd-price", { budgetCurrency: "CNY", providerCurrency: "USD" }],
      ["usd-budget-cny-price-no-fx", { budgetCurrency: "USD", providerCurrency: "CNY" }],
      ["eur-budget", { budgetCurrency: "EUR", providerCurrency: "EUR" }],
    ] as const) {
      await expect(storeA.reserve({ ...record(attempt, BigInt(100), `2027-05-${attempt}`), ...shape } as never))
        .rejects.toThrow();
      expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: attempt } })).toBe(0);
    }

    expect(await storeA.reserve(record("null-breach", BigInt(100), "2027-04-null-breach"))).toBe("reserved");
    expect(await storeA.settle({ workspaceId, attemptRef: "null-breach", settledMicros: BigInt(101) }))
      .toBe("invariant_breach");
    for (const field of ["usageState", "observedActualMicros", "invariantBreachReason", "settledAt"] as const) {
      await expect(a.lLMSpendLedgerEntry.update({
        where: { workspaceId_attemptRef: { workspaceId, attemptRef: "null-breach" } },
        data: { [field]: null },
      })).rejects.toThrow();
    }

    expect(await storeA.reserve(record("null-settled", BigInt(100), "2027-04-null-settled"))).toBe("reserved");
    expect(await storeA.settle({ workspaceId, attemptRef: "null-settled", settledMicros: BigInt(80) }))
      .toBe("settled");
    for (const field of ["usageState", "settledMicros", "observedActualMicros", "settledAt"] as const) {
      await expect(a.lLMSpendLedgerEntry.update({
        where: { workspaceId_attemptRef: { workspaceId, attemptRef: "null-settled" } },
        data: { [field]: null },
      })).rejects.toThrow();
    }

    expect(await storeA.reserve(record("null-released", BigInt(1), "2027-04-null-released"))).toBe("reserved");
    expect(await storeA.release({ workspaceId, attemptRef: "null-released" })).toBe("released");
    await expect(a.lLMSpendLedgerEntry.update({
      where: { workspaceId_attemptRef: { workspaceId, attemptRef: "null-released" } },
      data: { usageState: null },
    })).rejects.toThrow();

    expect(await storeA.reserve(record("null-unknown", BigInt(1), "2027-04-null-unknown"))).toBe("reserved");
    expect(await storeA.markUnknown({ workspaceId, attemptRef: "null-unknown" })).toBe("unknown");
    await expect(a.lLMSpendLedgerEntry.update({
      where: { workspaceId_attemptRef: { workspaceId, attemptRef: "null-unknown" } },
      data: { usageState: null },
    })).rejects.toThrow();
  });

  it("rejects NULL in every nullable v2 counter policy requirement", async () => {
    const periodKey = "2027-04-null-counter";
    expect(await storeA.reserve(record("null-counter", BigInt(100), periodKey))).toBe("reserved");
    for (const field of ["budgetConfigVersion", "budgetMode", "budgetLimitMicros", "policyApprovalRef"] as const) {
      await expect(a.lLMSpendPeriodCounter.update({
        where: { workspaceId_periodKey: { workspaceId, periodKey } }, data: { [field]: null },
      })).rejects.toThrow();
    }
  });

  it("rejects non-canonical v2 enum and SHA values under a case-insensitive database default", async () => {
    const acceptedLedger: string[] = [];
    const ledgerCases: Array<[string, Record<string, string>]> = [
      ["budgetCurrency", { budgetCurrency: "usd" }],
      ["providerCurrency", { providerCurrency: "usd" }],
      ["budgetMode", { budgetMode: "LIMITED" }],
      ["provenanceState", { provenanceState: "COMPLETE" }],
      ["state", { state: "RESERVED" }],
      ["quoteHash", { quoteHash: "sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
      ["quotePrefix", { quoteHash: "SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
      ["priceBookHash", { priceBookHash: "sha256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" }],
    ];
    for (const [index, [name, data]] of ledgerCases.entries()) {
      const attemptRef = `canonical-ledger-${name}`;
      expect(await storeA.reserve(record(attemptRef, BigInt(1), `2027-04-cl-${index}`)))
        .toBe("reserved");
      try {
        await a.lLMSpendLedgerEntry.update({
          where: { workspaceId_attemptRef: { workspaceId, attemptRef } }, data,
        });
        acceptedLedger.push(name);
      } catch { /* rejection is the required database behavior */ }
    }
    expect(acceptedLedger).toEqual([]);

    const acceptedCounter: string[] = [];
    for (const [index, [name, data]] of ([
      ["budgetMode", { budgetMode: "LIMITED" }],
      ["admissionState", { admissionState: "OPEN" }],
    ] as const).entries()) {
      const periodKey = `2027-04-cc-${index}`;
      expect(await storeA.reserve(record(`canonical-counter-${name}`, BigInt(1), periodKey))).toBe("reserved");
      try {
        await a.lLMSpendPeriodCounter.update({
          where: { workspaceId_periodKey: { workspaceId, periodKey } }, data,
        });
        acceptedCounter.push(name);
      } catch { /* rejection is the required database behavior */ }
    }
    expect(acceptedCounter).toEqual([]);

    const compatibilityPeriod = "2027-04-canonical-compatibility";
    expect(await storeA.reserve(record("canonical-compatibility", BigInt(1), compatibilityPeriod)))
      .toBe("reserved");
    await expect(a.lLMSpendPeriodCompatibility.update({
      where: { workspaceId_periodKey: { workspaceId, periodKey: compatibilityPeriod } },
      data: { state: "OPEN" },
    })).rejects.toThrow();
  });

  it("quarantines a real v1-shaped write into an existing v2 period and keeps terminal transitions", async () => {
    const periodKey = "2027-04-v1-mixed";
    expect(await storeA.reserve(record("mixed-v2-first", BigInt(100), periodKey))).toBe("reserved");
    expect(await legacyReserve(b, "mixed-v1", periodKey)).toBe("reserved");
    expect(await storeA.reserve(record("mixed-v2-after", BigInt(100), periodKey)))
      .toBe("legacy_period_requires_reconciliation");
    expect(await storeA.settle({ workspaceId, attemptRef: "mixed-v2-first", settledMicros: BigInt(80) }))
      .toBe("settled");
    expect(await storeB.release({ workspaceId, attemptRef: "mixed-v1" })).toBe("released");
    expect(await storeA.readTotals({ workspaceId, periodKey })).toMatchObject({
      admissionState: "legacy_unknown", reservedMicros: BigInt(0), settledMicros: BigInt(80),
    });
  });

  it("ends concurrent v1/v2 writers in a quarantined period", async () => {
    const periodKey = "2027-04-v1-race";
    const outcomes = await Promise.allSettled([
      legacyReserve(a, "race-v1", periodKey),
      storeB.reserve(record("race-v2", BigInt(100), periodKey)),
    ]);
    expect(outcomes.some((row) => row.status === "fulfilled")).toBe(true);
    expect(await storeA.reserve(record("race-v2-after", BigInt(100), periodKey)))
      .toBe("legacy_period_requires_reconciliation");
    expect(await storeA.readTotals({ workspaceId, periodKey })).toMatchObject({
      admissionState: "legacy_unknown",
    });
  });

  it("quarantines a zero-bound legacy write without relying on a counter delta", async () => {
    const periodKey = "2027-04-v1-zero";
    expect(await storeA.reserve(record("zero-v2-first", BigInt(100), periodKey))).toBe("reserved");
    expect(await legacyReserve(b, "zero-v1", periodKey, BigInt(0))).toBe("reserved");
    expect(await storeA.reserve(record("zero-v2-after", BigInt(100), periodKey)))
      .toBe("legacy_period_requires_reconciliation");
    expect(await storeB.release({ workspaceId, attemptRef: "zero-v1" })).toBe("released");
    expect(await storeA.readTotals({ workspaceId, periodKey })).toMatchObject({
      admissionState: "legacy_unknown", reservedMicros: BigInt(100),
    });
  });

  it("maps legacy case and accent aliases onto the existing database period fence", async () => {
    for (const [suffix, legacyWorkspaceId, currentPeriodKey, legacyPeriodKey] of [
      ["period-case", workspaceId, "2027-04-alias", "2027-04-ALIAS"],
      ["period-accent", workspaceId, "2027-04-cafe", "2027-04-café"],
      ["workspace-case", workspaceId.toLowerCase(), "2027-04-wa", "2027-04-wa"],
    ] as const) {
      const currentWorkspaceId = suffix === "workspace-case" ? workspaceId.toUpperCase() : workspaceId;
      const first = { ...record(`alias-v2-first-${suffix}`, BigInt(1), currentPeriodKey),
        workspaceId: currentWorkspaceId };
      expect(await storeA.reserve(first)).toBe("reserved");
      expect(await legacyReserve(b, `alias-v1-${suffix}`, legacyPeriodKey, BigInt(1), legacyWorkspaceId))
        .toBe("reserved");
      expect(await storeA.reserve({ ...record(`alias-v2-after-${suffix}`, BigInt(1), currentPeriodKey),
        workspaceId: currentWorkspaceId })).toBe("legacy_period_requires_reconciliation");
      expect(await storeA.release({ workspaceId: currentWorkspaceId,
        attemptRef: `alias-v2-first-${suffix}` })).toBe("released");
      expect(await storeB.release({ workspaceId: legacyWorkspaceId,
        attemptRef: `alias-v1-${suffix}` })).toBe("released");
      expect(await storeA.readTotals({ workspaceId: currentWorkspaceId, periodKey: currentPeriodKey }))
        .toMatchObject({ admissionState: "legacy_unknown", reservedMicros: BigInt(0) });
    }
  });

  it("distinguishes an aliased existing period from a genuinely absent period", async () => {
    const periodKey = "2027-04-read-alias";
    expect(await storeA.reserve(record("read-alias", BigInt(25), periodKey))).toBe("reserved");
    expect(await storeA.readTotals({ workspaceId, periodKey: periodKey.toUpperCase() })).toMatchObject({
      reservedMicros: BigInt(0), admissionState: "legacy_unknown",
    });
    expect(await storeA.readTotals({ workspaceId: workspaceId.toUpperCase(), periodKey })).toMatchObject({
      reservedMicros: BigInt(0), admissionState: "legacy_unknown",
    });
    expect(await storeA.readTotals({ workspaceId, periodKey: "2099-01-absent" })).toMatchObject({
      reservedMicros: BigInt(0), admissionState: "open",
    });
  });

  it("rejects a real v1-shaped settlement of a v2 attempt and preserves occupation", async () => {
    const periodKey = "2027-04-v1-settle-v2";
    const attemptRef = "v1-settle-v2";
    expect(await storeA.reserve(record(attemptRef, BigInt(100), periodKey))).toBe("reserved");
    await expect(legacySettle(b, attemptRef, BigInt(101))).rejects.toThrow();
    expect(await storeA.readTotals({ workspaceId, periodKey })).toMatchObject({
      reservedMicros: BigInt(100), settledMicros: BigInt(0), admissionState: "open",
    });
    expect((await a.lLMSpendLedgerEntry.findUniqueOrThrow({
      where: { workspaceId_attemptRef: { workspaceId, attemptRef } },
    })).state).toBe("reserved");
    expect(await storeA.settle({ workspaceId, attemptRef, settledMicros: BigInt(101) }))
      .toBe("invariant_breach");
  });

  it("quarantines a legacy period counter from v2 admission", async () => {
    const periodKey = "2027-04-legacy";
    await a.lLMSpendPeriodCounter.create({ data: { id: randomUUID(), workspaceId, periodKey,
      periodPolicyVersion: "shanghai-month.v1", contractVersion: 1, budgetConfigVersion: null,
      admissionState: "legacy_unknown" } });
    expect(await storeB.reserve(record("after-legacy", BigInt(100), periodKey)))
      .toBe("legacy_period_requires_reconciliation");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "after-legacy" } })).toBe(0);
  });

  it("rolls back the attempt if the counter write throws after attempt insert", async () => {
    mysqlDdl("DROP TRIGGER IF EXISTS synthetic_spend_counter_reject");
    mysqlDdl(`CREATE TRIGGER synthetic_spend_counter_reject BEFORE UPDATE ON LLMSpendPeriodCounter
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic_counter_fault'`);
    try {
      await expect(storeA.reserve(record("fault", BigInt(100), "2027-05"))).rejects.toThrow();
      expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "fault" } })).toBe(0);
      expect(await a.lLMSpendPeriodCounter.count({ where: { workspaceId, periodKey: "2027-05" } })).toBe(0);
    } finally {
      mysqlDdl("DROP TRIGGER synthetic_spend_counter_reject");
    }
  });

  it("rolls back counter settlement if the ledger transition throws", async () => {
    expect(await storeA.reserve(record("settle-fault", BigInt(200), "2027-06"))).toBe("reserved");
    mysqlDdl("DROP TRIGGER IF EXISTS synthetic_spend_ledger_reject");
    mysqlDdl(`CREATE TRIGGER synthetic_spend_ledger_reject BEFORE UPDATE ON LLMSpendLedgerEntry
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic_ledger_fault'`);
    try {
      await expect(storeB.settle({ workspaceId, attemptRef: "settle-fault", settledMicros: BigInt(150) })).rejects.toThrow();
      expect((await storeA.readTotals({ workspaceId, periodKey: "2027-06" })).reservedMicros).toBe(BigInt(200));
      expect((await a.lLMSpendLedgerEntry.findUniqueOrThrow({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "settle-fault" } } })).state).toBe("reserved");
    } finally {
      mysqlDdl("DROP TRIGGER synthetic_spend_ledger_reject");
    }
  });

  it("settle and unknown race to one terminal state, with a consistent counter", async () => {
    expect(await storeA.reserve(record("transition-race", BigInt(300), "2027-07"))).toBe("reserved");
    const results = await Promise.all([
      storeA.settle({ workspaceId, attemptRef: "transition-race", settledMicros: BigInt(250) }),
      storeB.markUnknown({ workspaceId, attemptRef: "transition-race" }),
    ]);
    expect(results.filter((r) => r !== "not_reserved")).toHaveLength(1);
    const totals = await storeA.readTotals({ workspaceId, periodKey: "2027-07" });
    expect(totals.reservedMicros).toBe(BigInt(0));
    expect([BigInt(250), BigInt(300)]).toContain(totals.settledMicros + totals.unknownBoundMicros);
  });

  it("preserves the maximum bound and blocks the period when actual exceeds it", async () => {
    const periodKey = "2027-07-breach";
    expect(await storeA.reserve(record("breach", BigInt(300), periodKey))).toBe("reserved");
    expect(await storeB.settle({ workspaceId, attemptRef: "breach", settledMicros: BigInt(301) }))
      .toBe("invariant_breach");
    expect(await storeA.readTotals({ workspaceId, periodKey })).toMatchObject({
      reservedMicros: BigInt(0), settledMicros: BigInt(0),
      invariantBreachBoundMicros: BigInt(300), invariantBreachCalls: 1,
      admissionState: "invariant_breach",
    });
    expect(await storeA.reserve(record("after-breach", BigInt(1), periodKey))).toBe("spend_invariant_breach");
    const row = await a.lLMSpendLedgerEntry.findUniqueOrThrow({
      where: { workspaceId_attemptRef: { workspaceId, attemptRef: "breach" } },
    });
    expect(row).toMatchObject({ state: "invariant_breach", observedActualMicros: BigInt(301),
      maximumChargeMicros: BigInt(300), invariantBreachReason: "actual_exceeds_maximum" });
  });

  it("uses period keys independently across months", async () => {
    expect(await storeA.reserve(record("month-a", BigInt(1_000), "2027-08"))).toBe("reserved");
    expect(await storeB.reserve(record("month-b", BigInt(1_000), "2027-09"))).toBe("reserved");
    expect(await storeB.reserve(record("month-a", BigInt(1_000), "2027-09"))).toBe("conflict");
    expect((await storeA.readTotals({ workspaceId, periodKey: "2027-08" })).reservedMicros).toBe(BigInt(1_000));
    expect((await storeA.readTotals({ workspaceId, periodKey: "2027-09" })).reservedMicros).toBe(BigInt(1_000));
  });

  it("refuses at the database any write that would put two currencies in one month", async () => {
    const usdMonth = "2027-12-backstop-usd", cnyMonth = "2027-12-backstop-cny";
    const counterOf = (periodKey: string) => ({ workspaceId_periodKey: { workspaceId, periodKey } });
    expect(await storeA.reserve(record("backstop-usd", BigInt(300), usdMonth))).toBe("reserved");
    expect(await storeA.reserve({ ...record("backstop-cny", BigInt(300), cnyMonth), budgetCurrency: "CNY" as never,
      providerCurrency: "CNY" as const })).toBe("reserved");
    // A counter keeps its currency.
    await expect(a.lLMSpendPeriodCounter.update({ where: counterOf(usdMonth), data: { budgetCurrency: "CNY" } }))
      .rejects.toThrow("llm_spend_counter_currency_immutable");
    await expect(a.$executeRaw`UPDATE LLMSpendPeriodCounter SET budgetCurrency = 'USD'
      WHERE workspaceId = ${workspaceId} AND periodKey = ${cnyMonth}`).rejects.toThrow("llm_spend_counter_currency_immutable");
    // A v2 ledger row takes the currency of its month's counter, on insert and on update.
    await expect(a.lLMSpendLedgerEntry.create({ data: { id: randomUUID(), ...record("backstop-cny-in-usd", BigInt(10), usdMonth),
      state: "reserved", reservedMicros: BigInt(10), budgetCurrency: "CNY", providerCurrency: "CNY" } }))
      .rejects.toThrow("llm_spend_ledger_currency_mismatch");
    await expect(a.lLMSpendLedgerEntry.update({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "backstop-cny" } },
      data: { budgetCurrency: "USD", providerCurrency: "USD" } })).rejects.toThrow("llm_spend_ledger_currency_mismatch");
    // A v2 ledger row stays v2: as a v1 row it would escape both the check above and the v2 shape CHECK.
    await expect(a.lLMSpendLedgerEntry.update({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "backstop-cny" } },
      data: { contractVersion: 1 } })).rejects.toThrow("llm_spend_ledger_contract_version_immutable");
    // Known limit: a ledger row written before its month has a counter is not checked, so a direct writer of both
    // tables can still pair a CNY row with a USD counter. The store never writes in that order (it locks the counter
    // first); a counter-insert trigger reading the ledger would close this but deadlocks neighbouring months.
    const orphanMonth = "2027-12-backstop-orphan";
    await a.lLMSpendLedgerEntry.create({ data: { id: randomUUID(), ...record("backstop-orphan", BigInt(10), orphanMonth),
      state: "reserved", reservedMicros: BigInt(10), budgetCurrency: "CNY", providerCurrency: "CNY" } });
    await a.$executeRaw`INSERT INTO LLMSpendPeriodCounter (id, workspaceId, periodKey, periodPolicyVersion, contractVersion,
      budgetConfigVersion, budgetMode, budgetLimitMicros, policyApprovalRef, admissionState, updatedAt)
      VALUES (${randomUUID()}, ${workspaceId}, ${orphanMonth}, 'shanghai-month.v1', 2, 7, 'limited', 1000, 'approval:synthetic',
      'open', CURRENT_TIMESTAMP(3))`;
    expect(await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: counterOf(orphanMonth) }))
      .toMatchObject({ budgetCurrency: "USD" });
    // Synthetic rows outside the store; remove them so the final reconciliation holds.
    await a.lLMSpendLedgerEntry.delete({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "backstop-orphan" } } });
    await a.lLMSpendPeriodCounter.delete({ where: counterOf(orphanMonth) });
    // Nothing moved, and same-currency writes still go through.
    expect(await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: counterOf(usdMonth) }))
      .toMatchObject({ budgetCurrency: "USD", reservedMicros: BigInt(300) });
    expect(await a.lLMSpendPeriodCounter.findUniqueOrThrow({ where: counterOf(cnyMonth) }))
      .toMatchObject({ budgetCurrency: "CNY", reservedMicros: BigInt(300) });
    expect(await storeB.settle({ workspaceId, attemptRef: "backstop-cny", settledMicros: BigInt(120) })).toBe("settled");
    expect(await storeB.release({ workspaceId, attemptRef: "backstop-usd" })).toBe("released");
  });

  it("reaches every locked row through its unique key, never by scanning an index", async () => {
    // Capture the statements the store actually sends, then EXPLAIN each locking one with its own parameters.
    const traced = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: "event", level: "query" }] });
    const sent: Array<{ query: string; params: unknown[] }> = [];
    traced.$on("query", (event: Prisma.QueryEvent) => {
      if (/FOR UPDATE|^\s*UPDATE LLMSpendPeriodCounter/u.test(event.query)) {
        sent.push({ query: event.query, params: JSON.parse(event.params) as unknown[] });
      }
    });
    const store = createPrismaSpendReservationStore(traced);
    try {
      // Enough other periods that a scan of any of the three indexes reads more than one row.
      for (let month = 0; month < 12; month++) {
        expect(await storeA.reserve(record(`explain-fill-${month}`, BigInt(1), `2028-explain-${month}`))).toBe("reserved");
      }
      const periodKey = "2028-explain";
      for (const attemptRef of ["explain-settle", "explain-unknown", "explain-release", "explain-breach"]) {
        expect(await store.reserve(record(attemptRef, BigInt(100), periodKey))).toBe("reserved");
      }
      expect(await store.settle({ workspaceId, attemptRef: "explain-settle", settledMicros: BigInt(50) })).toBe("settled");
      expect(await store.markUnknown({ workspaceId, attemptRef: "explain-unknown" })).toBe("unknown");
      expect(await store.release({ workspaceId, attemptRef: "explain-release" })).toBe("released");
      expect(await store.settle({ workspaceId, attemptRef: "explain-breach", settledMicros: BigInt(101) })).toBe("invariant_breach");
    } finally {
      await traced.$disconnect();
    }
    const keyOf: Record<string, string> = {
      LLMSpendLedgerEntry: "LLMSpendLedgerEntry_workspaceId_attemptRef_key",
      LLMSpendPeriodCompatibility: "LLMSpendPeriodCompatibility_workspaceId_periodKey_key",
      LLMSpendPeriodCounter: "LLMSpendPeriodCounter_workspaceId_periodKey_key",
    };
    const distinct = [...new Map(sent.map((statement) => [statement.query, statement])).values()];
    const plans = await Promise.all(distinct.map(async ({ query, params }) => {
      // A raw EXPLAIN comes back with positional column names (f0, f1, …), so read the columns by position:
      // id, select_type, table, partitions, type, possible_keys, key, key_len, ref, rows, filtered, Extra.
      const [plan] = await a.$queryRawUnsafe<Array<Record<string, unknown>>>(`EXPLAIN ${query}`, ...params);
      const column = plan === undefined ? [] : Object.values(plan);
      return { table: column[2] as string | undefined, type: column[4], key: column[6], rows: Number(column[9]) };
    }));
    // One ledger lock (transitions), one fence lock (reservation), the counter lock of reservation and of
    // transitions, and the counter update of reservation, settle, unknown, release and breach.
    expect(plans.map((plan) => plan.table).sort()).toEqual([
      "LLMSpendLedgerEntry", "LLMSpendPeriodCompatibility", ...Array<string>(7).fill("LLMSpendPeriodCounter")]);
    for (const plan of plans) {
      expect(plan).toEqual({ table: plan.table, type: expect.stringMatching(/^(const|range)$/u), key: keyOf[plan.table!], rows: 1 });
    }
  });

  it("lets two workspaces reserve at the same time without either waiting for the other's locks", async () => {
    // A lock wait of more than a second fails the second reservation (1205), so any lock the first transaction
    // still holds on a row or gap of the second workspace shows up as a failure, not as a delay.
    const other = `synthetic-${randomUUID()}`;
    const waiting = new PrismaClient({ datasources: { db: { url } } });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    let reserved!: () => void;
    const firstReserved = new Promise<void>((resolve) => { reserved = resolve; });
    try {
      for (let month = 0; month < 4; month++) {
        expect(await storeA.reserve({ ...record(`neighbour-${month}`, BigInt(1), `2028-neighbour-${month}`), workspaceId: other }))
          .toBe("reserved");
      }
      const first = a.$transaction(async (tx) => {
        expect(await reserveSpendInTransaction(tx, record("neighbour-first", BigInt(100), "2028-neighbour"))).toBe("reserved");
        reserved();
        await held;
      }, { timeout: 30_000 });
      await firstReserved;
      const second = await waiting.$transaction(async (tx) => {
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 1`;
        const admission = await reserveSpendInTransaction(tx,
          { ...record("neighbour-second", BigInt(100), "2028-neighbour"), workspaceId: other });
        // A transition of the second workspace locks its ledger row and updates its counter beside the first's.
        const released = await transitionSpendInTransaction(tx, other, "neighbour-0", "released");
        return { admission, released };
      }).finally(() => finish());
      await first;
      expect(second).toEqual({ admission: "reserved", released: "released" });
      expect(await waiting.lLMSpendPeriodCounter.findUniqueOrThrow({
        where: { workspaceId_periodKey: { workspaceId: other, periodKey: "2028-neighbour" } } })).toMatchObject({ reservedMicros: BigInt(100) });
    } finally {
      finish();
      await a.lLMSpendLedgerEntry.deleteMany({ where: { workspaceId: other } });
      await a.lLMSpendPeriodCounter.deleteMany({ where: { workspaceId: other } });
      await a.lLMSpendPeriodCompatibility.deleteMany({ where: { workspaceId: other } });
      await waiting.$disconnect();
    }
  });

  it("rejects out-of-range amounts without writing", async () => {
    await expect(storeA.reserve(record("too-big", BigInt("9223372036854775808"), "2027-10")))
      .rejects.toThrow("maximum_charge_micros_out_of_range");
    expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "too-big" } })).toBe(0);
  });

  it("propagates an unknown transaction outcome without retrying or reporting free", async () => {
    const transaction = vi.spyOn(a, "$transaction").mockRejectedValueOnce(new Error("commit_outcome_unknown"));
    try {
      await expect(storeA.reserve(record("unknown-commit", BigInt(1), "2027-10")))
        .rejects.toThrow("commit_outcome_unknown");
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId, attemptRef: "unknown-commit" } })).toBe(0);
    } finally {
      transaction.mockRestore();
    }
  });

  it("records and settles zero without mistaking an unchanged counter for a conflict", async () => {
    expect(await storeA.reserve(record("zero", BigInt(0), "2027-10"))).toBe("reserved");
    expect(await storeB.settle({ workspaceId, attemptRef: "zero", settledMicros: BigInt(0) })).toBe("settled");
    expect((await a.lLMSpendLedgerEntry.findUniqueOrThrow({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "zero" } } })).state)
      .toBe("settled");
  });

  it("rolls back a transition when its counter is missing or insufficient", async () => {
    expect(await storeA.reserve(record("missing-counter", BigInt(200), "2027-11"))).toBe("reserved");
    await a.lLMSpendPeriodCounter.delete({ where: { workspaceId_periodKey: { workspaceId, periodKey: "2027-11" } } });
    await expect(storeB.release({ workspaceId, attemptRef: "missing-counter" })).rejects.toThrow("spend_counter_transition_conflict");
    expect((await a.lLMSpendLedgerEntry.findUniqueOrThrow({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "missing-counter" } } })).state)
      .toBe("reserved");
    await a.lLMSpendPeriodCounter.create({ data: { id: randomUUID(), workspaceId, periodKey: "2027-11",
      periodPolicyVersion: "shanghai-month.v1", contractVersion: 2, budgetConfigVersion: 7,
      budgetMode: "limited", budgetLimitMicros: BigInt(1_000), policyApprovalRef: "approval:synthetic",
      admissionState: "open", reservedMicros: BigInt(100) } });
    await expect(storeA.markUnknown({ workspaceId, attemptRef: "missing-counter" })).rejects.toThrow("spend_counter_transition_conflict");
    expect((await a.lLMSpendLedgerEntry.findUniqueOrThrow({ where: { workspaceId_attemptRef: { workspaceId, attemptRef: "missing-counter" } } })).state)
      .toBe("reserved");
    await a.lLMSpendPeriodCounter.update({ where: { workspaceId_periodKey: { workspaceId, periodKey: "2027-11" } },
      data: { reservedMicros: BigInt(200) } });
    expect(await storeB.release({ workspaceId, attemptRef: "missing-counter" })).toBe("released");
  });

  it("refuses signed BIGINT overflow and leaves the attempt uninserted", async () => {
    const other = `${workspaceId}-overflow`;
    await a.lLMSpendPeriodCounter.create({ data: { id: randomUUID(), workspaceId: other, periodKey: "2027-12",
      periodPolicyVersion: "shanghai-month.v1", contractVersion: 2, budgetConfigVersion: 7,
      budgetMode: "unlimited", budgetLimitMicros: null, policyApprovalRef: "approval:synthetic",
      admissionState: "open", reservedMicros: BigInt("9223372036854775807") } });
    try {
      expect(await storeB.reserve({ ...record("overflow", BigInt(1), "2027-12"), workspaceId: other,
        budgetMode: "unlimited", budgetLimitMicros: null }))
        .toBe("budget_exhausted");
      expect(await a.lLMSpendLedgerEntry.count({ where: { workspaceId: other } })).toBe(0);
    } finally {
      await a.lLMSpendPeriodCounter.deleteMany({ where: { workspaceId: other } });
    }
  });

  it("uses separate database sessions and reconciles every persisted period", async () => {
    const [sessionA] = await a.$queryRaw<Array<{ id: bigint }>>`SELECT CONNECTION_ID() AS id`;
    const [sessionB] = await b.$queryRaw<Array<{ id: bigint }>>`SELECT CONNECTION_ID() AS id`;
    expect(sessionA?.id).toBeDefined();
    expect(sessionB?.id).toBeDefined();
    expect(sessionA?.id).not.toBe(sessionB?.id);

    const ledger = await a.lLMSpendLedgerEntry.findMany({ where: { workspaceId } });
    const counters = await a.lLMSpendPeriodCounter.findMany({ where: { workspaceId } });
    for (const counter of counters) {
      const period = ledger.filter((entry) => entry.periodKey === counter.periodKey);
      const sum = (values: bigint[]) => values.reduce((total, value) => total + value, BigInt(0));
      expect(counter.reservedMicros).toBe(sum(period.filter((entry) => entry.state === "reserved").map((entry) => entry.reservedMicros)));
      expect(counter.settledMicros).toBe(sum(period.filter((entry) => entry.state === "settled").map((entry) => entry.settledMicros!)));
      expect(counter.unknownBoundMicros).toBe(sum(period.filter((entry) => entry.state === "unknown").map((entry) => entry.reservedMicros)));
      expect(counter.unknownCalls).toBe(period.filter((entry) => entry.state === "unknown").length);
      expect(counter.invariantBreachBoundMicros)
        .toBe(sum(period.filter((entry) => entry.state === "invariant_breach").map((entry) => entry.reservedMicros)));
      expect(counter.invariantBreachCalls).toBe(period.filter((entry) => entry.state === "invariant_breach").length);
    }
    const mappedCounters = await Promise.all(ledger.map(async (entry) => {
      const [result] = await a.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*) AS count FROM LLMSpendPeriodCounter
        WHERE workspaceId = ${entry.workspaceId} AND periodKey = ${entry.periodKey}`;
      return result?.count ?? BigInt(0);
    }));
    expect(ledger.filter((_, index) => mappedCounters[index] !== BigInt(1))
      .map((entry) => `${entry.workspaceId}/${entry.periodKey}/${entry.attemptRef}`)).toEqual([]);
  });
});
