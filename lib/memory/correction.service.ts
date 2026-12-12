import { ActorType, MemoryCorrectionType, MemoryStatus, type MemoryFact, type Prisma } from "@prisma/client";
import { assertWorkspaceMemoryServiceAccess } from "@/lib/auth/service-governance";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { recordMemoryCorrectionDelta } from "@/lib/evolution/delta-event.service";
import { refreshEvolutionState } from "@/lib/evolution/pattern-detection.service";
import {
  type MemoryActorContext,
  toMemoryCorrectionPayload,
  writeMemoryAuditAndEvent,
} from "@/lib/memory/shared";
import { jsonStringify, safeParseJson } from "@/lib/utils";

type FactCorrectionInput = MemoryActorContext & { memoryFactId: string; reason?: string | null };

type CorrectInput = FactCorrectionInput & {
  correctionType: MemoryCorrectionType;
  afterValue?: Record<string, unknown>;
};

function writeFactCorrection<T>(
  input: FactCorrectionInput,
  write: (tx: Prisma.TransactionClient, fact: MemoryFact) => Promise<T>,
) {
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    await assertWorkspaceMemoryServiceAccess({
      workspaceId: input.workspaceId,
      userId: input.actorUserId,
      actorType: input.actorType,
      english: input.english ?? false,
      client: tx,
    });
    const fact = await tx.memoryFact.findFirst({
      where: { id: input.memoryFactId, workspaceId: input.workspaceId },
    });
    if (!fact) throw new Error("未找到对应记忆");
    return write(tx, fact);
  }, { isolationLevel: "Serializable" }));
}

export async function getCorrections(args: { workspaceId: string; memoryFactId: string }) {
  return db.memoryCorrection.findMany({
    where: {
      workspaceId: args.workspaceId,
      memoryFactId: args.memoryFactId,
    },
    include: {
      correctedByUser: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "desc" },
  });
}

export async function confirmMemoryFact(input: FactCorrectionInput) {
  const { fact, updated, correction } = await writeFactCorrection(input, async (tx, fact) => {
    const updated = await tx.memoryFact.update({
      where: { id: fact.id },
      data: {
        confirmedByUser: true,
        status: MemoryStatus.ACTIVE,
      },
    });

    const correction = await tx.memoryCorrection.create({
      data: {
        workspaceId: input.workspaceId,
        memoryFactId: fact.id,
        correctionType: MemoryCorrectionType.CONFIRM,
        beforeValue: jsonStringify({ confirmedByUser: fact.confirmedByUser, status: fact.status }),
        afterValue: jsonStringify({ confirmedByUser: updated.confirmedByUser, status: updated.status }),
        correctedByUserId: input.actorUserId!,
        reason: input.reason ?? "用户确认该记忆为有效信息",
      },
    });
    return { fact, updated, correction };
  });

  await expireObjectBriefings(input.workspaceId, fact.objectType, fact.objectId, fact.id);

  await writeMemoryAuditAndEvent({
    workspaceId: input.workspaceId,
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    actorType: input.actorType ?? ActorType.USER,
    sourcePage: input.sourcePage,
    actionType: "MEMORY_FACT_CONFIRMED",
    targetType: "MemoryFact",
    targetId: fact.id,
    summary: `确认记忆：${fact.title}`,
    eventName: "memory_fact_confirmed",
    eventCategory: "memory",
    metadata: {
      correctionId: correction.id,
      objectType: fact.objectType,
      objectId: fact.objectId,
      reason: input.reason ?? null,
    },
  });

  try {
    await recordMemoryCorrectionDelta({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      memoryFactId: fact.id,
      correctionType: MemoryCorrectionType.CONFIRM,
      objectType: fact.objectType,
      objectId: fact.objectId,
      reason: input.reason ?? null,
    });

    await refreshEvolutionState({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      trigger: "memory_confirmed",
    });
  } catch (error) {
    console.error("memory confirm evolution refresh failed", error);
  }

  return { fact: updated, correction };
}

function factCorrectionSnapshot(fact: MemoryFact, fallback: unknown = fact.normalizedValue) {
  return {
    title: fact.title,
    content: fact.content,
    status: fact.status,
    confidence: fact.confidence,
    normalizedValue: safeParseJson<unknown>(fact.normalizedValue, fallback),
  };
}

