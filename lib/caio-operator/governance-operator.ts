import "server-only";

import { MembershipStatus } from "@prisma/client";
import { z } from "zod";

import { CAIO_IN_FLIGHT_DISPOSITIONS, CAIO_MANDATE_STAGES } from "@/lib/caio-governance/types";
import {
  activateCaioMandate,
  CaioMandateStoreError,
  createCaioMandateDraft,
  recordCaioGuardianStop,
  registerCaioPrincipalBinding,
  resumeCaioGuardianStop,
  revokeCaioMandate,
  revokeCaioPrincipalBinding,
  suspendCaioMandate,
} from "@/lib/caio-governance/mandate-store.service";
import { db } from "@/lib/db";
import {
  confirmDataAssetInventory,
  readDataAssetInventoryConfirmation,
  withdrawDataAssetInventoryConfirmation,
} from "@/lib/stage1-owner-loop/data-asset-catalog.service";
import {
  listEnterpriseObservationPrograms,
  renewEnterpriseObservationProgram,
} from "@/lib/stage1-owner-loop/observation.service";

import {
  executeCaioOperation,
  type CaioOperationSummary,
  type CaioOperatorAccess,
  type CaioOperatorContext,
  type CaioOperatorResult,
} from "./operation-core";
import {
  mapCaioOperatorError,
  mapInventoryConfirmationError,
  mapObservationRenewalError,
  type CaioOperatorErrorCode,
} from "./operator-error-codes";
import { instant, instantDate, positiveInt, principalRef, ref, refs, text } from "./schema-primitives";

/**
 * Controlled CLI entry for CAIO governance records: principal bindings, mandate lifecycle, guardian
 * stop and CEO resume. The frozen CAIO ADR keeps these records free of API routes and server actions
 * (enforced by the authority firewall in check:caio-terminology), so they are registered here by an
 * operator with database access, never from the web. The services re-check OWNER membership, CEO /
 * guardian bindings and write the audit log inside their own transactions. Registering a record
 * grants no runtime permission and triggers no execution or outbound effect.
 *
 * It also carries read-only queries of state the OWNER sees in the operator console, with the same
 * authority (ACTIVE workspace OWNER, re-checked by the service). They run without --apply and refuse
 * it. It carries the console's inventory confirmation and withdrawal as OWNER writes with the same
 * authority and the same service: one asset per call, validate-only unless --apply, ACTIVE OWNER
 * pre-checked here and re-checked by the service inside its transaction. It carries the console's
 * observation program renewal the same way: one program per call, compare-and-swap on the version
 * and expiry the caller read, at most RENEWAL_MAX_HORIZON_DAYS ahead.
 *
 * Nothing under app/, features/*\/actions or any "use server" module may import this file.
 */

export const registerPrincipalBindingSchema = z.object({
  userId: ref,
  principalRef,
  principalKind: z.enum(["ceo", "guardian", "fde"]),
  evidenceRef: ref,
}).strict();

export const revokePrincipalBindingSchema = z.object({ bindingId: ref }).strict();

export const createMandateDraftSchema = z.object({
  caioRef: principalRef,
  ceoRef: principalRef,
  stage: z.enum(CAIO_MANDATE_STAGES),
  stageDecisionRef: ref,
  objectiveRefs: refs,
  scopeRefs: refs,
  grantBasisRefs: refs,
  reservedMatterRefs: refs,
  humanResponsePolicyRef: ref,
  accountabilityAnchorRefs: refs,
  guardianStopRefs: refs,
  validFrom: instant,
  validUntil: instant,
  inFlightDisposition: z.enum(CAIO_IN_FLIGHT_DISPOSITIONS),
  auditRefs: refs,
}).strict();

export const mandateTransitionSchema = z.object({
  actorCeoRef: principalRef,
  mandateRecordId: ref,
  supersedesRecordId: ref.nullable().optional(),
}).strict();

const mandateSuspendOrRevokeSchema = mandateTransitionSchema.omit({ supersedesRecordId: true });

export const guardianStopSchema = z.object({
  guardianRef: principalRef,
  mandateRecordId: ref,
  reason: text(500),
  auditRefs: refs,
}).strict();

export const resumeGuardianStopSchema = z.object({
  actorCeoRef: principalRef,
  stopRecordId: ref,
}).strict();

/**
 * One asset's inventory confirmation or withdrawal. Same fields and bounds as the console's
 * catalogInventoryConfirmationSchema (features/caio-operator/schemas.ts); it is declared here so this
 * library module does not depend on the web layer, and a unit test holds the two to the same
 * verdicts. There is no batch form.
 */
export const inventoryConfirmationSchema = z.object({
  assetId: ref,
  expectedVersion: positiveInt(2_147_483_647),
  reason: text(1000),
  evidenceRefs: refs.min(1),
}).strict();

