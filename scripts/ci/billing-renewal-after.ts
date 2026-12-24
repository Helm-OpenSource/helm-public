import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { checkTarget } from "./billing-renewal-target.mjs";
import { changeSpendGrant } from "../../lib/billing/grants/price-grants";
import { quote, release, reserve, resolveUnknown, settle } from "../../lib/billing/reservations/reservations";

function cli(script: string, args: string[], status = 0) {
  const env = { ...process.env };
  if (script === "billing:renewal-readers") env.BILLING_RENEWAL_ROLLOUT_DATABASE_URL = env.DATABASE_URL;
  const child = spawnSync("npm", ["run", "--silent", script, "--", ...args], { encoding: "utf8", env });
  assert.equal(child.status, status, child.stdout + child.stderr);
  return JSON.parse(child.stdout);
}

async function after(db: PrismaClient) {
  const file = process.argv[2];
  const { maker, checker, owner, service, subjectScope, held, unknown, previousPrice, paidId, request } =
    JSON.parse(readFileSync(file, "utf8"));
  const { previousGrantId, payerAccountId, workspaceId, billingEventRef, meterUnit, priceVersionId } = request;
  const evidenceRef = "synthetic:renewal";
  const list = file + ".list";
  writeFileSync(list, JSON.stringify({ entries: [request], evidenceRef }));
  const draft = ["--command=renewal-draft", "--actor-user-id=" + maker, "--list-file=" + list];
  const review = ["--command=renewal-review", "--actor-user-id=" + checker, "--list-file=" + list,
    "--decision=approve", "--review-evidence-ref=review:synthetic"];
  const platform = (args: string[], expected = 0) => cli("billing:platform-ops", args, expected);
  const apply = (args: string[]) => {
    const plan = platform(args);
    return platform([...args, "--apply", "--plan-sha=" + plan.planSha, "--list-sha=" + plan.listSha]).results[0];
  };
  const rollout = (...args: string[]) => cli("billing:renewal-readers", args);
  const blocked = () => assert.equal(platform(review, 1).plan[0].code, "renewal_readers_not_ready");
  const operation = apply(draft);
  assert.equal(operation.state, "drafted");
  blocked();
  const readers = ["quote/api", "reserve/api", "reserve/worker", "balance/web", "platform/operator"];
  const inventoryFile = file + ".readers";
  writeFileSync(inventoryFile, JSON.stringify(readers));
  const { generation } = rollout("begin", inventoryFile);
  for (const reader of readers.slice(0, -1)) assert.equal(rollout("confirm", generation, reader).ready, false);
  blocked();
  const pending = await db.platformBillingOperation.findUniqueOrThrow({ where: { id: operation.operationId } });
  assert.equal(pending.state, "drafted");
  assert.equal(pending.resultRef, null);
  assert.equal(await db.spendGrant.count({ where: { payerAccountId } }), 1);
  assert.equal(rollout("confirm", generation, readers.at(-1)!).ready, true);
  const approval = apply(review);
  assert.equal(approval.state, "applied");
  const grantId = approval.successor.grantId;
  assert.notEqual(grantId, previousGrantId);
  assert.equal(rollout("close", generation).ready, false);
  assert.equal(platform(review).plan[0].replayed, true);

  // One test connection advances across the boundary. The production inputs carry no clock.
  await db.$executeRawUnsafe("SET timestamp = " + Date.parse(request.validFrom) / 1000);
  const meter = { subjectScope, billingEventRef, meterUnit };
  const ask = () => quote(db, service, { ...meter, quantity: "1" });
  const incoming = (quantity: string, operationRef = "after") => reserve(db, service, { ...meter, grantId, payerRef: payerAccountId, priceVersionId,
    operationRef, idempotencyKey: "reserve:" + operationRef, quantity });
  const quoted = await ask();
  assert(quoted.ok && quoted.grantId === grantId && quoted.priceVersionId === priceVersionId);
  assert.deepEqual(await incoming("40"), { ok: false, code: "limit_exceeded" }); // 80 > 10000 - 8000 - 1950
  assert.equal(await db.budgetBucket.count({ where: { grantId } }), 0);
  const remaining = await incoming("25", "remaining");
  assert(remaining.ok && remaining.capFen === "50");
  assert((await release(db, service, { reservationId: remaining.reservationId, operationRef: "remaining",
    idempotencyKey: "release:remaining", reasonCode: "failed", evidenceRef })).ok);
  const snapshot = platform(["--command=reservation-check", "--actor-user-id=" + checker, "--workspace-id=" + workspaceId,
    "--payer-account-id=" + payerAccountId, "--operation-ref=" + unknown.operationRef]).reservation;
  assert.equal(snapshot.reservationId, unknown.reservationId);
  assert.equal(snapshot.state, "unknown");
  assert.equal(snapshot.grantId, previousGrantId);
  assert.equal(snapshot.priceVersionId, previousPrice.priceVersionId);
  assert.equal(snapshot.priceContentHash, previousPrice.priceContentHash);
  assert.equal(snapshot.dayKey, "2033-05-01");
  for (let replay = 0; replay < 2; replay++) {
    const result = await settle(db, service, { ...held, quantityUsed: "500" });
    assert(result.ok && result.chargeFen === "500");
    assert.deepEqual(await resolveUnknown(db, service, { ...unknown, outcome: "released" }), { ok: true, state: "released" });
  }
  assert.equal(await db.billingCharge.count({ where: { payerAccountId } }), 2);
  assert.equal((await db.billingCharge.findUniqueOrThrow({ where: { id: paidId } })).chargeFen, BigInt(8000));
  const buckets = await db.budgetBucket.findMany({ where: { grantId: previousGrantId } });
  assert.equal(buckets.length, 2);
  for (const bucket of buckets) {
    assert.equal(bucket.settledFen, BigInt(8500));
    assert.equal(bucket.reservedFen, BigInt(0));
  }
  assert.deepEqual(await incoming("751"), { ok: false, code: "limit_exceeded" });
  const exact = await incoming("750");
  assert(exact.ok && exact.capFen === "1500");
  const released = await release(db, service, { reservationId: exact.reservationId, operationRef: "after",
    idempotencyKey: "release:after", reasonCode: "failed", evidenceRef });
  assert(released.ok && released.state === "released");
  await changeSpendGrant(db, { actorUserId: owner, grantId: previousGrantId,
    expectedVersion: request.expectedGrantVersion, action: "pause", evidenceRef });
  assert.deepEqual(await ask(), { ok: false, code: "grant_not_active" });
  assert.deepEqual(await incoming("1", "paused"), { ok: false, code: "grant_not_active" });
  assert.equal(await db.fundsTransaction.count({ where: { payerAccountId } }), 0);
}

async function main() {
  await checkTarget();
  const db = new PrismaClient();
  try { await after(db); }
  finally { await db.$disconnect(); }
  console.log("mixed-blocked budget-carried pause-inherited original-settled original-released");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
