import { WorkspaceServiceGovernanceError } from "@/lib/auth/service-governance";
import { CaioInitializationGateStoreError } from "@/lib/stage1-owner-loop/caio-initialization-gate-store.service";
import { CaioOperatingQuestionStoreError } from "@/lib/stage1-owner-loop/caio-operating-question-store.service";
import {
  DataAssetCatalogConflictError,
  DataAssetCatalogContractError,
  DataAssetCatalogTransitionError,
} from "@/lib/stage1-owner-loop/data-asset-catalog.service";
import {
  ObservationAuthorizationDeniedError,
  ObservationConflictError,
  ObservationContractError,
} from "@/lib/stage1-owner-loop/observation.service";

/**
 * Closed error codes for the CAIO OWNER operator entry points. Service messages and
 * reasons can carry internal detail, so callers only ever see a code and its fixed copy.
 * This module must not import lib/caio-governance (authority firewall): governance_rejected
 * is mapped by the controlled governance CLI (lib/caio-operator/governance-operator.ts). Nor may it
 * import the goal ledger write service, which only its controlled CLI may reach: the goal_ledger_*
 * codes are mapped in lib/caio-operator/goal-ledger-operator.ts.
 */
export const CAIO_OPERATOR_ERROR_CODES = [
  "not_owner",
  "input_invalid",
  "governance_rejected",
  "initialization_rejected",
  "catalog_rejected",
  "catalog_conflict",
  // Owner inventory confirmation: one closed code per refusal.
  "already_confirmed",
  "not_confirmed",
  "not_inventoried",
  "not_found",
  "version_conflict",
  "forbidden",
  "observation_rejected",
  "observation_denied",
  "observation_conflict",
  "g0_not_accepted",
  "selection_rejected",
  "selection_conflict",
  "goal_ledger_rejected",
  "goal_ledger_conflict",
  "unavailable",
] as const;

export type CaioOperatorErrorCode = (typeof CAIO_OPERATOR_ERROR_CODES)[number];

/** A precondition the entry point checks before calling the service; carries only a closed code. */
export class CaioOperatorPreconditionError extends Error {
  constructor(readonly code: "g0_not_accepted") {
    super(code);
    this.name = "CaioOperatorPreconditionError";
  }
}

// Retryable selection states: another CEO act moved the head or reused the key concurrently.
const SELECTION_CONFLICT_REASONS = new Set([
  "question_selection_concurrent_conflict",
  "selection_receipt_no_longer_current",
]);

export function mapCaioOperatorError(error: unknown): CaioOperatorErrorCode {
  if (error instanceof CaioInitializationGateStoreError) return "initialization_rejected";
  // Conflict before contract/transition: a conflict is retryable state, not an invalid request.
  if (error instanceof DataAssetCatalogConflictError) return "catalog_conflict";
  if (error instanceof DataAssetCatalogContractError || error instanceof DataAssetCatalogTransitionError) {
    return "catalog_rejected";
  }
  if (error instanceof ObservationConflictError) return "observation_conflict";
  if (error instanceof ObservationAuthorizationDeniedError) return "observation_denied";
  if (error instanceof ObservationContractError) return "observation_rejected";
  if (error instanceof CaioOperatorPreconditionError) return error.code;
  if (error instanceof CaioOperatingQuestionStoreError) {
    return error.reasons.some((reason) => SELECTION_CONFLICT_REASONS.has(reason)) ? "selection_conflict" : "selection_rejected";
  }
  return "unavailable";
}

const INVENTORY_CONFIRMATION_CODES: Readonly<Record<string, CaioOperatorErrorCode>> = {
  asset_already_confirmed: "already_confirmed",
  asset_not_confirmed: "not_confirmed",
  asset_not_inventoried: "not_inventoried",
  asset_not_found: "not_found",
  asset_version_conflict: "version_conflict",
  workspace_owner_required: "forbidden",
  workspace_policy_access_lost: "forbidden",
  signed_in_human_actor_required: "forbidden",
};

/**
 * Inventory confirmation, withdrawal and the read of its state report one closed code per
 * refusal instead of the catalog-wide ones. Anything else falls back to mapCaioOperatorError.
 */
export function mapInventoryConfirmationError(error: unknown): CaioOperatorErrorCode {
  if (error instanceof WorkspaceServiceGovernanceError) return "forbidden";
  if (error instanceof DataAssetCatalogConflictError || error instanceof DataAssetCatalogTransitionError) {
    const codes = new Set(error.reasons.map((reason) => INVENTORY_CONFIRMATION_CODES[reason]));
    const [code] = codes;
    if (codes.size === 1 && code) return code;
  }
  return mapCaioOperatorError(error);
}

