import "server-only";
import type { Prisma, PrismaClient } from "@prisma/client";
import { isDeploymentCapabilityEnabled } from "@/lib/runtime/deployment-capabilities";
import { serverBootstrapBinding } from "@/lib/runtime/server-bootstrap-binding";
import { consumerPolicy, registeredOwner } from "../payer/consumer-policy";
import { matchesOwner } from "../payer/payer-accounts";
import { executionIdentity, type ExecutionIdentity } from "./execution-source";

type Tx = Prisma.TransactionClient;
const executing = new WeakSet<Tx>();
type Work<T> = () => Promise<T>;
const id = /^[a-zA-Z0-9_.:-]{1,128}$/;
const principal = /^[a-z][a-z0-9_]{0,31}@[a-zA-Z0-9.%:_-]+$/;
const required = () => String(serverBootstrapBinding.mode) === "required" &&
  serverBootstrapBinding.schema === "helm.server-bootstrap-binding/v1" &&
  serverBootstrapBinding.bootstrapVersion === "helm.server-bootstrap/v1";

function identity(client: PrismaClient, lease: object): ExecutionIdentity | null {
  if (!required() || process.env.NEXT_RUNTIME !== undefined ||
      process.env.HELM_PERSONAL_WALLET_TARGET_KEY !== undefined ||
      process.env.HELM_PERSONAL_WALLET_ENABLED !== "true" ||
      process.env.HELM_FINANCIAL_ACTIONS_ENABLED !== "true" ||
      !isDeploymentCapabilityEnabled("financial_action")) return null;
  try {
    const pins = executionIdentity(client, lease);
    if (!pins) return null;
    const { deployment, serverId, schema, httpUser, executionUser } = pins;
    if (![deployment, serverId, schema].every(v => typeof v === "string" && id.test(v)) ||
        ![httpUser, executionUser].every(v => typeof v === "string" && principal.test(v) && !v.startsWith("root@")) ||
        httpUser.split("@")[0] === executionUser.split("@")[0]) return null;
    return { deployment, serverId, schema, httpUser, executionUser };
  } catch {
    return null;
  }
}

function deny(): never { throw new Error("payer_binding_forbidden"); }

// Never issue an owner permit or enable the consumer administration policy.
// An execution identity can only select the original registered owner under lock.
export function matchesWindowOwner(tx: Tx, workspaceId: string, userId: string) {
  return executing.has(tx)
    ? registeredOwner(tx, workspaceId).then(owner => owner === userId)
    : matchesOwner(tx, workspaceId, userId);
}

export function windowAccess(client: PrismaClient, lease?: object, ownerRead = false) {
  if (lease === undefined) {
    // Preserve the standalone server integration and authenticated owner reads.
    // A required host or a web process cannot spend with a wallet target key.
    if (!ownerRead && (String(serverBootstrapBinding.mode) !== "legacy-optional" ||
        process.env.NEXT_RUNTIME !== undefined)) return null;
    if (!consumerPolicy()) return null;
    return <T>(_tx: Tx, work: Work<T>) => work();
  }
  if (ownerRead || !lease || typeof lease !== "object") return null;
  const pins = identity(client, lease);
  if (!pins) return null;
  const checkLease = () => {
    const current = identity(client, lease);
    if (!current || current.deployment !== pins.deployment || current.serverId !== pins.serverId ||
        current.schema !== pins.schema || current.httpUser !== pins.httpUser ||
        current.executionUser !== pins.executionUser) deny();
  };
  return async <T>(tx: Tx, work: Work<T>) => {
    const rows = await tx.$queryRaw<{ principal: string; schemaName: string; instanceId: string }[]>
      `SELECT CURRENT_USER() AS principal, DATABASE() AS schemaName, @@server_uuid AS instanceId`;
    if (rows.length !== 1 || rows[0].principal !== pins.executionUser || rows[0].schemaName !== pins.schema ||
        rows[0].instanceId !== pins.serverId) deny();
    checkLease();
    executing.add(tx);
    try {
      const result = await work();
      checkLease(); // Throw inside the original transaction so a lost lease rolls it back.
      return result;
    } finally {
      executing.delete(tx);
    }
  };
}
