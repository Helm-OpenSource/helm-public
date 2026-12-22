import "server-only";

import {
  BlockerStatus,
  CommitmentStatus,
  MemoryFactType,
  MemoryStatus,
  ObjectType,
  type Prisma,
} from "@prisma/client";
import type { BusinessActionRouteCaller } from "@/lib/ai-device/business-action-caller";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { deriveCommitmentStatus } from "@/lib/memory/shared";
import { readWorkspaceMemoryForTerminal } from "@/lib/memory/terminal-references";

// Operator terminal projections of the memory list and explanation reads. A
// terminal row carries references, enums, numbers, flags and times only: no
// title, text, note, free-form type, source ID or stored payload. The website
// keeps its own answers; these never write its analytics events.

type TerminalCaller = Extract<BusinessActionRouteCaller, { kind: "business_action" }>;
type Client = Prisma.TransactionClient;
type Rule = (value: string) => boolean;
type Query<K extends string> = Partial<Record<K, string>>;

export const TERMINAL_MEMORY_PAGE_LIMIT = 50;
const REFERENCE = /^[A-Za-z0-9_-]{1,191}$/u;
export const isTerminalReference: Rule = (value) => REFERENCE.test(value);
const oneOf = (values: Record<string, string>): Rule => (value) => Object.values(values).includes(value);
const flag: Rule = (value) => value === "true" || value === "false";
export const pageRules = {
  cursor: isTerminalReference,
  limit: (value: string) => /^[1-9][0-9]?$/u.test(value) && Number(value) <= TERMINAL_MEMORY_PAGE_LIMIT,
};

/** Each known key at most once with a valid value; any other key fails the whole query. */
export function parseTerminalQuery<K extends string>(params: URLSearchParams, rules: Record<K, Rule>): Query<K> | null {
  const query: Query<K> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    if (!Object.hasOwn(rules, key) || values.length !== 1 || !rules[key as K](values[0]!)) return null;
    query[key as K] = values[0];
  }
  return query;
}

export function pageLimit(query: { limit?: string }) {
  return query.limit === undefined ? TERMINAL_MEMORY_PAGE_LIMIT : Number(query.limit);
}

export function terminalPage<Row extends { id: string }>(rows: Row[], limit: number, project: (row: Row) => object) {
  const page = rows.slice(0, limit);
  return { rows: page.map(project), nextCursor: rows.length > limit ? page.at(-1)!.id : null };
}

export const iso = (value: Date | null) => value?.toISOString() ?? null;

const relatedRules = {
  relatedContactId: isTerminalReference,
  relatedCompanyId: isTerminalReference,
  relatedOpportunityId: isTerminalReference,
  relatedMeetingId: isTerminalReference,
};

function relatedWhere(query: Query<keyof typeof relatedRules>) {
  return {
    ...(query.relatedContactId && { relatedContactId: query.relatedContactId }),
    ...(query.relatedCompanyId && { relatedCompanyId: query.relatedCompanyId }),
    ...(query.relatedOpportunityId && { relatedOpportunityId: query.relatedOpportunityId }),
    ...(query.relatedMeetingId && { relatedMeetingId: query.relatedMeetingId }),
  };
}

const blockerRules = { ...pageRules, ...relatedRules, status: oneOf(BlockerStatus), onlyActive: flag };

