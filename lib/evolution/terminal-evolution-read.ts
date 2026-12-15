import "server-only";

import { db } from "@/lib/db";

const terminalPatternTypes = [
  "approval_pattern",
  "blocker_pattern",
  "communication_style_pattern",
  "contact_cooling_pattern",
  "followup_timing_pattern",
  "stalled_opportunity_pattern",
];

export function parseTerminalEvolutionLimit(query: URLSearchParams, defaultLimit: number) {
  const parameters = [...query];
  if (parameters.length === 0) return defaultLimit;
  const [name, value] = parameters[0];
  if (parameters.length !== 1 || name !== "limit" || !/^[1-9][0-9]?$/.test(value)) return null;
  const limit = Number(value);
  return limit <= 50 ? limit : null;
}

export function invalidTerminalEvolutionQuery() {
  return Response.json({ error: { code: "invalid_query" } }, {
    status: 400, headers: { "Cache-Control": "no-store" },
  });
}

export function readTerminalEvolutionPatterns(workspaceId: string, limit: number, userId?: string) {
  return db.patternFact.findMany({
    where: {
      workspaceId,
      status: "ACTIVE",
      patternType: { in: terminalPatternTypes },
      OR: [
        { scopeType: { in: ["WORKSPACE", "TEAM"] } },
        ...(userId ? [{ scopeType: "USER", scopeId: userId }] : []),
      ],
    },
    select: { patternType: true, scopeType: true, confidence: true, evidenceCount: true, lastDetectedAt: true },
    orderBy: [{ lastDetectedAt: "desc" }, { confidence: "desc" }, { id: "asc" }],
    take: limit,
  });
}
