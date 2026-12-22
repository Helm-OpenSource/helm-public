import "server-only";

import { ObjectType, type Prisma } from "@prisma/client";
import type { BusinessActionRouteCaller } from "@/lib/ai-device/business-action-caller";
import { buildMemoryEntrySourceWhere } from "@/lib/memory/source-filter";
import {
  isTerminalReference,
  iso,
  objectInWorkspace,
  pageLimit,
  pageRules,
  parseTerminalQuery,
} from "@/lib/memory/terminal-memory-reads";
import { readWorkspaceMemoryForTerminal } from "@/lib/memory/terminal-references";

// The operator terminal's memory timeline: the website's sources and object
// scope, each row reduced to its type, reference, status and time. Rows come
// newest first; rows of one time follow the fixed type order below, and rows of
// one type and time the ID order of the database. Every source applies the
// whole page key, so a page never drops rows that share a time.

type TerminalCaller = Extract<BusinessActionRouteCaller, { kind: "business_action" }>;
type Client = Prisma.TransactionClient;
type Scope = { objectType: ScopeType; objectId: string } | null;
type ScopeType = typeof SCOPE_TYPES[number];
// Rows of a source that sort after the page key: strictly earlier, at the key's time or earlier, or (the key's own
// source) earlier or of the same time with a lower ID.
type Bound = { at: Date; kind: "before" | "notAfter" } | { at: Date; kind: "sameSource"; id: string };
type Row = { id: string; status: string; at: Date };
type Source = {
  type: string;
  token: string;
  anchor: (client: Client, workspaceId: string, id: string) => Promise<{ at: Date } | null>;
  // null: the source has no rows for this object type.
  read: (client: Client, workspaceId: string, scope: Scope, bound: Bound | null, take: number) => Promise<Row[]> | null;
};

const SCOPE_TYPES = [ObjectType.CONTACT, ObjectType.COMPANY, ObjectType.OPPORTUNITY, ObjectType.MEETING] as const;

function keyset<K extends "createdAt" | "startsAt" | "updatedAt">(column: K, bound: Bound | null) {
  type Where = Partial<Record<K, Date | { lt: Date } | { lte: Date }>> & { id?: { lt: string } };
  if (!bound) return [];
  if (bound.kind !== "sameSource") return [{ [column]: bound.kind === "before" ? { lt: bound.at } : { lte: bound.at } } as Where];
  return [{ OR: [{ [column]: { lt: bound.at } } as Where, { [column]: bound.at, id: { lt: bound.id } } as Where] }];
}

const order = <K extends string>(column: K) => [{ [column]: "desc" } as Record<K, "desc">, { id: "desc" as const }];
const related = (scope: Scope) => scope && {
  [ObjectType.CONTACT]: { relatedContactId: scope.objectId },
  [ObjectType.COMPANY]: { relatedCompanyId: scope.objectId },
  [ObjectType.OPPORTUNITY]: { relatedOpportunityId: scope.objectId },
  [ObjectType.MEETING]: { relatedMeetingId: scope.objectId },
}[scope.objectType];
// The website applies no object filter to actions and approvals of a company, or to email threads of a meeting,
// and so lists every such row of the workspace; the terminal lists none of them.
const actionScope = (scope: Scope) => !scope ? {} : scope.objectType === ObjectType.COMPANY ? null : {
  [ObjectType.CONTACT]: { contactId: scope.objectId },
  [ObjectType.OPPORTUNITY]: { opportunityId: scope.objectId },
  [ObjectType.MEETING]: { meetingId: scope.objectId },
}[scope.objectType];

const created = (row: { id: string; createdAt: Date }) => ({ at: row.createdAt });

