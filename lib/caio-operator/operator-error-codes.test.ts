import { describe, expect, it } from "vitest";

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

import { WorkspaceServiceGovernanceError } from "@/lib/auth/service-governance";

import {
  CAIO_OPERATOR_ERROR_CODES,
  CaioOperatorPreconditionError,
  caioOperatorErrorMessage,
  mapCaioOperatorError,
  mapInventoryConfirmationError,
  mapObservationRenewalError,
} from "./operator-error-codes";

describe("mapCaioOperatorError", () => {
  it.each([
    [new CaioInitializationGateStoreError("private gate detail"), "initialization_rejected"],
    [new DataAssetCatalogContractError(["private_reason"]), "catalog_rejected"],
    [new DataAssetCatalogTransitionError(["private_reason"]), "catalog_rejected"],
    [new DataAssetCatalogConflictError(["private_reason"]), "catalog_conflict"],
    [new ObservationContractError(["private_reason"]), "observation_rejected"],
    [new ObservationAuthorizationDeniedError(["private_reason"]), "observation_denied"],
    [new ObservationConflictError(["private_reason"]), "observation_conflict"],
    [new CaioOperatingQuestionStoreError("private detail", ["private_reason"]), "selection_rejected"],
    [new CaioOperatingQuestionStoreError("private detail", ["question_selection_concurrent_conflict"]), "selection_conflict"],
    [new CaioOperatorPreconditionError("g0_not_accepted"), "g0_not_accepted"],
    [new Error("private sql detail"), "unavailable"],
    ["not an error", "unavailable"],
    [null, "unavailable"],
  ] as const)("maps %s to %s", (error, code) => {
    expect(mapCaioOperatorError(error)).toBe(code);
  });

  it("has a zh and en message for every code that never echoes internals", () => {
    for (const code of CAIO_OPERATOR_ERROR_CODES) {
      for (const english of [false, true]) {
        const message = caioOperatorErrorMessage(code, english);
        expect(message).toMatch(/\S/);
        expect(message.toLowerCase()).not.toMatch(/private|sql|stack/);
      }
    }
  });
});

describe("mapInventoryConfirmationError", () => {
  it.each([
    [new DataAssetCatalogTransitionError(["asset_already_confirmed"]), "already_confirmed"],
    [new DataAssetCatalogTransitionError(["asset_not_confirmed"]), "not_confirmed"],
    [new DataAssetCatalogTransitionError(["asset_not_inventoried"]), "not_inventoried"],
    [new DataAssetCatalogTransitionError(["asset_not_found"]), "not_found"],
    [new DataAssetCatalogConflictError(["asset_version_conflict"]), "version_conflict"],
    [new DataAssetCatalogTransitionError(["workspace_owner_required"]), "forbidden"],
    [new DataAssetCatalogTransitionError(["workspace_policy_access_lost"]), "forbidden"],
    [new DataAssetCatalogTransitionError(["signed_in_human_actor_required"]), "forbidden"],
    [new WorkspaceServiceGovernanceError("private policy detail"), "forbidden"],
    // Anything without exactly one known reason keeps the catalog-wide codes.
    [new DataAssetCatalogContractError(["inventory_confirmation_reason_required"]), "catalog_rejected"],
    [new DataAssetCatalogTransitionError(["asset_not_found", "asset_not_confirmed"]), "catalog_rejected"],
    [new DataAssetCatalogTransitionError(["private_reason"]), "catalog_rejected"],
    [new DataAssetCatalogConflictError(["private_reason"]), "catalog_conflict"],
    [new Error("private sql detail"), "unavailable"],
  ] as const)("maps %s to %s", (error, code) => {
    expect(mapInventoryConfirmationError(error)).toBe(code);
  });
});

describe("mapObservationRenewalError", () => {
  it.each([
    [new WorkspaceServiceGovernanceError("private policy detail"), "observation_denied"],
    [new ObservationConflictError(["program_expiry_changed"]), "observation_conflict"],
    [new ObservationAuthorizationDeniedError(["program_expired"]), "observation_denied"],
    [new ObservationContractError(["renewal_expiry_too_far"]), "observation_rejected"],
    [new Error("private sql detail"), "unavailable"],
  ] as const)("maps %s to %s", (error, code) => {
    expect(mapObservationRenewalError(error)).toBe(code);
  });
});
