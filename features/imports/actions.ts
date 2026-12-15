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
import { getCurrentWorkspaceSession, getSessionId } from "@/lib/auth/session";
import { previewCsvImport, runCsvImport, type ImportResult, type ImportType } from "@/lib/imports";
import {
  contactCsvBrowserBinding, ContactCsvError, importContactCsv, previewContactCsvForBrowser, readContactCsvResult,
  type ContactCsvResult,
} from "@/lib/imports/contact-csv.service";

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

const durableContactImportsEnabled = () => process.env.HELM_CONTACT_CSV_WEB_IMPORT === "1";

function webResult(receipt: ContactCsvResult, english: boolean): ImportResult {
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
  return {
    importedCount: receipt.created + receipt.updated, failedCount: receipt.failed, errors,
    stats: {
      createdCount: receipt.created, updatedCount: receipt.updated,
      autoCreatedCompanies: withCompany.filter(row => row.company === "created").length,
      linkedCompanies: withCompany.filter(row => row.company !== null).length,
      linkedContacts: 0, linkedOpportunities: 0, generatedMeetingActions: 0, hydratedMeetings: 0,
    },
  };
}

export async function contactCsvBrowserStateAction(operationKey?: string, locale?: (typeof supportedUiLocales)[number]) {
  if (!durableContactImportsEnabled()) return { ok: true, enabled: false } as const;
  try {
    const { actor, scope } = await contactCsvBrowserBinding(await getSessionId());
    if (!operationKey) return { ok: true, enabled: true, scope, state: null, result: null } as const;
    try {
      const receipt = await readContactCsvResult(actor, operationKey);
      return {
        ok: true, enabled: true, scope, state: receipt.state,
        result: receipt.state === "in_progress" ? null : webResult(receipt, resolveUiLocale(locale) === "en-US"),
      } as const;
    } catch (error) {
      if (!(error instanceof ContactCsvError) || error.code !== "not_found") throw error;
      return { ok: true, enabled: true, scope, state: null, result: null } as const;
    }
  } catch (error) {
    if (!(error instanceof ContactCsvError)) throw error;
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

  if (parsed.data.type === "contacts" && durableContactImportsEnabled()) {
    try {
      return { ok: true, preview: await previewContactCsvForBrowser(await getSessionId(), parsed.data, english) };
    } catch (error) {
      if (!(error instanceof ContactCsvError)) throw error;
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

  const durableContacts = parsed.data.type === "contacts" && durableContactImportsEnabled();
  if (!durableContacts && parsed.data.expectedScope) {
    return { ok: false, error: english ? "Contact CSV import is unavailable" : "联系人 CSV 导入暂不可用" };
  }
  let result: ImportResult;
  if (durableContacts) {
    try {
      const { expectedHash, expectedScope, operationKey } = parsed.data;
      const { actor, scope } = await contactCsvBrowserBinding(session.authSessionId);
      const newKey = operationKey && /^contact-csv:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationKey);
      // Reopening an older unfinished browser import keeps the reference already written to its job.
      const legacyKey = operationKey === `contact-csv:${expectedHash}`;
      if (scope !== expectedScope || !expectedHash || !operationKey || (!newKey && !legacyKey)) {
        throw new ContactCsvError("operation_conflict");
      }
      const receipt = await importContactCsv(actor, { ...parsed.data, operationKey, expectedHash });
      if (receipt.state === "in_progress") {
        return { ok: false, error: english ? "Import is still processing. Retry this same import." : "导入仍在进行，请用同一文件重试。" };
      }
      result = webResult(receipt, english);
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