export async function correctMemoryFact(input: CorrectInput) {
  const { fact, updated, correction, previous, next } = await writeFactCorrection(input, async (tx, fact) => {
    const previous = factCorrectionSnapshot(fact, {});
    const requested = { ...previous, ...input.afterValue };

    // The status effect must follow the correctionType, not just an optional
    // afterValue.status. Previously an INVALIDATE/DELETE correction submitted
    // without afterValue.status recorded the correction in the ledger but left the
    // fact ACTIVE — so a human's "invalidate" silently lost and the fact kept
    // feeding briefings/retrieval. An explicit afterValue.status still wins (e.g.
    // STATUS_CHANGE); otherwise INVALIDATE -> INVALID and DELETE -> ARCHIVED,
    // consistent with the dedicated invalidate/delete paths.
    // Check the EXPLICITLY-supplied afterValue.status (not requested.status, which
    // always inherits the fact's current status via the spread and would make the
    // correctionType branch unreachable).
    const correctedStatus: MemoryStatus =
      typeof input.afterValue?.status === "string"
        ? (input.afterValue.status as MemoryStatus)
        : input.correctionType === MemoryCorrectionType.INVALIDATE
          ? MemoryStatus.INVALID
          : input.correctionType === MemoryCorrectionType.DELETE
            ? MemoryStatus.ARCHIVED
            : fact.status;
    const updated = await tx.memoryFact.update({
      where: { id: fact.id },
      data: {
        title: typeof requested.title === "string" ? requested.title : fact.title,
        content: typeof requested.content === "string" ? requested.content : fact.content,
        confidence: typeof requested.confidence === "number" ? requested.confidence : fact.confidence,
        normalizedValue: requested.normalizedValue ? jsonStringify(requested.normalizedValue) : fact.normalizedValue,
        status: correctedStatus,
      },
    });

    // Some accepted records contain values the fact update does not use.
    const next = factCorrectionSnapshot(updated);
    const correction = await tx.memoryCorrection.create({
      data: {
        workspaceId: input.workspaceId,
        memoryFactId: fact.id,
        correctionType: input.correctionType,
        beforeValue: jsonStringify(previous),
        afterValue: jsonStringify(next),
        correctedByUserId: input.actorUserId!,
        reason: input.reason ?? null,
      },
    });
    return { fact, updated, correction, previous, next };
  });

  await expireObjectBriefings(input.workspaceId, fact.objectType, fact.objectId, fact.id);

  await writeMemoryAuditAndEvent({
    workspaceId: input.workspaceId,
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    actorType: input.actorType ?? ActorType.USER,
    sourcePage: input.sourcePage,
    actionType: "MEMORY_FACT_CORRECTED",
    targetType: "MemoryFact",
    targetId: fact.id,
    summary: `修正记忆：${fact.title}`,
    eventName: "memory_fact_corrected",
    eventCategory: "memory",
    metadata: {
      correctionId: correction.id,
      ...toMemoryCorrectionPayload({
        correctionType: input.correctionType,
        beforeValue: previous,
        afterValue: next,
        reason: input.reason,
      }),
    },
  });

  try {
    await recordMemoryCorrectionDelta({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      memoryFactId: fact.id,
      correctionType: input.correctionType,
      objectType: fact.objectType,
      objectId: fact.objectId,
      reason: input.reason ?? null,
    });

    await refreshEvolutionState({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      trigger: "memory_corrected",
    });
  } catch (error) {
    console.error("memory correction evolution refresh failed", error);
  }

  return { fact: updated, correction };
}