const SOURCES: Source[] = [
  {
    type: "MEMORY_FACT", token: "fact",
    anchor: async (client, workspaceId, id) => {
      const row = await client.memoryFact.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => client.memoryFact.findMany({
      where: { workspaceId, ...(scope && { objectType: scope.objectType, objectId: scope.objectId }), AND: keyset("createdAt", bound) },
      select: { id: true, status: true, createdAt: true }, orderBy: order("createdAt"), take,
    }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.createdAt }))),
  },
  {
    type: "MEMORY_ENTRY", token: "entry",
    anchor: async (client, workspaceId, id) => {
      const row = await client.memoryEntry.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => client.memoryEntry.findMany({
      where: {
        workspaceId, deletedAt: null, ...buildMemoryEntrySourceWhere(null),
        ...(scope && {
          [ObjectType.CONTACT]: { contactId: scope.objectId },
          [ObjectType.COMPANY]: { companyId: scope.objectId },
          [ObjectType.OPPORTUNITY]: { opportunityId: scope.objectId },
          [ObjectType.MEETING]: { meetingId: scope.objectId },
        }[scope.objectType]),
        AND: keyset("createdAt", bound),
      },
      select: { id: true, memoryType: true, createdAt: true }, orderBy: order("createdAt"), take,
    }).then((rows) => rows.map((row) => ({ id: row.id, status: row.memoryType, at: row.createdAt }))),
  },
  {
    type: "MEMORY_CORRECTION", token: "correction",
    anchor: async (client, workspaceId, id) => {
      const row = await client.memoryCorrection.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => client.memoryCorrection.findMany({
      where: {
        workspaceId, ...(scope && { memoryFact: { objectType: scope.objectType, objectId: scope.objectId } }),
        AND: keyset("createdAt", bound),
      },
      select: { id: true, correctionType: true, createdAt: true }, orderBy: order("createdAt"), take,
    }).then((rows) => rows.map((row) => ({ id: row.id, status: row.correctionType, at: row.createdAt }))),
  },
  {
    type: "MEETING", token: "meeting",
    anchor: async (client, workspaceId, id) => {
      const row = await client.meeting.findFirst({ where: { id, workspaceId }, select: { id: true, startsAt: true } });
      return row && { at: row.startsAt };
    },
    read: (client, workspaceId, scope, bound, take) => client.meeting.findMany({
      where: {
        workspaceId,
        ...(scope && {
          [ObjectType.CONTACT]: { contacts: { some: { id: scope.objectId } } },
          [ObjectType.COMPANY]: { companyId: scope.objectId },
          [ObjectType.OPPORTUNITY]: { opportunityId: scope.objectId },
          [ObjectType.MEETING]: { id: scope.objectId },
        }[scope.objectType]),
        AND: keyset("startsAt", bound),
      },
      select: { id: true, status: true, startsAt: true }, orderBy: order("startsAt"), take,
    }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.startsAt }))),
  },
  {
    type: "EMAIL_THREAD", token: "thread",
    anchor: async (client, workspaceId, id) => {
      const row = await client.emailThread.findFirst({ where: { id, workspaceId }, select: { id: true, updatedAt: true } });
      return row && { at: row.updatedAt };
    },
    read: (client, workspaceId, scope, bound, take) => {
      if (scope?.objectType === ObjectType.MEETING) return null;
      return client.emailThread.findMany({
        where: {
          workspaceId,
          ...(scope && {
            [ObjectType.CONTACT]: { contactId: scope.objectId },
            [ObjectType.COMPANY]: { companyId: scope.objectId },
            [ObjectType.OPPORTUNITY]: { opportunityId: scope.objectId },
          }[scope.objectType as Exclude<ScopeType, "MEETING">]),
          AND: keyset("updatedAt", bound),
        },
        select: { id: true, status: true, updatedAt: true }, orderBy: order("updatedAt"), take,
      }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.updatedAt })));
    },
  },
  {
    type: "COMMITMENT", token: "commitment",
    anchor: async (client, workspaceId, id) => {
      const row = await client.commitment.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => client.commitment.findMany({
      where: { workspaceId, ...related(scope), AND: keyset("createdAt", bound) },
      select: { id: true, status: true, createdAt: true }, orderBy: order("createdAt"), take,
    }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.createdAt }))),
  },
  {
    type: "BLOCKER", token: "blocker",
    anchor: async (client, workspaceId, id) => {
      const row = await client.blocker.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => client.blocker.findMany({
      where: { workspaceId, ...related(scope), AND: keyset("createdAt", bound) },
      select: { id: true, status: true, createdAt: true }, orderBy: order("createdAt"), take,
    }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.createdAt }))),
  },
  {
    type: "APPROVAL", token: "approval",
    anchor: async (client, workspaceId, id) => {
      const row = await client.approvalTask.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => {
      const actionItem = actionScope(scope);
      if (actionItem === null) return null;
      return client.approvalTask.findMany({
        where: { workspaceId, ...(scope && { actionItem }), AND: keyset("createdAt", bound) },
        select: { id: true, status: true, createdAt: true }, orderBy: order("createdAt"), take,
      }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.createdAt })));
    },
  },
  {
    type: "ACTION", token: "action",
    anchor: async (client, workspaceId, id) => {
      const row = await client.actionItem.findFirst({ where: { id, workspaceId }, select: { id: true, createdAt: true } });
      return row && created(row);
    },
    read: (client, workspaceId, scope, bound, take) => {
      const where = actionScope(scope);
      if (where === null) return null;
      return client.actionItem.findMany({
        where: { workspaceId, ...where, AND: keyset("createdAt", bound) },
        select: { id: true, status: true, createdAt: true }, orderBy: order("createdAt"), take,
      }).then((rows) => rows.map((row) => ({ id: row.id, status: row.status, at: row.createdAt })));
    },
  },
];

