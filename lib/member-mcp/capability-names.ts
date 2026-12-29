import "server-only";

import type { Workspace } from "@prisma/client";
import { db } from "@/lib/db";
import {
  getRegisteredBusinessCapabilityDescription,
  readRegisteredBusinessCapabilityLabel,
  type BusinessCapabilityLabelMember,
} from "@/lib/extensions/registry-contract";
import { BUSINESS_CAPABILITY_LABELS, SHARED_CAPABILITY_LABELS, type CapabilityDisplay } from "./capability-catalog";

function coreLabel(id: string): string | undefined {
  if (Object.hasOwn(BUSINESS_CAPABILITY_LABELS, id)) return BUSINESS_CAPABILITY_LABELS[id];
  return Object.hasOwn(SHARED_CAPABILITY_LABELS, id)
    ? SHARED_CAPABILITY_LABELS[id as keyof typeof SHARED_CAPABILITY_LABELS] : undefined;
}

/**
 * Names and descriptions this viewer may read, keyed by capability ID. Display text only: it neither offers nor
 * grants a capability. An ID with no registered name is absent, and the page must say so instead of guessing one.
 */
export async function describeCapabilities(
  member: BusinessCapabilityLabelMember,
  workspace: Readonly<Pick<Workspace, "id" | "status">>,
  capabilityIds: Iterable<string>,
): Promise<Record<string, CapabilityDisplay>> {
  const entries = await Promise.all([...new Set(capabilityIds)].map(async (id): Promise<Array<[string, CapabilityDisplay]>> => {
    const label = coreLabel(id) ?? await readRegisteredBusinessCapabilityLabel(member, workspace, id);
    if (label === undefined) return [];
    const description = getRegisteredBusinessCapabilityDescription(id);
    return [[id, description === undefined ? { label } : { label, description }]];
  }));
  return Object.fromEntries(entries.flat());
}

/** For a page that holds only the ids of its session, not the membership row. */
export async function describeCapabilityForUser(workspaceId: string, userId: string, capabilityId: string) {
  const member = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { id: true, workspaceId: true, userId: true, role: true, status: true, accessScope: true,
      workspace: { select: { id: true, status: true } } },
  });
  return member ? (await describeCapabilities(member, member.workspace, [capabilityId]))[capabilityId] : undefined;
}
