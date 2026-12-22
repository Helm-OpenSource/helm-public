import { describe, expect, it } from "vitest";

import { CAIO_OPERATOR_GROUPS, CAIO_OPERATOR_OPERATIONS } from "./operator-operations";
import * as schemas from "./schemas";

describe("CAIO operator operation catalog", () => {
  it("has unique keys and only known groups", () => {
    const keys = CAIO_OPERATOR_OPERATIONS.map((operation) => operation.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const operation of CAIO_OPERATOR_OPERATIONS) {
      expect(CAIO_OPERATOR_GROUPS.map((group) => group.key)).toContain(operation.group);
    }
  });

  it("covers every server action exactly once", async () => {
    const actionModule = await import("./actions");
    expect(Object.keys(actionModule).map((name) => name.replace(/Action$/u, "")).sort())
      .toEqual(CAIO_OPERATOR_OPERATIONS.map((operation) => operation.key).sort());
    expect(CAIO_OPERATOR_OPERATIONS.map((operation) => operation.key).sort()).toEqual([
      "acceptInitializationGate", "bindQuestionSelection", "confirmCatalogInventory", "createCatalogEntry", "createObservationProgram",
      "recordCatalogAuthorization", "recordCatalogClassification", "recordCatalogConnection", "recordCatalogInitialization",
      "recordInitializationAssessment", "registerObservationSource", "revokeInitializationGate", "selectOperatingQuestions",
      "withdrawCatalogInventoryConfirmation",
    ]);
  });

  it("offers no observation program renewal write entry (deferred)", async () => {
    const actionModule = await import("./actions");
    const observationModule = await import("@/lib/stage1-owner-loop/observation.service");
    expect(actionModule).not.toHaveProperty("renewObservationProgramAction");
    expect(CAIO_OPERATOR_OPERATIONS.map((operation) => operation.key)).not.toContain("renewObservationProgram");
    expect(schemas).not.toHaveProperty("renewObservationProgramSchema");
    expect(observationModule).not.toHaveProperty("renewEnterpriseObservationProgram");
  });

  it("offers the inventory confirmation and withdrawal write entries, one asset per call", async () => {
    const actionModule = await import("./actions");
    const catalogModule = await import("@/lib/stage1-owner-loop/data-asset-catalog.service");
    for (const name of ["confirmCatalogInventoryAction", "withdrawCatalogInventoryConfirmationAction"]) {
      expect(actionModule).toHaveProperty(name);
    }
    for (const name of ["confirmDataAssetInventory", "withdrawDataAssetInventoryConfirmation"]) {
      expect(catalogModule).toHaveProperty(name);
    }
    for (const key of ["confirmCatalogInventory", "withdrawCatalogInventoryConfirmation"]) {
      const operation = CAIO_OPERATOR_OPERATIONS.find((candidate) => candidate.key === key);
      expect(operation).toMatchObject({ group: "catalog", actor: "owner", schemaName: "catalogInventoryConfirmationSchema" });
    }
    // No batch form: the schema takes exactly one asset ID.
    expect(schemas.catalogInventoryConfirmationSchema.safeParse({
      assetIds: ["asset-a", "asset-b"], expectedVersion: 1, reason: "Batch", evidenceRefs: ["evidence:a"],
    }).success).toBe(false);
  });

  it.each(CAIO_OPERATOR_OPERATIONS.map((operation) => [operation.key, operation] as const))(
    "%s template parses with its schema so the panel never ships a drifted example",
    (_key, operation) => {
      const schema = (schemas as Record<string, { safeParse: (value: unknown) => { success: boolean } }>)[operation.schemaName];
      expect(schema, operation.schemaName).toBeDefined();
      expect(schema.safeParse(operation.template).success).toBe(true);
    },
  );

  it("labels every operation in both languages and marks CEO acts", () => {
    for (const operation of CAIO_OPERATOR_OPERATIONS) {
      expect(operation.title.zh).toMatch(/\S/);
      expect(operation.title.en).toMatch(/\S/);
    }
    expect(CAIO_OPERATOR_OPERATIONS.filter((operation) => operation.actor !== "owner").map((operation) => operation.key).sort())
      .toEqual(["acceptInitializationGate", "bindQuestionSelection", "revokeInitializationGate", "selectOperatingQuestions"]);
  });
});
