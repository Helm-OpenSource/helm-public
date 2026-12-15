import { ActorType, BlockerStatus, MemoryFactType, ObjectType, SourceType, type Blocker, type Prisma } from "@prisma/client";
import { assertWorkspaceMemoryServiceAccess } from "@/lib/auth/service-governance";
import {
  assertWorkspaceBlockerOwnership,
  assertWorkspaceRelatedObjectOwnership,
} from "@/lib/auth/tenant-ownership";
import { db } from "@/lib/db";
import { recordBlockerDelta } from "@/lib/evolution/delta-event.service";
import { refreshEvolutionState } from "@/lib/evolution/pattern-detection.service";
import { createMemoryFact } from "@/lib/memory/memory-fact.service";
import { extractMeetingBlockerDrafts, type MeetingBlockerExtractionInput } from "@/lib/memory/blocker-extraction.service";
import {
  type MemoryActorContext,
  blockerSeverityTone,
  writeMemoryAuditAndEvent,
} from "@/lib/memory/shared";

export type CreateBlockerInput = MemoryActorContext & {
  title: string;
  blockerType: string;
  blockerText: string;
  severity?: number;
  sourceType: SourceType;
  sourceId: string;
  relatedContactId?: string | null;
  relatedCompanyId?: string | null;
  relatedOpportunityId?: string | null;
  relatedMeetingId?: string | null;
};

export function blockerData(input: CreateBlockerInput): Prisma.BlockerUncheckedCreateInput {
  return {
    workspaceId: input.workspaceId,
    title: input.title,
    blockerType: input.blockerType,
    blockerText: input.blockerText,
    severity: input.severity ?? 70,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    relatedContactId: input.relatedContactId ?? undefined,
    relatedCompanyId: input.relatedCompanyId ?? undefined,
    relatedOpportunityId: input.relatedOpportunityId ?? undefined,
    relatedMeetingId: input.relatedMeetingId ?? undefined,
  };
}

export function blockerMemoryFactInput(
  actor: MemoryActorContext,
  blocker: Pick<Blocker, "id" | "title" | "blockerText" | "severity" | "sourceType" | "relatedOpportunityId">,
) {
  if (!blocker.relatedOpportunityId) return null;
  return {
    workspaceId: actor.workspaceId,
    actorName: actor.actorName,
    actorUserId: actor.actorUserId,
    actorType: actor.actorType ?? ActorType.SYSTEM,
    sourcePage: actor.sourcePage,
    objectType: ObjectType.OPPORTUNITY,
    objectId: blocker.relatedOpportunityId,
    factType: MemoryFactType.BLOCKER,
    title: blocker.title,
    content: blocker.blockerText,
    sourceType: blocker.sourceType,
    sourceId: blocker.id,
    confidence: 78,
    importance: Math.max(blocker.severity, 70),
    freshnessScore: Math.max(blocker.severity, 70),
  };
}

const blockerOrder = [{ severity: "desc" }, { updatedAt: "desc" }] satisfies Prisma.BlockerOrderByWithRelationInput[];

export async function readBlockerReferences(client: Prisma.TransactionClient, workspaceId: string, cursor: string | null, pageSize: number) {
  const select = { id: true, severity: true, status: true, updatedAt: true } as const;
  const anchor = cursor ? await client.blocker.findFirst({ where: { id: cursor, workspaceId }, select }) : null;
  if (cursor && !anchor) return null;

  const rows = await client.blocker.findMany({
    where: {
      workspaceId,
      ...(anchor && { OR: [
        { severity: { lt: anchor.severity } },
        { severity: anchor.severity, updatedAt: { lt: anchor.updatedAt } },
        { severity: anchor.severity, updatedAt: anchor.updatedAt, id: { lt: anchor.id } },
      ] }),
    },
    select,
    orderBy: [...blockerOrder, { id: "desc" }],
    take: pageSize + 1,
  });
  const page = rows.slice(0, pageSize);
  return {
    rows: page.map(row => ({ blockerRef: row.id, status: row.status, updatedAt: row.updatedAt.toISOString() })),
    nextCursor: rows.length > pageSize ? page.at(-1)!.id : null,
  };
}

