"use server";

import { ActorType, UsageType } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import {
  canManageWorkspaceImports,
  getImportManagementDeniedMessage,
} from "@/lib/auth/import-governance";
import { ensureWorkspaceProcessingAllowed, recordUsageLedgerEntry } from "@/lib/billing/foundation";
import { resolveUiLocale, supportedUiLocales } from "@/lib/i18n/config";
import { getCurrentWorkspaceSession, getSessionId } from "@/lib/auth/session";
import { SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { resolveTrustedPublicOrigin } from "@/lib/auth/trusted-public-origin";
import { requiresDedicatedMeetingImport } from "@/lib/imports/dedicated-meeting-import";
import { previewCsvImport, runCsvImport, type ImportResult, type ImportType } from "@/lib/imports";
import {
  importWorkspaceCsv, isWorkspaceCsvBrowserReference, isWorkspaceCsvType, previewWorkspaceCsvForBrowser, runMeetingCsvImport,
  readMeetingCsvImportResult, readWorkspaceCsvResult, workspaceCsvBrowserBinding, workspaceCsvEnabled, WorkspaceCsvError,
  type DurableCsvType, type MeetingCsvImportReceipt, type WorkspaceCsvResult,
} from "@/lib/imports/workspace-csv.service";

const previewSchema = z.object({
  type: z.enum(["contacts", "opportunities", "meetings"]),
  csvText: z.string().min(1),
  mapping: z.record(z.string(), z.string()).optional(),
  locale: z.enum(supportedUiLocales).optional(),
});

const importSchema = z.object({
  type: z.enum(["contacts", "opportunities", "meetings"]),
  csvText: z.string().min(1),
  mapping: z.record(z.string(), z.string()),
  operationKey: z.string().optional(),
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedScope: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

function webResult(receipt: WorkspaceCsvResult, english: boolean): ImportResult {
  const errors = receipt.rows.flatMap(row => row.status === "failed" ? [{
    rowNumber: row.rowNumber,
    message: {
      missing_name: english ? "Contact name is required" : "缺少联系人姓名",
      value_too_long: english ? "A contact field is too long" : "联系人字段过长",
      owner_unavailable: english ? "Owner is unavailable or ambiguous" : "负责人无效或有多条匹配",
      company_ambiguous: english ? "More than one company matches" : "有多家公司匹配",
      contact_unavailable: english ? "Contact is archived, merged or ambiguous" : "联系人已归档、合并或有多条匹配",
      row_failed: english ? "This row could not be imported" : "这一行暂时无法导入",
      missing_title: english ? "Opportunity title is required" : "缺少商机标题",
      invalid_type: english ? "Opportunity type is invalid" : "商机类型无效",
      invalid_stage: english ? "Opportunity stage is invalid" : "商机阶段无效",
      invalid_due_date: english ? "Due date is invalid" : "截止日期无效",
      invalid_priority: english ? "Priority is invalid" : "优先级无效",
    }[row.error],
  }] : []);
  const withCompany = receipt.rows.filter(row => "company" in row);
  return {
    importedCount: receipt.created + receipt.updated, failedCount: receipt.failed, errors,
    stats: {
      createdCount: receipt.created, updatedCount: receipt.updated,
      autoCreatedCompanies: withCompany.filter(row => row.company === "created").length,
      linkedCompanies: withCompany.filter(row => row.company !== null).length,
      linkedContacts: withCompany.filter(row => row.contactLinked === true).length, linkedOpportunities: 0, generatedMeetingActions: 0, hydratedMeetings: 0,
    },
  };
}

type MeetingCsvWebResult = Omit<ImportResult, "stats"> & {
  stats: Pick<ImportResult["stats"], "createdCount" | "updatedCount" | "hydratedMeetings">;
};

export type CsvWebResult = ImportResult | MeetingCsvWebResult;

function webMeetingResult(receipt: MeetingCsvImportReceipt, english: boolean): MeetingCsvWebResult {
  const messages = {
    missing_title: ["Meeting title is required", "缺少会议标题"],
    invalid_date: ["Meeting date is invalid", "会议日期无效"],
    missing_notes: ["Meeting notes are required", "缺少会议纪要"],
    value_too_long: ["A meeting field is too long", "会议字段过长"],
    owner_unavailable: ["Owner is unavailable or ambiguous", "负责人无效或有多条匹配"],
    contact_unavailable: ["Contact is unavailable or ambiguous", "联系人无效或有多条匹配"],
    company_ambiguous: ["More than one company matches", "有多家公司匹配"],
    company_unavailable: ["Company is unavailable", "公司不可用"],
    opportunity_unavailable: ["Opportunity is unavailable or ambiguous", "商机无效或有多条匹配"],
    association_conflict: ["Company and opportunity do not match", "公司与商机不匹配"],
    row_failed: ["This row could not be imported", "这一行暂时无法导入"],
  } as const;
  return {
    importedCount: receipt.created, failedCount: receipt.failed,
    errors: receipt.rows.flatMap(row => row.status === "failed"
      ? [{ rowNumber: row.rowNumber, message: messages[row.error][english ? 0 : 1] }] : []),
    stats: { createdCount: receipt.created, updatedCount: 0, hydratedMeetings: receipt.created },
  };
}

export async function contactCsvBrowserStateAction(operationKey?: string, locale?: (typeof supportedUiLocales)[number]) {
  return workspaceCsvBrowserStateAction("contacts", operationKey, locale);
}

export async function workspaceCsvBrowserStateAction(type: DurableCsvType, operationKey?: string, locale?: (typeof supportedUiLocales)[number]) {
  if (type !== "meetings" && !isWorkspaceCsvType(type)) return { ok: false } as const;
  if (!workspaceCsvEnabled(type)) return { ok: true, enabled: false } as const;
  try {
    const { actor, scope } = await workspaceCsvBrowserBinding(type, await getSessionId());
    if (!operationKey) return { ok: true, enabled: true, scope, state: null, result: null } as const;
    try {
      if (type === "meetings") {
        const meetingReceipt = await readMeetingCsvImportResult(actor, operationKey);
        return {
          ok: true, enabled: true, scope, state: meetingReceipt.state, meetingReceipt,
          result: meetingReceipt.state === "in_progress" ? null : webMeetingResult(meetingReceipt, resolveUiLocale(locale) === "en-US"),
        } as const;
      }
      const receipt = await readWorkspaceCsvResult(actor, type, operationKey);
      return {
        ok: true, enabled: true, scope, state: receipt.state,
        result: receipt.state === "in_progress" ? null : webResult(receipt, resolveUiLocale(locale) === "en-US"),
      } as const;
    } catch (error) {
      if (!(error instanceof WorkspaceCsvError) || error.code !== "not_found") throw error;
      return { ok: true, enabled: true, scope, state: null, result: null } as const;
    }
  } catch (error) {
    if (!(error instanceof WorkspaceCsvError)) throw error;
    return { ok: false } as const;
  }
}

export async function previewCsvImportAction(input: z.infer<typeof previewSchema>) {
  const english = resolveUiLocale(input.locale) === "en-US";
  const parsed = previewSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please upload a CSV file before previewing" : "请先上传 CSV 文件",
    };
  }

  if (workspaceCsvEnabled(parsed.data.type)) {
    try {
      return { ok: true, preview: await previewWorkspaceCsvForBrowser(parsed.data.type, await getSessionId(), parsed.data, english) };
    } catch (error) {
      if (!(error instanceof WorkspaceCsvError)) throw error;
      return {
        ok: false,
        error: error.code === "forbidden" ? getImportManagementDeniedMessage(english)
          : english ? "Check the CSV headers, quotes and number of rows" : "请检查 CSV 的表头、引号和行数",
      };
    }
  }

  const preview = previewCsvImport({
    type: parsed.data.type as ImportType,
    csvText: parsed.data.csvText,
    mapping: parsed.data.mapping,
  });

  return {
    ok: true,
    preview,
  };
}

export async function runCsvImportAction(input: z.infer<typeof importSchema>): Promise<
  { ok: false; error: string; meetingReceipt?: MeetingCsvImportReceipt }
  | { ok: true; result: CsvWebResult; meetingReceipt?: MeetingCsvImportReceipt }
> {
  const session = await getCurrentWorkspaceSession();
  const user = session.user;
  const workspace = session.workspace;
  const english = workspace.defaultLocale === "en-US";

  if (!canManageWorkspaceImports(session.membership.role)) {
    return {
      ok: false,
      error: getImportManagementDeniedMessage(english),
    };
  }

  const parsed = importSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please upload a CSV file before importing" : "请先上传 CSV 文件",
    };
  }

  const type = parsed.data.type;
  const durableType = workspaceCsvEnabled(type) ? type : null;
  if (!durableType && (parsed.data.expectedScope || (type === "meetings" && requiresDedicatedMeetingImport()))) {
    return { ok: false, error: english ? "CSV import is unavailable" : "CSV 导入暂不可用" };
  }
  let result: CsvWebResult;
  let meetingReceipt: MeetingCsvImportReceipt | undefined;
  if (durableType) {
    try {
      const { expectedHash, expectedScope, operationKey } = parsed.data;
      const { actor, scope } = await workspaceCsvBrowserBinding(durableType, session.authSessionId);
      if (scope !== expectedScope || !expectedHash || !operationKey || !isWorkspaceCsvBrowserReference(durableType, operationKey, expectedHash)) {
        throw new WorkspaceCsvError("operation_conflict");
      }
      const submission = { ...parsed.data, operationKey, expectedHash };
      if (durableType === "meetings") {
        let request: Request | undefined;
        if (requiresDedicatedMeetingImport()) {
          const [incoming, cookieStore] = await Promise.all([headers(), cookies()]);
          const holder = cookieStore.get(SESSION_ID_COOKIE)?.value;
          const origin = resolveTrustedPublicOrigin(process.env);
          if (!holder || incoming.has("authorization") || incoming.get("origin") !== origin ||
              incoming.get("sec-fetch-site") !== "same-origin") throw new WorkspaceCsvError("not_found");
          request = new Request(new URL("/api/imports/csv/meetings", origin), {
            method: "POST", headers: { "Content-Type": "application/json", Origin: origin,
              "Sec-Fetch-Site": "same-origin", Cookie: SESSION_ID_COOKIE + "=" + holder },
            body: JSON.stringify({ csvText: submission.csvText, mapping: submission.mapping, expectedScope, expectedHash, operationKey }),
          });
        }
        meetingReceipt = await runMeetingCsvImport(actor, submission, request);
        if (meetingReceipt.state === "in_progress") return {
          ok: false, meetingReceipt,
          error: english ? "Import is still processing. Retry this same import." : "导入仍在进行，请用同一文件重试。",
        };
        result = webMeetingResult(meetingReceipt, english);
      } else {
        const receipt = await importWorkspaceCsv(actor, durableType, submission);
        if (receipt.state === "in_progress") {
          return { ok: false, error: english ? "Import is still processing. Retry this same import." : "导入仍在进行，请用同一文件重试。" };
        }
        result = webResult(receipt, english);
      }
    } catch (error) {
      if (!(error instanceof WorkspaceCsvError)) throw error;
      if (error.code === "temporarily_unavailable") {
        return { ok: false, error: english ? "Import result unavailable. Reload to check this operation." : "暂未收到导入结局，可重新加载查询原操作。" };
      }
      return { ok: false, error: english ? "CSV import refused" : "CSV 导入已拒绝" };
    }
  } else {
    await ensureWorkspaceProcessingAllowed({ workspaceId: workspace.id, english, operation: "CSV_IMPORT_RUN" });
    result = await runCsvImport({
      ...parsed.data, workspaceId: workspace.id, userId: user.id, actorName: user.name, actorType: ActorType.USER, english,
    });
  }

  revalidatePath("/imports");
  revalidatePath("/opportunities");
  revalidatePath("/memory");
  revalidatePath("/dashboard");
  revalidatePath("/search");
  if (meetingReceipt) revalidatePath("/meetings");
  if (!durableType) await recordUsageLedgerEntry({
    workspaceId: workspace.id,
    userId: user.id,
    usageType: UsageType.CRM_IMPORT,
    sourcePage: "/imports",
    metadata: {
      importType: parsed.data.type,
      channel: "csv",
    },
  });

  return {
    ok: true,
    result,
    ...(meetingReceipt && { meetingReceipt }),
  };
}
