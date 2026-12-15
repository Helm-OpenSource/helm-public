import { WorkspaceRole } from "@prisma/client";
import { auditedBusinessActionRead, refuseBusinessActionRole, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { z } from "zod";
import { getCurrentWorkspace, getCurrentWorkspaceSession, requireCurrentUser } from "@/lib/auth/session";
import {
  isEnglishWorkspaceDefaultLocale,
  resolveApiValidationIssueMessage,
} from "@/lib/i18n/api-message-locale";
import {
  canManageWorkspaceRuntime,
  getRuntimeManagementDeniedMessage,
} from "@/lib/auth/capture-runtime-governance";
import {
  assertWorkspaceMeetingOwnership,
  assertWorkspaceRuntimeSessionOwnership,
  isWorkspaceOwnershipError,
} from "@/lib/auth/tenant-ownership";
import {
  getWorkspaceAssignableOwnerDeniedMessage,
  resolveWorkspaceAssignableOwnerId,
} from "@/lib/auth/workspace-data-governance";
import { createRuntimeProblemSpace, listProblemSpacesForWorkspace, listTerminalProblemSpaces } from "@/lib/helm-v2/runtime-upgrade";
import { serverErrorMessage } from "@/lib/http/server-error";

const createProblemSpaceSchema = z
  .object({
    sessionId: z.string().optional(),
    meetingId: z.string().optional(),
    title: z.string().min(1),
    summary: z.string().min(1),
    nextStep: z.string().min(1),
    ownerHint: z.string().optional(),
    assignedUserId: z.string().optional(),
    assignedUserName: z.string().optional(),
    evidenceRefs: z.array(z.string().min(1)).optional(),
    status: z.enum(["DETECTED", "SCOPED", "WATCHING", "WAITING_ON_SIGNAL", "WAITING_ON_AUTHORITY"]).optional(),
  })
  .refine((value) => Boolean(value.sessionId || value.meetingId), {
    message: "missingSessionOrMeeting",
    path: ["sessionId"],
  });

const reference = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const terminalQuery = z.object({
  meetingId: reference.optional(),
  cursor: reference.optional(),
}).strict();

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/problem-spaces:GET");
  if (caller.kind === "refused") return caller.response;
  const { searchParams } = new URL(request.url);
  if (caller.kind === "business_action") {
    if (caller.membership.role !== WorkspaceRole.OWNER && caller.membership.role !== WorkspaceRole.ADMIN) {
      return refuseBusinessActionRole(caller);
    }
    const query = terminalQuery.safeParse(Object.fromEntries(searchParams));
    if (!query.success || searchParams.size !== Object.keys(query.data).length) {
      return Response.json({ error: { code: "invalid_query" } }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    return auditedBusinessActionRead(caller, async () => {
      const page = await listTerminalProblemSpaces({ workspaceId: caller.workspace.id, ...query.data });
      for (const { problemRef } of page.problemSpaces) reference.parse(problemRef);
      return page;
    });
  }

  await requireCurrentUser();
  const workspace = await getCurrentWorkspace();
  const meetingId = searchParams.get("meetingId") ?? undefined;
  const data = await listProblemSpacesForWorkspace({
    workspaceId: workspace.id,
    meetingId,
  });

  return Response.json({ success: true, data });
}

export async function POST(request: Request) {
  const { user, membership, workspace } = await getCurrentWorkspaceSession();
  const english = isEnglishWorkspaceDefaultLocale(workspace.defaultLocale);
  const payload = createProblemSpaceSchema.safeParse(await request.json().catch(() => ({})));

  if (!payload.success) {
    return Response.json(
      {
        success: false,
        message: resolveApiValidationIssueMessage(workspace.defaultLocale, payload.error.issues[0]?.message),
      },
      { status: 400 },
    );
  }

  if (!canManageWorkspaceRuntime(membership.role)) {
    return Response.json({ success: false, message: getRuntimeManagementDeniedMessage(english) }, { status: 403 });
  }

  try {
    if (payload.data.sessionId) {
      await assertWorkspaceRuntimeSessionOwnership(workspace.id, payload.data.sessionId);
    }
    if (payload.data.meetingId) {
      await assertWorkspaceMeetingOwnership(workspace.id, payload.data.meetingId);
    }
    const assignedUserId = payload.data.assignedUserId
      ? await resolveWorkspaceAssignableOwnerId({
          workspaceId: workspace.id,
          requestedOwnerId: payload.data.assignedUserId,
          fallbackUserId: user.id,
        })
      : undefined;
    if (payload.data.assignedUserId && !assignedUserId) {
      return Response.json({ success: false, message: getWorkspaceAssignableOwnerDeniedMessage(english) }, { status: 400 });
    }

    const result = await createRuntimeProblemSpace({
      workspaceId: workspace.id,
      sessionId: payload.data.sessionId,
      meetingId: payload.data.meetingId,
      title: payload.data.title,
      summary: payload.data.summary,
      nextStep: payload.data.nextStep,
      ownerHint: payload.data.ownerHint,
      assignedUserId,
      assignedUserName: payload.data.assignedUserName,
      assignedByUserId: user.id,
      assignedByName: user.name,
      evidenceRefs: payload.data.evidenceRefs,
      status: payload.data.status,
    });

    return Response.json({ success: true, data: result });
  } catch (error) {
    return Response.json(
      { success: false, message: isWorkspaceOwnershipError(error) ? error.message : serverErrorMessage(error, "Problem-space creation failed") },
      { status: isWorkspaceOwnershipError(error) ? 404 : 500 },
    );
  }
}