export async function getBlockers(input: {
  workspaceId: string;
  relatedContactId?: string;
  relatedCompanyId?: string;
  relatedOpportunityId?: string;
  relatedMeetingId?: string;
  query?: string;
  status?: BlockerStatus;
  onlyActive?: boolean;
}, client: Pick<Prisma.TransactionClient, "blocker"> = db) {
  return client.blocker.findMany({
    where: {
      workspaceId: input.workspaceId,
      ...(input.relatedContactId ? { relatedContactId: input.relatedContactId } : {}),
      ...(input.relatedCompanyId ? { relatedCompanyId: input.relatedCompanyId } : {}),
      ...(input.relatedOpportunityId ? { relatedOpportunityId: input.relatedOpportunityId } : {}),
      ...(input.relatedMeetingId ? { relatedMeetingId: input.relatedMeetingId } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.onlyActive
        ? {
            status: {
              in: [BlockerStatus.OPEN, BlockerStatus.MONITORING],
            },
          }
        : {}),
      ...(input.query
        ? {
            OR: [{ title: { contains: input.query } }, { blockerText: { contains: input.query } }, { blockerType: { contains: input.query } }],
          }
        : {}),
    },
    orderBy: blockerOrder,
  });
}

export async function createBlocker(input: CreateBlockerInput) {
  await assertWorkspaceMemoryServiceAccess({
    workspaceId: input.workspaceId,
    userId: input.actorUserId,
    actorType: input.actorType,
    english: input.english ?? false,
  });

  await assertWorkspaceRelatedObjectOwnership({
    workspaceId: input.workspaceId,
    contactId: input.relatedContactId,
    companyId: input.relatedCompanyId,
    opportunityId: input.relatedOpportunityId,
    meetingId: input.relatedMeetingId,
  });

  const created = await db.blocker.create({ data: blockerData(input) });

  await writeMemoryAuditAndEvent({
    workspaceId: input.workspaceId,
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    actorType: input.actorType ?? ActorType.SYSTEM,
    sourcePage: input.sourcePage,
    actionType: "BLOCKER_CREATED",
    targetType: "Blocker",
    targetId: created.id,
    summary: `新增阻塞：${created.title}`,
    eventName: "blocker_created",
    eventCategory: "memory",
    metadata: {
      blockerType: created.blockerType,
      severity: created.severity,
      relatedOpportunityId: created.relatedOpportunityId,
      relatedContactId: created.relatedContactId,
    },
  });

  const fact = blockerMemoryFactInput(input, created);
  if (fact) await createMemoryFact(fact).catch(() => null);

  try {
    await recordBlockerDelta({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.SYSTEM,
      sourcePage: input.sourcePage,
      blockerId: created.id,
      relatedOpportunityId: created.relatedOpportunityId,
      eventType: "blocker_created",
      blockerType: created.blockerType,
      title: created.title,
      severity: created.severity,
    });

    if (!input.suppressEvolutionRefresh) {
      await refreshEvolutionState({
        workspaceId: input.workspaceId,
        actorId: input.actorUserId,
        actorType: input.actorType ?? ActorType.SYSTEM,
        sourcePage: input.sourcePage,
        trigger: "blocker_created",
      });
    }
  } catch (error) {
    console.error("blocker evolution refresh failed", error);
  }

  return created;
}

export async function resolveBlocker(input: MemoryActorContext & {
  blockerId: string;
  resolutionNote?: string | null;
}) {
  return updateBlockerStatus({
    ...input,
    status: BlockerStatus.RESOLVED,
  });
}

export async function updateBlockerStatus(input: MemoryActorContext & {
  blockerId: string;
  status: BlockerStatus;
  resolutionNote?: string | null;
}) {
  await assertWorkspaceMemoryServiceAccess({
    workspaceId: input.workspaceId,
    userId: input.actorUserId,
    actorType: input.actorType,
    english: input.english ?? false,
  });

  await assertWorkspaceBlockerOwnership(input.workspaceId, input.blockerId);

  const existing = await db.blocker.findFirst({
    where: { id: input.blockerId },
  });

  if (!existing) {
    throw new Error("未找到对应阻塞");
  }

  const updated = await persistBlockerStatus(db, existing, input.status, input.resolutionNote);

  const eventName = blockerStatusEvent(existing.status, updated.status);

  const summary =
    input.status === BlockerStatus.RESOLVED
      ? `解决阻塞：${updated.title}`
      : existing.status === BlockerStatus.RESOLVED && input.status === BlockerStatus.OPEN
        ? `重新打开阻塞：${updated.title}`
        : `更新阻塞状态：${updated.title} → ${updated.status}`;

  await writeMemoryAuditAndEvent({
    workspaceId: input.workspaceId,
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    actorType: input.actorType ?? ActorType.USER,
    sourcePage: input.sourcePage,
    actionType: input.status === BlockerStatus.RESOLVED ? "BLOCKER_RESOLVED" : "BLOCKER_STATUS_UPDATED",
    targetType: "Blocker",
    targetId: updated.id,
    summary,
    eventName,
    eventCategory: "memory",
    metadata: {
      previousStatus: existing.status,
      nextStatus: updated.status,
      resolutionNote: input.resolutionNote ?? null,
      relatedOpportunityId: updated.relatedOpportunityId,
    },
  });

  try {
    await recordBlockerStatusDelta(updated, input);

    if (!input.suppressEvolutionRefresh) {
      await refreshEvolutionState({
        workspaceId: input.workspaceId,
        actorId: input.actorUserId,
        actorType: input.actorType ?? ActorType.USER,
        sourcePage: input.sourcePage,
        trigger: input.status === BlockerStatus.RESOLVED ? "blocker_resolved" : "blocker_status_updated",
      });
    }
  } catch (error) {
    console.error("blocker status evolution refresh failed", error);
  }

  return updated;
}

