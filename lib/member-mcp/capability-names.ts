import "server-only";

import type { Workspace } from "@prisma/client";
import { db } from "@/lib/db";
import {
  readRegisteredBusinessCapabilityDisplay,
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
 * grants a capability. An ID is absent when it has no registered name or this viewer may not read it. Core's own
 * names are shown to every viewer; a pack's description of them follows the same viewer checks as a pack's name.
 */
export async function describeCapabilities(
  member: BusinessCapabilityLabelMember,
  workspace: Readonly<Pick<Workspace, "id" | "status">>,
  capabilityIds: Iterable<string>,
): Promise<Record<string, CapabilityDisplay>> {
  const entries = await Promise.all([...new Set(capabilityIds)].map(async (id): Promise<Array<[string, CapabilityDisplay]>> => {
    const { label: packLabel, description } = await readRegisteredBusinessCapabilityDisplay(member, workspace, id);
    const label = coreLabel(id) ?? packLabel;
    if (label === undefined) return [];
    return [[id, description === undefined ? { label } : { label, description }]];
  }));
  return Object.fromEntries(entries.flat());
}

const LOOKUP_TIMEOUT_MS = 1000;

/**
 * For a page that holds only the ids of its session, not the membership row. The name is optional there, so a failed
 * or slow lookup answers undefined and never breaks or holds up the page.
 */
export async function describeCapabilityForUser(workspaceId: string, userId: string, capabilityId: string) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readCapabilityForUser(workspaceId, userId, capabilityId),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("capability_name_lookup_timeout")), LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    console.warn("capability_name_lookup_failed");
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

async function readCapabilityForUser(workspaceId: string, userId: string, capabilityId: string) {
  const member = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { id: true, workspaceId: true, userId: true, role: true, status: true, accessScope: true,
      workspace: { select: { id: true, status: true } } },
  });
  return member ? (await describeCapabilities(member, member.workspace, [capabilityId]))[capabilityId] : undefined;
}