/**
 * One observation program's renewal. Same fields and bounds as the console's
 * renewObservationProgramSchema; a unit test holds the two to the same verdicts.
 */
export const observationRenewalSchema = z.object({
  programId: ref,
  expectedAuthorizationVersion: positiveInt(2_147_483_647),
  expectedExpiresAt: instantDate,
  expiresAt: instantDate,
  reason: text(1000),
}).strict();

export const readAssetInventoryConfirmationSchema = z.object({ assetId: ref }).strict();
export const readObservationProgramsSchema = z.object({}).strict();

type GovernanceOperation = Readonly<{
  access: CaioOperatorAccess;
  actor: "owner" | "ceo" | "guardian";
  /** Read-only: runs without --apply, refuses --apply and writes nothing. */
  readOnly?: true;
  /** Closed-code mapper when the operation has its own refusal codes. */
  mapError?: (error: unknown) => CaioOperatorErrorCode;
  schema: z.ZodTypeAny;
  invoke: (ctx: CaioOperatorContext, input: never) => Promise<unknown>;
  /** Schema-valid example; placeholder refs must be replaced with real references before --apply. */
  template: Readonly<Record<string, unknown>>;
}>;

const identity = (ctx: CaioOperatorContext) => ({
  workspaceId: ctx.workspaceId,
  actorUserId: ctx.actorUserId,
  english: ctx.english,
});

function operation<S extends z.ZodTypeAny>(definition: {
  access: CaioOperatorAccess;
  actor: "owner" | "ceo" | "guardian";
  readOnly?: true;
  mapError?: (error: unknown) => CaioOperatorErrorCode;
  schema: S;
  invoke: (ctx: CaioOperatorContext, input: z.infer<S>) => Promise<unknown>;
  template: Readonly<Record<string, unknown>>;
}): GovernanceOperation {
  return definition as GovernanceOperation;
}

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-08T00:00:00.000Z";