export function persistBlockerStatus(
  client: Pick<Prisma.TransactionClient, "blocker">, existing: Blocker, status: BlockerStatus,
  resolutionNote?: string | null, now = new Date(),
) {
  return client.blocker.update({
    where: { id: existing.id, workspaceId: existing.workspaceId },
    data: blockerStatusData(existing, status, resolutionNote, now),
  });
}

export function blockerStatusData(existing: Pick<Blocker, "resolutionNote" | "updatedAt">, status: BlockerStatus,
  resolutionNote: string | null | undefined, now: Date) {
  return { status, resolutionNote: resolutionNote ?? existing.resolutionNote,
    resolvedAt: status === BlockerStatus.RESOLVED ? now : null,
    updatedAt: new Date(Math.max(now.getTime(), existing.updatedAt.getTime() + 1)) };
}

export function blockerStatusEvent(previous: BlockerStatus, next: BlockerStatus) {
  if (next === BlockerStatus.RESOLVED) return "blocker_resolved";
  if (previous === BlockerStatus.RESOLVED && next === BlockerStatus.OPEN) return "blocker_reopened";
  return "blocker_status_updated";
}

export function recordBlockerStatusDelta(
  updated: Pick<Blocker, "id" | "relatedOpportunityId" | "status" | "blockerType" | "title" | "severity" | "resolutionNote">,
  actor: Pick<MemoryActorContext, "workspaceId" | "actorUserId" | "actorType" | "sourcePage">,
  client?: Prisma.TransactionClient,
) {
  return recordBlockerDelta({
    workspaceId: actor.workspaceId, actorId: actor.actorUserId, actorType: actor.actorType ?? ActorType.USER,
    sourcePage: actor.sourcePage, blockerId: updated.id, relatedOpportunityId: updated.relatedOpportunityId,
    eventType: updated.status === BlockerStatus.RESOLVED ? "blocker_resolved" : "blocker_status_updated",
    blockerType: updated.blockerType, title: updated.title, severity: updated.severity,
    resolutionNote: updated.resolutionNote ?? null,
  }, client, Boolean(client));
}

export function buildMeetingBlockerDrafts(input: MemoryActorContext & MeetingBlockerExtractionInput) {
  return extractMeetingBlockerDrafts(input);
}

export async function getBlockersForObject(args: {
  workspaceId: string;
  objectType: ObjectType;
  objectId: string;
  onlyActive?: boolean;
}) {
  const onlyActive = args.onlyActive ?? false;
  if (args.objectType === ObjectType.CONTACT) {
    return getBlockers({ workspaceId: args.workspaceId, relatedContactId: args.objectId, onlyActive });
  }
  if (args.objectType === ObjectType.COMPANY) {
    return getBlockers({ workspaceId: args.workspaceId, relatedCompanyId: args.objectId, onlyActive });
  }
  if (args.objectType === ObjectType.OPPORTUNITY) {
    return getBlockers({ workspaceId: args.workspaceId, relatedOpportunityId: args.objectId, onlyActive });
  }
  if (args.objectType === ObjectType.MEETING) {
    return getBlockers({ workspaceId: args.workspaceId, relatedMeetingId: args.objectId, onlyActive });
  }
  return [];
}

export function summarizeBlocker(blocker: { title: string; severity: number; blockerText: string }) {
  return `${blockerSeverityTone(blocker.severity)}：${blocker.title || blocker.blockerText}`;
}