/**
 * Observation program renewal: a policy-service refusal (for example an INVITED member) is a denial
 * like the in-transaction owner check, not an unavailable service.
 */
export function mapObservationRenewalError(error: unknown): CaioOperatorErrorCode {
  if (error instanceof WorkspaceServiceGovernanceError) return "observation_denied";
  return mapCaioOperatorError(error);
}

const MESSAGES: Readonly<Record<CaioOperatorErrorCode, { zh: string; en: string }>> = {
  not_owner: {
    zh: "仅工作区所有者可执行此操作。",
    en: "Only the workspace owner can perform this operation.",
  },
  input_invalid: {
    zh: "输入不完整或格式不正确，请检查后重试。",
    en: "The input is incomplete or malformed. Check it and try again.",
  },
  governance_rejected: {
    zh: "治理规则拒绝了此操作（身份绑定、授权任命或急停状态不满足）。",
    en: "Governance rules rejected this operation (binding, mandate, or stop state not satisfied).",
  },
  initialization_rejected: {
    zh: "初始化验收门拒绝了此操作（评估、受理条件或当前状态不满足）。",
    en: "The initialization gate rejected this operation (assessment, acceptance, or current state not satisfied).",
  },
  catalog_rejected: {
    zh: "数据资产目录拒绝了此操作（字段或阶段顺序不满足）。",
    en: "The data asset catalog rejected this operation (fields or stage order not satisfied).",
  },
  catalog_conflict: {
    zh: "数据资产目录已被其它操作更新，请刷新后重试。",
    en: "The data asset catalog changed concurrently. Refresh and try again.",
  },
  observation_rejected: {
    zh: "观察来源登记被拒绝（字段或约束不满足）。",
    en: "The observation registration was rejected (fields or constraints not satisfied).",
  },
  observation_denied: {
    zh: "观察授权不足，未登记。",
    en: "Observation authorization is insufficient; nothing was registered.",
  },
  observation_conflict: {
    zh: "已被其他操作更新，请重新读取。",
    en: "Another operation updated this record. Read it again.",
  },
  g0_not_accepted: {
    zh: "当前没有已受理的 G0 初始化验收，选题入口保持关闭。请先完成 G0 评估与 CEO 受理。",
    en: "There is no currently accepted G0 initialization gate, so question selection stays closed. Complete the G0 assessment and CEO acceptance first.",
  },
  selection_rejected: {
    zh: "经营问题选题被拒绝（问题组合、CEO 身份绑定或证据引用不满足）。",
    en: "The question selection was rejected (portfolio, CEO binding, or evidence references not satisfied).",
  },
  selection_conflict: {
    zh: "选题状态已被其它操作更新，请刷新后重试。",
    en: "The selection state changed concurrently. Refresh and try again.",
  },
  goal_ledger_rejected: {
    zh: "目标台账拒绝了此次写入（条目、文档、链或人员绑定的校验不满足），未写入任何内容。",
    en: "The goal ledger rejected this write (entry, document, chain, or role binding checks not satisfied); nothing was written.",
  },
  goal_ledger_conflict: {
    zh: "目标台账的链头已被其它写入更新，请重新读取链头后再试。",
    en: "The goal ledger head changed concurrently. Read the head again and retry.",
  },
  already_confirmed: {
    zh: "该资产已是确认状态，未重复写入。",
    en: "The asset is already confirmed; nothing was written.",
  },
  not_confirmed: {
    zh: "该资产当前不是确认状态，没有可撤回的确认。",
    en: "The asset is not confirmed; there is no confirmation to withdraw.",
  },
  not_inventoried: {
    zh: "该资产当前不是已盘点状态，不能确认。",
    en: "The asset is not in the inventoried state and cannot be confirmed.",
  },
  not_found: {
    zh: "本工作区没有这条资产。",
    en: "No such asset in this workspace.",
  },
  version_conflict: {
    zh: "资产版本已变化，请重新读取后再操作。",
    en: "The asset version changed. Read it again before retrying.",
  },
  forbidden: {
    zh: "只有在职的工作区所有者可执行此操作。",
    en: "Only an active workspace owner can perform this operation.",
  },
  unavailable: {
    zh: "暂时无法完成，请稍后重试。",
    en: "The operation is temporarily unavailable. Try again later.",
  },
};

export function caioOperatorErrorMessage(code: CaioOperatorErrorCode, english: boolean): string {
  return english ? MESSAGES[code].en : MESSAGES[code].zh;
}