/** Blockers by severity, then most recently updated, then ID; the website's filters except the text search. */
export function readBlockersForTerminal(request: Request, caller: TerminalCaller) {
  return readWorkspaceMemoryForTerminal(request, caller.route, (params) => parseTerminalQuery(params, blockerRules),
    async (client, workspaceId, query) => {
      const anchor = query.cursor ? await client.blocker.findFirst({
        where: { id: query.cursor, workspaceId }, select: { id: true, severity: true, updatedAt: true },
      }) : null;
      if (query.cursor && !anchor) return null;
      const limit = pageLimit(query);
      const rows = await client.blocker.findMany({
        where: {
          workspaceId,
          ...relatedWhere(query),
          ...(query.onlyActive === "true" ? { status: { in: [BlockerStatus.OPEN, BlockerStatus.MONITORING] } }
            : query.status ? { status: query.status as BlockerStatus } : {}),
          ...(anchor && { OR: [
            { severity: { lt: anchor.severity } },
            { severity: anchor.severity, updatedAt: { lt: anchor.updatedAt } },
            { severity: anchor.severity, updatedAt: anchor.updatedAt, id: { lt: anchor.id } },
          ] }),
        },
        select: {
          id: true, status: true, severity: true, sourceType: true, relatedContactId: true, relatedCompanyId: true,
          relatedOpportunityId: true, relatedMeetingId: true, firstSeenAt: true, resolvedAt: true, createdAt: true, updatedAt: true,
        },
        orderBy: [{ severity: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
      return terminalPage(rows, limit, (row) => ({
        blockerRef: row.id, status: row.status, severity: row.severity, sourceType: row.sourceType,
        relatedContactRef: row.relatedContactId, relatedCompanyRef: row.relatedCompanyId,
        relatedOpportunityRef: row.relatedOpportunityId, relatedMeetingRef: row.relatedMeetingId,
        firstSeenAt: iso(row.firstSeenAt), resolvedAt: iso(row.resolvedAt), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
      }));
    });
}

const commitmentRules = { ...pageRules, ...relatedRules, status: oneOf(CommitmentStatus), onlyOpen: flag };

/**
 * Commitments by due date (none first), then most recently updated, then ID; the website's filters except the text
 * search. The status is derived on the database clock, as on the website.
 */
export function readCommitmentsForTerminal(request: Request, caller: TerminalCaller) {
  return readWorkspaceMemoryForTerminal(request, caller.route, (params) => parseTerminalQuery(params, commitmentRules),
    async (client, workspaceId, query) => {
      const anchor = query.cursor ? await client.commitment.findFirst({
        where: { id: query.cursor, workspaceId }, select: { id: true, dueDate: true, updatedAt: true },
      }) : null;
      if (query.cursor && !anchor) return null;
      const limit = pageLimit(query);
      const rows = await client.commitment.findMany({
        where: {
          workspaceId,
          ...relatedWhere(query),
          ...(query.onlyOpen === "true"
            ? { status: { in: [CommitmentStatus.OPEN, CommitmentStatus.IN_PROGRESS, CommitmentStatus.OVERDUE] } }
            : query.status ? { status: query.status as CommitmentStatus } : {}),
          ...(anchor && { OR: [
            { dueDate: anchor.dueDate === null ? { not: null } : { gt: anchor.dueDate } },
            { dueDate: anchor.dueDate, updatedAt: { lt: anchor.updatedAt } },
            { dueDate: anchor.dueDate, updatedAt: anchor.updatedAt, id: { lt: anchor.id } },
          ] }),
        },
        select: {
          id: true, status: true, priority: true, confidence: true, sourceType: true, ownerUserId: true, relatedContactId: true,
          relatedCompanyId: true, relatedOpportunityId: true, relatedMeetingId: true, dueDate: true, fulfilledAt: true,
          createdAt: true, updatedAt: true,
        },
        orderBy: [{ dueDate: "asc" }, { updatedAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
      const referenceTime = (await aiDeviceNow(client)).getTime();
      return terminalPage(rows, limit, (row) => ({
        commitmentRef: row.id, status: deriveCommitmentStatus(row, referenceTime), priority: row.priority,
        confidence: row.confidence, sourceType: row.sourceType, ownerUserRef: row.ownerUserId,
        relatedContactRef: row.relatedContactId, relatedCompanyRef: row.relatedCompanyId,
        relatedOpportunityRef: row.relatedOpportunityId, relatedMeetingRef: row.relatedMeetingId,
        dueAt: iso(row.dueDate), fulfilledAt: iso(row.fulfilledAt), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
      }));
    });
}

/** Whether the object is the workspace's; another workspace's and a missing one read the same. */
export async function objectInWorkspace(client: Client, workspaceId: string, objectType: ObjectType, id: string) {
  const where = { id, workspaceId };
  const select = { id: true } as const;
  switch (objectType) {
    case ObjectType.CONTACT: return (await client.contact.findFirst({ where, select })) !== null;
    case ObjectType.COMPANY: return (await client.company.findFirst({ where, select })) !== null;
    case ObjectType.OPPORTUNITY: return (await client.opportunity.findFirst({ where, select })) !== null;
    case ObjectType.MEETING: return (await client.meeting.findFirst({ where, select })) !== null;
    case ObjectType.ACTION_ITEM: return (await client.actionItem.findFirst({ where, select })) !== null;
    case ObjectType.APPROVAL_TASK: return (await client.approvalTask.findFirst({ where, select })) !== null;
    case ObjectType.POLICY_RULE: return (await client.policyRule.findFirst({ where, select })) !== null;
    case ObjectType.EMAIL_THREAD: return (await client.emailThread.findFirst({ where, select })) !== null;
  }
}

const factRules = {
  ...pageRules, objectType: oneOf(ObjectType), objectId: isTerminalReference, factType: oneOf(MemoryFactType), status: oneOf(MemoryStatus),
};

/** One object's facts by importance, then newest first, then ID. The object is required, as on the website. */
export function readMemoryFactsForTerminal(request: Request, caller: TerminalCaller) {
  return readWorkspaceMemoryForTerminal(request, caller.route, (params) => {
    const query = parseTerminalQuery(params, factRules);
    return query?.objectType && query.objectId ? { ...query, objectType: query.objectType as ObjectType, objectId: query.objectId } : null;
  }, async (client, workspaceId, query) => {
    if (!await objectInWorkspace(client, workspaceId, query.objectType, query.objectId)) return null;
    const anchor = query.cursor ? await client.memoryFact.findFirst({
      where: { id: query.cursor, workspaceId }, select: { id: true, importance: true, createdAt: true },
    }) : null;
    if (query.cursor && !anchor) return null;
    const limit = pageLimit(query);
    const rows = await client.memoryFact.findMany({
      where: {
        workspaceId, objectType: query.objectType, objectId: query.objectId,
        ...(query.factType && { factType: query.factType as MemoryFactType }),
        ...(query.status && { status: query.status as MemoryStatus }),
        ...(anchor && { OR: [
          { importance: { lt: anchor.importance } },
          { importance: anchor.importance, createdAt: { lt: anchor.createdAt } },
          { importance: anchor.importance, createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ] }),
      },
      select: {
        id: true, objectType: true, objectId: true, factType: true, status: true, sourceType: true, confidence: true,
        importance: true, freshnessScore: true, confirmedByUser: true, createdBySystem: true, createdAt: true, updatedAt: true,
      },
      orderBy: [{ importance: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    return terminalPage(rows, limit, (row) => ({
      factRef: row.id, objectType: row.objectType, objectRef: row.objectId, factType: row.factType, status: row.status,
      sourceType: row.sourceType, confidence: row.confidence, importance: row.importance, freshnessScore: row.freshnessScore,
      confirmedByUser: row.confirmedByUser, createdBySystem: row.createdBySystem, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    }));
  });
}

// The stored reference lists are free-form JSON. Only well-formed IDs are looked up, a bounded number of them,
// and only IDs of rows that are the workspace's are returned.
const RELATED_CANDIDATES = 500;
function storedReferences(value: string | null) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value ?? "[]");
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? [...new Set(parsed.filter((item): item is string => typeof item === "string" && REFERENCE.test(item)))] : [];
}

/**
 * One stored recommendation and the references it was built from. It reads what is stored: nothing is generated or
 * refreshed and no model is called. A malformed, missing or another workspace's ID reads as not there.
 */
export function readRecommendationExplanationForTerminal(request: Request, caller: TerminalCaller, id: string) {
  return readWorkspaceMemoryForTerminal(request, caller.route, (params) => (params.size === 0 ? {} : null),
    async (client, workspaceId) => {
      if (!REFERENCE.test(id)) return null;
      const log = await client.recommendationLog.findFirst({
        where: { id, workspaceId },
        select: {
          id: true, objectType: true, objectId: true, actionType: true, status: true, policyResult: true, score: true,
          urgencyScore: true, impactScore: true, confidenceScore: true, personalizationScore: true, policyFitScore: true,
          riskScore: true, supportingFactIds: true, blockerIds: true, commitmentIds: true, createdAt: true, updatedAt: true,
        },
      });
      if (!log) return null;
      const [facts, blockers, commitments] = [log.supportingFactIds, log.blockerIds, log.commitmentIds].map(storedReferences);
      const take = TERMINAL_MEMORY_PAGE_LIMIT + 1;
      const [factRows, blockerRows, commitmentRows] = await Promise.all([
        client.memoryFact.findMany({ where: { workspaceId, id: { in: facts!.slice(0, RELATED_CANDIDATES) } }, select: { id: true },
          orderBy: [{ importance: "desc" }, { updatedAt: "desc" }, { id: "desc" }], take }),
        client.blocker.findMany({ where: { workspaceId, id: { in: blockers!.slice(0, RELATED_CANDIDATES) } }, select: { id: true },
          orderBy: [{ severity: "desc" }, { id: "desc" }], take }),
        client.commitment.findMany({ where: { workspaceId, id: { in: commitments!.slice(0, RELATED_CANDIDATES) } }, select: { id: true },
          orderBy: [{ dueDate: "asc" }, { id: "desc" }], take }),
      ]);
      const lists = [factRows, blockerRows, commitmentRows];
      const refs = (rows: Array<{ id: string }>) => rows.slice(0, TERMINAL_MEMORY_PAGE_LIMIT).map((row) => row.id);
      return {
        recommendationRef: log.id, objectType: log.objectType, objectRef: log.objectId, actionType: log.actionType,
        status: log.status, policyResult: log.policyResult, score: log.score, urgencyScore: log.urgencyScore,
        impactScore: log.impactScore, confidenceScore: log.confidenceScore, personalizationScore: log.personalizationScore,
        policyFitScore: log.policyFitScore, riskScore: log.riskScore, createdAt: iso(log.createdAt), updatedAt: iso(log.updatedAt),
        supportingFactRefs: refs(factRows), blockerRefs: refs(blockerRows), commitmentRefs: refs(commitmentRows),
        truncated: lists.some((rows) => rows.length > TERMINAL_MEMORY_PAGE_LIMIT)
          || [facts!, blockers!, commitments!].some((list) => list.length > RELATED_CANDIDATES),
      };
    });
}