export const CAIO_GOVERNANCE_OPERATIONS = {
  registerPrincipalBinding: operation({
    access: "owner", actor: "owner", schema: registerPrincipalBindingSchema,
    invoke: (ctx, input) => registerCaioPrincipalBinding({ ...input, ...identity(ctx) }),
    template: { userId: "user-id", principalRef: "ceo-primary", principalKind: "ceo", evidenceRef: "evidence:replace-me" },
  }),
  revokePrincipalBinding: operation({
    access: "owner", actor: "owner", schema: revokePrincipalBindingSchema,
    invoke: (ctx, input) => revokeCaioPrincipalBinding({ ...input, ...identity(ctx) }),
    template: { bindingId: "binding-id" },
  }),
  createMandateDraft: operation({
    access: "owner", actor: "owner", schema: createMandateDraftSchema,
    invoke: (ctx, input) => createCaioMandateDraft({ ...input, ...identity(ctx) }),
    template: { caioRef: "caio-primary", ceoRef: "ceo-primary", stage: "observe", stageDecisionRef: "decision:replace-me",
      objectiveRefs: ["objective:replace-me"], scopeRefs: ["scope:workspace"], grantBasisRefs: ["caio-mandate-grant:ceo-primary:issuance-replace-me"],
      reservedMatterRefs: [], humanResponsePolicyRef: "policy:replace-me", accountabilityAnchorRefs: ["anchor:replace-me"],
      guardianStopRefs: ["guardian-primary"], validFrom: NOW, validUntil: LATER, inFlightDisposition: "freeze", auditRefs: ["audit:replace-me"] },
  }),
  activateMandate: operation({
    access: "principal_bound", actor: "ceo", schema: mandateTransitionSchema,
    invoke: (ctx, input) => activateCaioMandate({ ...input, ...identity(ctx) }),
    template: { actorCeoRef: "ceo-primary", mandateRecordId: "mandate-record-id" },
  }),
  suspendMandate: operation({
    access: "principal_bound", actor: "ceo", schema: mandateSuspendOrRevokeSchema,
    invoke: (ctx, input) => suspendCaioMandate({ ...input, ...identity(ctx) }),
    template: { actorCeoRef: "ceo-primary", mandateRecordId: "mandate-record-id" },
  }),
  revokeMandate: operation({
    access: "principal_bound", actor: "ceo", schema: mandateSuspendOrRevokeSchema,
    invoke: (ctx, input) => revokeCaioMandate({ ...input, ...identity(ctx) }),
    template: { actorCeoRef: "ceo-primary", mandateRecordId: "mandate-record-id" },
  }),
  recordGuardianStop: operation({
    access: "principal_bound", actor: "guardian", schema: guardianStopSchema,
    invoke: (ctx, input) => recordCaioGuardianStop({ ...input, ...identity(ctx) }),
    template: { guardianRef: "guardian-primary", mandateRecordId: "mandate-record-id", reason: "replace with the stop reason", auditRefs: ["audit:replace-me"] },
  }),
  resumeGuardianStop: operation({
    access: "principal_bound", actor: "ceo", schema: resumeGuardianStopSchema,
    invoke: (ctx, input) => resumeCaioGuardianStop({ ...input, ...identity(ctx) }),
    template: { actorCeoRef: "ceo-primary", stopRecordId: "stop-record-id" },
  }),
  confirmCatalogInventory: operation({
    access: "owner", actor: "owner", mapError: mapInventoryConfirmationError, schema: inventoryConfirmationSchema,
    invoke: (ctx, input) => confirmDataAssetInventory({ ...input, ...identity(ctx), actorName: ctx.actorName }),
    template: { assetId: "asset-id", expectedVersion: 1, reason: "Replace with the review outcome; no personal information",
      evidenceRefs: ["evidence:replace-me"] },
  }),
  withdrawCatalogInventoryConfirmation: operation({
    access: "owner", actor: "owner", mapError: mapInventoryConfirmationError, schema: inventoryConfirmationSchema,
    invoke: (ctx, input) => withdrawDataAssetInventoryConfirmation({ ...input, ...identity(ctx), actorName: ctx.actorName }),
    template: { assetId: "asset-id", expectedVersion: 1, reason: "Replace with the withdrawal reason; no personal information",
      evidenceRefs: ["evidence:replace-me"] },
  }),
  renewObservationProgram: operation({
    access: "owner", actor: "owner", mapError: mapObservationRenewalError, schema: observationRenewalSchema,
    invoke: (ctx, input) => renewEnterpriseObservationProgram({ ...input, ...identity(ctx), actorName: ctx.actorName }),
    template: { programId: "program-id", expectedAuthorizationVersion: 1, expectedExpiresAt: LATER,
      expiresAt: "2026-02-01T00:00:00.000Z", reason: "Replace with the renewal reason; no personal information" },
  }),
  readAssetInventoryConfirmation: operation({
    access: "owner", actor: "owner", readOnly: true, mapError: mapInventoryConfirmationError,
    schema: readAssetInventoryConfirmationSchema,
    invoke: (ctx, input) => readDataAssetInventoryConfirmation({
      assetId: input.assetId, workspaceId: ctx.workspaceId, actorUserId: ctx.actorUserId, english: ctx.english,
    }),
    template: { assetId: "asset-id" },
  }),
  readObservationPrograms: operation({
    access: "owner", actor: "owner", readOnly: true,
    schema: readObservationProgramsSchema,
    invoke: (ctx) => listEnterpriseObservationPrograms({
      workspaceId: ctx.workspaceId, actorUserId: ctx.actorUserId, english: ctx.english,
    }),
    template: {},
  }),
} as const satisfies Record<string, GovernanceOperation>;

export type CaioGovernanceOperationKey = keyof typeof CAIO_GOVERNANCE_OPERATIONS;

export function isCaioGovernanceOperationKey(value: string): value is CaioGovernanceOperationKey {
  return Object.prototype.hasOwnProperty.call(CAIO_GOVERNANCE_OPERATIONS, value);
}

export function mapCaioGovernanceOperatorError(error: unknown): CaioOperatorErrorCode {
  if (error instanceof CaioMandateStoreError) return "governance_rejected";
  return mapCaioOperatorError(error);
}

/**
 * Runs one governance operation for an explicit actor. Without apply, only access and input are
 * validated and nothing is written; a read-only operation runs without apply and never writes. The actor is named by the operator, so every write still passes
 * the services' own membership, binding and audit checks.
 */
export async function runCaioGovernanceOperation(args: {
  operation: CaioGovernanceOperationKey;
  workspaceId: string;
  actorUserId: string;
  rawInput: unknown;
  apply: boolean;
}): Promise<CaioOperatorResult<CaioOperationSummary>> {
  const definition: GovernanceOperation = CAIO_GOVERNANCE_OPERATIONS[args.operation];
  const [membership, user, workspace] = await Promise.all([
    db.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: args.workspaceId, userId: args.actorUserId } },
      select: { role: true, status: true },
    }),
    db.user.findUnique({ where: { id: args.actorUserId }, select: { name: true } }),
    db.workspace.findUnique({ where: { id: args.workspaceId }, select: { defaultLocale: true } }),
  ]);
  const activeRole = membership?.status === MembershipStatus.ACTIVE ? membership.role : null;
  return executeCaioOperation({
    access: definition.access,
    membershipRole: activeRole,
    context: {
      workspaceId: args.workspaceId,
      actorUserId: args.actorUserId,
      actorName: user?.name ?? "",
      english: workspace?.defaultLocale === "en-US",
    },
    schema: definition.schema,
    rawInput: args.rawInput,
    invoke: definition.invoke as (ctx: CaioOperatorContext, input: unknown) => Promise<unknown>,
    mapError: definition.mapError ?? mapCaioGovernanceOperatorError,
    validateOnly: !args.apply && !definition.readOnly,
  });
}

