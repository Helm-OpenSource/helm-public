import "server-only";

import { db } from "@/lib/db";

const exposedFields = { suggestionType: true, status: true, createdAt: true, updatedAt: true } as const;
const latest = [{ createdAt: "desc" }, { id: "desc" }] as const;
const strategyTypes = ["POLICY_MODE_CHANGE", "RISK_WEIGHT_CHANGE", "TIMING_WINDOW_CHANGE"];

export async function readTerminalSuggestions(workspaceId: string, kind: "skill" | "strategy") {
  const query = {
    where: { workspaceId, status: "OPEN" },
    select: exposedFields,
    orderBy: [...latest],
    take: 7,
  };
  const rows = kind === "skill" ? await db.skillSuggestion.findMany(query) : await db.strategySuggestion.findMany(query);
  const types = kind === "skill" ? ["NEW_SKILL_CANDIDATE"] : strategyTypes;
  if (rows.some((row) => row.status !== "OPEN" || !types.includes(row.suggestionType))) {
    throw new Error("Unknown open suggestion state.");
  }
  return { suggestions: rows.slice(0, 6), hasMore: rows.length > 6 };
}