export async function invalidateMemoryFact(input: FactCorrectionInput) {
  const { fact, updated, correction } = await writeFactCorrection(input, async (tx, fact) => {
    const updated = await tx.memoryFact.update({
      where: { id: fact.id },
      data: {
        status: MemoryStatus.INVALID,
      },
    });

    const correction = await tx.memoryCorrection.create({
      data: {
        workspaceId: input.workspaceId,
        memoryFactId: fact.id,
        correctionType: MemoryCorrectionType.INVALIDATE,
        beforeValue: jsonStringify({ status: fact.status }),
        afterValue: jsonStringify({ status: updated.status }),
        correctedByUserId: input.actorUserId!,
        reason: input.reason ?? "该结论已不再成立",
      },
    });
    return { fact, updated, correction };
  });

  await expireObjectBriefings(input.workspaceId, fact.objectType, fact.objectId, fact.id);

  await writeMemoryAuditAndEvent({
    workspaceId: input.workspaceId,
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    actorType: input.actorType ?? ActorType.USER,
    sourcePage: input.sourcePage,
    actionType: "MEMORY_FACT_INVALIDATED",
    targetType: "MemoryFact",
    targetId: fact.id,
    summary: `失效记忆：${fact.title}`,
    eventName: "memory_fact_invalidated",
    eventCategory: "memory",
    metadata: {
      correctionId: correction.id,
      previousStatus: fact.status,
      nextStatus: updated.status,
      reason: input.reason ?? null,
    },
  });

  try {
    await recordMemoryCorrectionDelta({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      memoryFactId: fact.id,
      correctionType: MemoryCorrectionType.INVALIDATE,
      objectType: fact.objectType,
      objectId: fact.objectId,
      reason: input.reason ?? null,
    });

    await refreshEvolutionState({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      trigger: "memory_invalidated",
    });
  } catch (error) {
    console.error("memory invalidate evolution refresh failed", error);
  }

  return { fact: updated, correction };
}

export async function deleteMemoryFact(input: FactCorrectionInput) {
  const { fact, updated, correction } = await writeFactCorrection(input, async (tx, fact) => {
    const updated = await tx.memoryFact.update({
      where: { id: fact.id },
      data: {
        status: MemoryStatus.ARCHIVED,
      },
    });

    const correction = await tx.memoryCorrection.create({
      data: {
        workspaceId: input.workspaceId,
        memoryFactId: fact.id,
        correctionType: MemoryCorrectionType.DELETE,
        beforeValue: jsonStringify({ status: fact.status, title: fact.title, content: fact.content }),
        afterValue: jsonStringify({ status: updated.status }),
        correctedByUserId: input.actorUserId!,
        reason: input.reason ?? "用户删除该记忆在工作台中的展示",
      },
    });
    return { fact, updated, correction };
  });

  await expireObjectBriefings(input.workspaceId, fact.objectType, fact.objectId, fact.id);

  await writeMemoryAuditAndEvent({
    workspaceId: input.workspaceId,
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    actorType: input.actorType ?? ActorType.USER,
    sourcePage: input.sourcePage,
    actionType: "MEMORY_FACT_DELETED",
    targetType: "MemoryFact",
    targetId: fact.id,
    summary: `删除记忆：${fact.title}`,
    eventName: "memory_fact_deleted",
    eventCategory: "memory",
    metadata: {
      correctionId: correction.id,
      previousStatus: fact.status,
      nextStatus: updated.status,
      reason: input.reason ?? null,
    },
  });

  try {
    await recordMemoryCorrectionDelta({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      memoryFactId: fact.id,
      correctionType: MemoryCorrectionType.DELETE,
      objectType: fact.objectType,
      objectId: fact.objectId,
      reason: input.reason ?? null,
    });

    await refreshEvolutionState({
      workspaceId: input.workspaceId,
      actorId: input.actorUserId,
      actorType: input.actorType ?? ActorType.USER,
      sourcePage: input.sourcePage,
      trigger: "memory_deleted",
    });
  } catch (error) {
    console.error("memory delete evolution refresh failed", error);
  }

  return { fact: updated, correction };
}

async function expireObjectBriefings(
  workspaceId: string,
  objectType: string,
  objectId: string,
  factId?: string,
) {
  await db.briefingSnapshot.updateMany({
    where: {
      workspaceId,
      objectType: objectType as never,
      objectId,
      expiresAt: null,
    },
    data: {
      expiresAt: new Date(),
    },
  });

  // A briefing aggregates facts from RELATED objects too (a contact briefing
  // pulls its company/opportunity facts, a meeting briefing pulls all three),
  // so a corrected/invalidated fact gets baked into other objects' cached
  // snapshots. Expiring only the fact's own-object briefing left those sibling
  // briefings serving the now-retracted fact as live memory. Expire every
  // snapshot whose sourceFactIds references this fact. The id is matched in its
  // quoted JSON form ("id") to avoid accidental substring matches.
  if (factId) {
    await db.briefingSnapshot.updateMany({
      where: {
        workspaceId,
        expiresAt: null,
        sourceFactIds: { contains: `"${factId}"` },
      },
      data: {
        expiresAt: new Date(),
      },
    });
  }
}
