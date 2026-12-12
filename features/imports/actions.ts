"use server";

import { ActorType, UsageType } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  canManageWorkspaceImports,
  getImportManagementDeniedMessage,
} from "@/lib/auth/import-governance";
import { ensureWorkspaceProcessingAllowed, recordUsageLedgerEntry } from "@/lib/billing/foundation";
import { resolveUiLocale, supportedUiLocales } from "@/lib/i18n/config";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { previewCsvImport, runCsvImport, type ImportResult, type ImportType } from "@/lib/imports";
import { ContactCsvError, importContactCsv } from "@/lib/imports/contact-csv.service";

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
});

export async function previewCsvImportAction(input: z.infer<typeof previewSchema>) {
  const english = resolveUiLocale(input.locale) === "en-US";
  const parsed = previewSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: english ? "Please upload a CSV file before previewing" : "请先上传 CSV 文件",
    };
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

export async function runCsvImportAction(input: z.infer<typeof importSchema>) {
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

  const durableContacts = parsed.data.type === "contacts" && process.env.HELM_CONTACT_CSV_WEB_IMPORT === "1";
  let result: ImportResult;
  if (durableContacts) {
    try {
      const receipt = await importContactCsv({
        channel: "browser", sessionId: session.authSessionId, workspaceId: workspace.id, userId: user.id,
      }, { ...parsed.data, operationKey: parsed.data.operationKey ?? "" });
      if (receipt.state === "in_progress") {
        return { ok: false, error: english ? "Import is still processing. Retry this same import." : "导入仍在进行，请用同一文件重试。" };
      }
      const errors = receipt.rows.flatMap(row => row.status === "failed" ? [{
        rowNumber: row.rowNumber,
        message: {
          missing_name: english ? "Contact name is required" : "缺少联系人姓名",
          value_too_long: english ? "A contact field is too long" : "联系人字段过长",
          owner_unavailable: english ? "Owner is unavailable or ambiguous" : "负责人无效或有多条匹配",
          company_ambiguous: english ? "More than one company matches" : "有多家公司匹配",
          contact_unavailable: english ? "Contact is archived, merged or ambiguous" : "联系人已归档、合并或有多条匹配",
          row_failed: english ? "This row could not be imported" : "这一行暂时无法导入",
        }[row.error],
      }] : []);
      const withCompany = receipt.rows.filter(row => row.status === "created" || row.status === "updated");
      result = {
        importedCount: receipt.created + receipt.updated, failedCount: receipt.failed, errors,
        stats: {
          createdCount: receipt.created, updatedCount: receipt.updated,
          autoCreatedCompanies: withCompany.filter(row => row.company === "created").length,
          linkedCompanies: withCompany.filter(row => row.company !== null).length,
          linkedContacts: 0, linkedOpportunities: 0, generatedMeetingActions: 0, hydratedMeetings: 0,
        },
      };
    } catch (error) {
      if (!(error instanceof ContactCsvError)) throw error;
      return { ok: false, error: english ? "Contact CSV import refused" : "联系人 CSV 导入已拒绝" };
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
  if (!durableContacts) await recordUsageLedgerEntry({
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
  };
}
