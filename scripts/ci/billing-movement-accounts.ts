// Only the guarded, disposable upgrade service. No application login gets GRANT OPTION or table-wide access.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { checkTarget } from "./billing-renewal-target.mjs";

const movement = "evidenceRef,reservationId,chargeId,payerAccountId,chargeTransactionId,creditTransactionId,overdraftTransactionId,walletBeforeFen,walletAfterFen,creditUsedBeforeFen,creditUsedAfterFen";
const insert = `INSERT (${movement}) ON BillingSettlementMovement`;
const charge = "id,reservationId,payerAccountId,grantId,operationRef,idempotencyKey,billingMode,fundsTransactionId,priceVersionId,priceContentHash,quantity,chargeFen,capFen,dayKey,monthKey,evidenceRef,createdBy,createdAt";
const transaction = "id,payerAccountId,kind,operationKey,contentHash,reversalOfId,currency,evidenceRef,createdBy,createdAt";
const writerGrants = [
  // FOR UPDATE requires a write privilege even though settlement never mutates the payer.
  "SELECT (id,kind,status,billingMode,currency,governingWorkspaceId), UPDATE (updatedAt) ON PayerAccount",
  "SELECT (id,unitPriceFenNumerator,unitPriceDenominator,contentHash) ON BillingPriceVersion",
  "SELECT (grantId,billingMode,periodKind,periodKey,settledFen,reservedFen,version), UPDATE (settledFen,reservedFen,version,updatedAt) ON BudgetBucket",
  "SELECT (id,payerAccountId,operationRef,grantId,billingMode,dayKey,monthKey,priceVersionId,priceContentHash,quantity,chargeFen,reservedAt,state,version,unknownKey,unknownEvidenceRef,resolutionKey,releaseReason,resolutionEvidenceRef,createdBy,admission), UPDATE (state,version,resolutionKey,resolutionEvidenceRef,resolvedBy,resolvedAt,updatedAt) ON BillingReservation",
  `SELECT (${charge}), INSERT (${charge}) ON BillingCharge`,
  "SELECT (id,payerAccountId,state,limitFen,usedFen,approvedLimitFen,version,proposedByUserId,validUntil,lastReducedAt,contentHash,activatedAt,closedAt), UPDATE (usedFen,updatedAt) ON CreditFacility",
  `SELECT (${transaction}), INSERT (${transaction}) ON FundsTransaction`,
  "SELECT (id,transactionId,lineNo,payerAccountId,account,direction,amountFen), INSERT (id,transactionId,lineNo,payerAccountId,account,direction,amountFen,createdAt) ON FundsJournalEntry",
  "SELECT (payerAccountId,account,balanceFen,version), INSERT (payerAccountId,account,balanceFen,version,updatedAt), UPDATE (payerAccountId,balanceFen,version,updatedAt) ON FundsAccountProjection",
  "SELECT (id), INSERT (id,aggregateType,aggregateId,eventType,payload,payloadHash,createdAt) ON BillingOutbox",
  "SELECT (id), INSERT (id,workspaceId,actor,actorType,actionType,targetType,targetId,summary,payload,sourcePage,relatedObjectType,relatedObjectId,createdAt) ON AuditLog",
  insert,
];
const readerGrants = [
  `SELECT (${movement}) ON BillingSettlementMovement`,
  "SELECT (id,userId,workspaceId,operationRef,payerAccountId,validFrom,validUntil,revokedAt) ON BillingMovementReadGrant",
  "SELECT (userId,workspaceId,role,status,accessScope) ON Membership",
  "SELECT (id,status) ON Workspace",
  "SELECT (id,subjectWorkspaceId,payerAccountId,operationRef,reservedAt,dayKey,state,resolvedAt,billingMode,admission,grantId,billingEventRef,meterUnit,quantity,chargeFen,priceVersionId,priceContentHash,resolutionKey,resolutionEvidenceRef) ON BillingReservation",
  "SELECT (id,reservationId,payerAccountId,operationRef,billingMode,quantity,chargeFen,capFen,grantId,priceVersionId,priceContentHash,dayKey,createdAt,fundsTransactionId,idempotencyKey,evidenceRef) ON BillingCharge",
  "SELECT (id,payerAccountId,operationKey,kind,evidenceRef) ON FundsTransaction",
  "SELECT (id,transactionId,lineNo,payerAccountId,account,direction,amountFen) ON FundsJournalEntry",
];

export async function movementAccounts() {
  await checkTarget();
  const target = new URL(process.env.DATABASE_URL!);
  const socket = target.searchParams.get("socket");
  const container = process.env.BILLING_MYSQL_CI_CONTAINER;
  function mysql(sql: string, user: string, secret: string) {
    const command = socket ? ["mysql", "--no-defaults", "--socket=" + socket]
      : ["docker", "exec", "-i", "-e", "MYSQL_PWD", container!, "mysql",
        user === "root" ? "--defaults-file=/tmp/upgrade-acl.cnf" : "--no-defaults"];
    const result = spawnSync(command[0], [...command.slice(1), "--user=" + user, "--batch", "--skip-column-names",
      "helm_renewal_upgrade_test"], { input: sql, encoding: "utf8", env: { PATH: process.env.PATH, MYSQL_PWD: secret || undefined } });
    // Do not print SQL, credentials or raw server errors.
    assert.equal(result.status, 0, "isolated privilege setup failed");
    return result.stdout.trim();
  }
  const admin = (sql: string) => mysql(sql, "root", "");
  assert.equal(admin("SELECT @@server_uuid;"), process.env.BILLING_UPGRADE_SERVER_ID);
  function account(role: string, grants: string[], omit: Prisma.PrismaClientOptions["omit"] = {}) {
    const name = role + "_" + randomBytes(6).toString("hex");
    const login = `'${name}'@'${socket ? "localhost" : "%"}'`;
    const url = new URL(target);
    url.username = name;
    url.password = randomBytes(24).toString("hex");
    admin(`CREATE USER ${login} IDENTIFIED BY '${url.password}';\n` +
      grants.map(grant => `GRANT ${grant} TO ${login};`).join("\n"));
    // Verify each actual login independently. A local socket also needs the initial caching_sha2 handshake
    // through the native client before Prisma attempts its first connection.
    assert.equal(mysql("SELECT CURRENT_USER();", name, url.password), name + (socket ? "@localhost" : "@%"));
    return { login, db: new PrismaClient({ datasources: { db: { url: url.href } }, omit }) };
  }
  // Prisma otherwise reads every column after create. Only the generated id can be read on these append-only paths.
  const omitExceptId = (fields: Record<string, string>) =>
    Object.fromEntries(Object.values(fields).filter(field => field !== "id").map(field => [field, true]));
  const writer = account("writer", writerGrants, {
    auditLog: omitExceptId(Prisma.AuditLogScalarFieldEnum),
    billingOutbox: omitExceptId(Prisma.BillingOutboxScalarFieldEnum),
  });
  const reader = account("reader", readerGrants);
  return { writer: writer.db, reader: reader.db,
    revoke: () => admin(`REVOKE ${insert} FROM ${writer.login};`),
    restore: () => admin(`GRANT ${insert} TO ${writer.login};`),
    async close() {
      await writer.db.$disconnect();
      await reader.db.$disconnect();
      admin(`DROP USER ${writer.login}, ${reader.login};`);
    },
  };
}