const CURSOR = new RegExp(`^(${SOURCES.map((source) => source.token).join("|")})\\.([A-Za-z0-9_-]{1,191})$`, "u");
const timelineRules = {
  ...pageRules,
  cursor: (value: string) => CURSOR.test(value),
  objectType: (value: string) => (SCOPE_TYPES as readonly string[]).includes(value),
  objectId: isTerminalReference,
};

/** The timeline's rows newest first, with the object scope optional but whole: both of objectType and objectId, or neither. */
export function readMemoryTimelineForTerminal(request: Request, caller: TerminalCaller) {
  return readWorkspaceMemoryForTerminal(request, caller.route, (params) => {
    const query = parseTerminalQuery(params, timelineRules);
    if (!query || (query.objectType === undefined) !== (query.objectId === undefined)) return null;
    const scope = query.objectType ? { objectType: query.objectType as ScopeType, objectId: query.objectId! } : null;
    return { scope, cursor: query.cursor ? CURSOR.exec(query.cursor)! : null, limit: pageLimit(query) };
  }, async (client, workspaceId, { scope, cursor, limit }) => {
    if (scope && !await objectInWorkspace(client, workspaceId, scope.objectType, scope.objectId)) return null;
    const anchorRank = cursor ? SOURCES.findIndex((source) => source.token === cursor[1]) : -1;
    const anchor = cursor ? await SOURCES[anchorRank]!.anchor(client, workspaceId, cursor[2]!) : null;
    if (cursor && !anchor) return null;
    const lists = await Promise.all(SOURCES.map((source, rank) => {
      const bound: Bound | null = !anchor ? null
        : rank === anchorRank ? { at: anchor.at, kind: "sameSource", id: cursor![2]! }
          : { at: anchor.at, kind: rank < anchorRank ? "before" : "notAfter" };
      return (source.read(client, workspaceId, scope, bound, limit + 1) ?? Promise.resolve([]))
        .then((rows) => rows.map((row) => ({ ...row, rank })));
    }));
    // Stable: rows of one source and time keep the database's order.
    const rows = lists.flat().sort((left, right) => right.at.getTime() - left.at.getTime() || left.rank - right.rank).slice(0, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      rows: page.map((row) => ({ type: SOURCES[row.rank]!.type, ref: row.id, status: row.status, occurredAt: iso(row.at) })),
      nextCursor: rows.length > limit && last ? `${SOURCES[last.rank]!.token}.${last.id}` : null,
    };
  });
}
