import "server-only";

import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { DELTA_EVENT_TYPES, DELTA_OBJECT_ALIASES, DELTA_OBJECT_TYPES } from "./delta-event-types";

const unknownType = "unknown" as const;
const cursorSchema = z.object({
  v: z.literal(1),
  scope: z.string().length(64),
  at: z.string().datetime({ precision: 3 }),
  eventType: z.enum([...DELTA_EVENT_TYPES, unknownType]),
  objectType: z.enum([...DELTA_OBJECT_TYPES, unknownType]),
}).strict();

type Cursor = z.infer<typeof cursorSchema>;
type Page = { limit: number; after: Cursor | null };
type DeltaGroup = {
  createdAt: Date;
  eventType: Cursor["eventType"];
  objectType: Cursor["objectType"];
  count: bigint;
};

function workspaceFingerprint(workspaceId: string) {
  return createHash("sha256").update(workspaceId).digest("hex");
}

export function parseDeltaEventPage(workspaceId: string, limit: string | null, cursor: string | null): Page | null {
  const requested = limit === null ? 50 : Number(limit);
  const pageSize = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 100) : 50;
  if (cursor === null) return { limit: pageSize, after: null };
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) return null;
    const parsed = cursorSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!parsed.success || parsed.data.scope !== workspaceFingerprint(workspaceId)) return null;
    return { limit: pageSize, after: parsed.data };
  } catch {
    return null;
  }
}

const events = Prisma.join(DELTA_EVENT_TYPES);
const objects = Prisma.join(DELTA_OBJECT_TYPES);
const aliases = Prisma.join(Object.entries(DELTA_OBJECT_ALIASES).map(([from, to]) => Prisma.sql`WHEN ${from} THEN ${to}`), " ");

/** Caller must have the current workspace's insight management capability. */
export async function readDeltaEventPage(
  workspaceId: string,
  { limit, after }: Page,
  client: Pick<Prisma.TransactionClient, "$queryRaw"> = db,
) {
  const at = after ? new Date(after.at) : null;
  const boundary = after ? Prisma.sql`
    WHERE createdAt < ${at} OR (createdAt = ${at} AND
      (publicEventType > ${after.eventType} OR (publicEventType = ${after.eventType} AND publicObjectType > ${after.objectType})))
  ` : Prisma.empty;
  const rows = await client.$queryRaw<DeltaGroup[]>`
    WITH grouped AS (
      SELECT createdAt,
        CAST(CASE WHEN CAST(eventType AS BINARY) IN (${events}) THEN eventType ELSE ${unknownType} END
          AS CHAR CHARACTER SET ascii) COLLATE ascii_bin AS publicEventType,
        CAST(CASE WHEN CAST(objectType AS BINARY) IN (${objects}) THEN objectType
          ELSE CASE CAST(objectType AS BINARY) ${aliases} ELSE ${unknownType} END END
          AS CHAR CHARACTER SET ascii) COLLATE ascii_bin AS publicObjectType,
        COUNT(*) AS count
      FROM DeltaEvent
      WHERE workspaceId = ${workspaceId}
      GROUP BY createdAt, publicEventType, publicObjectType
    )
    SELECT createdAt, publicEventType AS eventType, publicObjectType AS objectType, count
    FROM grouped ${boundary}
    ORDER BY createdAt DESC, publicEventType, publicObjectType
    LIMIT ${limit + 1}
  `;
  const deltaEvents = rows.slice(0, limit).map(({ createdAt, eventType, objectType, count }) => ({
    eventType, objectType, createdAt: createdAt.toISOString(), count: Number(count),
  }));
  const last = deltaEvents.at(-1);
  const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({
    v: 1, scope: workspaceFingerprint(workspaceId), at: last.createdAt, eventType: last.eventType, objectType: last.objectType,
  } satisfies Cursor)).toString("base64url") : null;
  return { deltaEvents, nextCursor };
}