export type CaioGovernanceCliArgs =
  | { mode: "help" }
  | { mode: "template"; operation: CaioGovernanceOperationKey; json: boolean }
  | {
    mode: "run";
    operation: CaioGovernanceOperationKey;
    workspaceId: string;
    actorUserId: string;
    inputFile: string;
    apply: boolean;
    json: boolean;
  }
  | { mode: "invalid"; reason: string };

/** Offline usage text: printed for --help without touching the database. */
export function caioGovernanceCliUsage(): string {
  const width = Math.max(...Object.keys(CAIO_GOVERNANCE_OPERATIONS).map((key) => key.length)) + 1;
  const lines = Object.entries(CAIO_GOVERNANCE_OPERATIONS).map(([key, definition]) => {
    const kind = (definition as GovernanceOperation).readOnly ? "read-only" : "write, needs --apply";
    return `  ${key.padEnd(width)} actor=${definition.actor} access=${definition.access} (${kind})`;
  });
  return [
    "Controlled CLI for CAIO governance records, OWNER inventory confirmation, OWNER observation program",
    "renewal and OWNER read-only queries.",
    "",
    "Usage:",
    "  npm run caio:governance-operator -- --help",
    "  npm run caio:governance-operator -- --template=<operation> [--json]",
    "  npm run caio:governance-operator -- --operation=<operation> --workspace-id=<id> \\",
    "    --actor-user-id=<id> --input-file=<path.json> [--apply] [--json]",
    "",
    "Write operations only validate unless --apply is given. Read-only operations run without",
    "--apply and refuse it. Results are a closed code or a whitelisted summary on stdout. The default",
    "output is indented multi-line JSON; for machine reading pass --json, which prints one stable JSON",
    "line (also for --template).",
    "To keep free text such as a reason out of the command line and shell history, pass the input on",
    "stdin with --input-file=/dev/stdin.",
    "Exit codes: 0 ok, 1 refused or failed, 2 usage error.",
    "",
    "Operations:",
    ...lines,
  ].join("\n");
}

export function parseCaioGovernanceCliArgs(argv: readonly string[]): CaioGovernanceCliArgs {
  const get = (name: string) => {
    const hits = argv.filter((arg) => arg.startsWith(`--${name}=`));
    return hits.length === 1 ? hits[0].slice(name.length + 3).trim() : hits.length === 0 ? undefined : null;
  };
  const known = new Set(["operation", "template", "workspace-id", "actor-user-id", "input-file"]);
  const flags = new Set(["--apply", "--json", "--help"]);
  for (const arg of argv) {
    if (flags.has(arg)) continue;
    const name = /^--([a-z-]+)=/u.exec(arg)?.[1];
    if (!name || !known.has(name)) return { mode: "invalid", reason: "unknown_argument" };
  }
  for (const flag of flags) {
    if (argv.filter((arg) => arg === flag).length > 1) return { mode: "invalid", reason: "duplicate_argument" };
  }
  if (argv.includes("--help")) {
    return argv.length === 1 ? { mode: "help" } : { mode: "invalid", reason: "help_takes_no_other_arguments" };
  }
  const json = argv.includes("--json");

  const template = get("template");
  if (template !== undefined) {
    if (template === null || argv.length !== (json ? 2 : 1)) {
      return { mode: "invalid", reason: "template_takes_no_other_arguments" };
    }
    if (!isCaioGovernanceOperationKey(template)) return { mode: "invalid", reason: "unknown_operation" };
    return { mode: "template", operation: template, json };
  }

  const operationKey = get("operation");
  const workspaceId = get("workspace-id");
  const actorUserId = get("actor-user-id");
  const inputFile = get("input-file");
  if ([operationKey, workspaceId, actorUserId, inputFile].some((value) => value === null)) {
    return { mode: "invalid", reason: "duplicate_argument" };
  }
  if (!operationKey || !workspaceId || !actorUserId || !inputFile) return { mode: "invalid", reason: "missing_argument" };
  if (!isCaioGovernanceOperationKey(operationKey)) return { mode: "invalid", reason: "unknown_operation" };
  const apply = argv.includes("--apply");
  if (apply && (CAIO_GOVERNANCE_OPERATIONS[operationKey] as GovernanceOperation).readOnly) {
    return { mode: "invalid", reason: "read_only_operation_takes_no_apply" };
  }
  return { mode: "run", operation: operationKey, workspaceId, actorUserId, inputFile, apply, json };
}
