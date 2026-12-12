import { ProblemSpaceStatus } from "@prisma/client";
import { z } from "zod";
import type { HelmV21CoordinationOutcome } from "./contracts";

const projectionSchema = z.strictObject({
  version: z.literal(1),
  source: z.enum(["problem_space_creation", "meeting_review", "dri_assignment", "explicit_generation"]),
  problemStatusAtGeneration: z.enum(ProblemSpaceStatus),
  coordinationOutcome: z.enum(["action_ready", "review_needed", "waiting_on_signal", "waiting_on_authority", "capability_gap"]),
  sourceProblemUpdatedAt: z.iso.datetime({ precision: 3 }),
  generatedAt: z.iso.datetime({ precision: 3 }),
});

type Projection = z.infer<typeof projectionSchema>;

export function buildProblemSpaceBriefProjection(
  problem: { status: ProblemSpaceStatus; updatedAt: Date },
  coordinationOutcome: HelmV21CoordinationOutcome,
  source: Projection["source"],
  generatedAt: Date,
): Projection {
  return {
    version: 1,
    source,
    problemStatusAtGeneration: problem.status,
    coordinationOutcome,
    sourceProblemUpdatedAt: problem.updatedAt.toISOString(),
    generatedAt: generatedAt.toISOString(),
  };
}

export function readProblemSpaceBriefProjection(stored: string | null, briefUpdatedAt: Date): Projection | null {
  if (stored === null) return null;
  try {
    const parsed = projectionSchema.safeParse(JSON.parse(stored));
    return parsed.success && parsed.data.generatedAt === briefUpdatedAt.toISOString() ? parsed.data : null;
  } catch {
    return null;
  }
}
