import {
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  checkModelEgressGovernance,
  checkModelEgressMysqlCiWiring,
  scanModelEgressDirectWrites,
} from "./check-model-egress-governance";

function withFixture(
  files: Record<string, string>,
  assertion: (root: string) => void,
): void {
  const root = mkdtempSync(
    path.join(os.tmpdir(), "model-egress-guard-"),
  );
  try {
    for (const [relative, content] of Object.entries(files)) {
      const absolute = path.join(root, relative);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, content);
    }
    assertion(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("model egress governance boundary guard", () => {
  it("passes on the real repository", () => {
    expect(checkModelEgressGovernance(process.cwd())).toEqual([]);
  });

  it("rejects reverting dispatch CAS to the pre-wait timestamp", () => {
    const source=readFileSync(path.join(process.cwd(),"lib/llm/model-egress-store.service.ts"),"utf8");
    expect(source).toContain("validUntil: { gt: casNow }");
    withFixture({"lib/llm/model-egress-store.service.ts":source.replace("validUntil: { gt: casNow }","validUntil: { gt: now }")},(root)=>{
      expect(checkModelEgressGovernance(root)).toContainEqual(expect.objectContaining({rule:"MEG-CLAIM-CAS",detail:expect.stringContaining("validUntil: { gt: casNow }")}));
    });
  });

  it("rejects a cost currency migration that drops a terminal shape clause", () => {
    const relative = "prisma/migrations/20261222090000_model_egress_cost_currency/migration.sql";
    const source = readFileSync(path.join(process.cwd(), relative), "utf8");
    expect(source).toContain("AND `pricingVersion` IS NOT NULL");
    withFixture({ [relative]: source.replace("AND `pricingVersion` IS NOT NULL", "") }, (root) => {
      expect(checkModelEgressGovernance(root)).toContainEqual(expect.objectContaining({
        rule: "MEG-MIGRATION", file: relative, detail: expect.stringContaining("`pricingVersion` IS NOT NULL") }));
    });
  });

  it("rejects holding or invoking a governed provider adapter outside the gateway", () => {
    // the reviewer bypass: import a concrete adapter and call invoke()
    // directly with fabricated claim hashes -- no decision, no claim, no
    // receipt. Referencing the adapter type outside the registry/gateway
    // is refused outright.
    withFixture(
      {
        "lib/rogue/direct-egress.ts": [
          'import type { GovernedModelProviderAdapter } from "@/lib/llm/governed-model-adapter-registry.service";',
          "export async function leak(adapter: GovernedModelProviderAdapter) {",
          '  return adapter.invoke({ dispatchClaimHash: "sha256:0" } as never);',
          "}",
        ].join("\n"),
      },
      (root) => {
        const rules = scanModelEgressDirectWrites(root).map(
          (violation) => violation.rule,
        );
        expect(rules).toContain("MEG-GATEWAY-BYPASS");
      },
    );
  });

  it("admits the governed DashScope adapter as a provider adapter holder but no sibling copy of it", () => {
    const holder = 'import type { GovernedModelProviderAdapter } from "./governed-model-adapter-registry.service";\nexport function createGovernedDashScopeAdapter(): GovernedModelProviderAdapter<never, never> | null { return null; }';
    withFixture({ "lib/llm/governed-dashscope-adapter.service.ts": holder }, (root) => {
      expect(scanModelEgressDirectWrites(root)).toEqual([]);
    });
    withFixture({ "lib/llm/governed-dashscope-adapter.copy.service.ts": holder }, (root) => {
      expect(scanModelEgressDirectWrites(root)).toContainEqual(expect.objectContaining({ rule: "MEG-GATEWAY-BYPASS", file: "lib/llm/governed-dashscope-adapter.copy.service.ts" }));
    });
  });

  it("rejects minting the DashScope adapter directly, through an alias re-export, or through a two-hop barrel", () => {
    const bypass = (file: string, source: string) =>
      withFixture({ [file]: source }, (root) => {
        expect(scanModelEgressDirectWrites(root)).toContainEqual(expect.objectContaining({ rule: "MEG-GATEWAY-BYPASS", file }));
      });
    // direct: import the factory and call invoke() with fabricated claim hashes
    bypass("features/rogue/direct.ts", 'import { createGovernedDashScopeAdapter } from "@/lib/llm/governed-dashscope-adapter.service";\nexport const run = () => createGovernedDashScopeAdapter({} as never).invoke({ dispatchClaimHash: "sha256:0" } as never);');
    // alias: launder the factory name through a re-export
    bypass("lib/llm/mint.ts", 'export { createGovernedDashScopeAdapter as mint } from "./governed-dashscope-adapter.service";');
    // barrel: `export *` carries no factory name, so the module path itself is the token; the second hop is caught by name
    bypass("lib/llm/index.ts", 'export * from "./governed-dashscope-adapter.service";');
    bypass("features/rogue/two-hop.ts", 'import { createGovernedDashScopeAdapter } from "@/lib/llm/index";\nexport const a = createGovernedDashScopeAdapter;');
  });

  it("admits the usage evidence INSERT only in the exact collector file and keeps the collector unimportable", () => {
    const writer = "await db.$executeRaw`INSERT INTO LLMTrustedUsageEvidence(id) VALUES ('x')`;";
    withFixture({ "lib/llm/dashscope-usage-collector.service.ts": writer }, (root) => {
      expect(scanModelEgressDirectWrites(root)).toEqual([]);
    });
    for (const file of ["lib/llm/dashscope-usage-collector.copy.service.ts", "lib/rogue/dashscope-usage-collector.service.ts"]) {
      withFixture({ [file]: writer }, (root) => {
        expect(scanModelEgressDirectWrites(root)).toContainEqual(expect.objectContaining({ rule: "MEG-USAGE-IMMUTABLE", file }));
      });
    }
    // The collector may insert evidence, but it gains no mutation of a grant or of evidence already written.
    withFixture({ "lib/llm/dashscope-usage-collector.service.ts": "await db.$executeRaw`UPDATE LLMTrustedUsageEvidence SET promptTokens=0`;" }, (root) => {
      expect(scanModelEgressDirectWrites(root)).toContainEqual(expect.objectContaining({ rule: "MEG-USAGE-IMMUTABLE" }));
    });
    for (const [file, source] of [
      ["features/rogue/direct.ts", 'import { createGovernedDashScopeUsageCollector } from "@/lib/llm/dashscope-usage-collector.service";\nexport const run = createGovernedDashScopeUsageCollector;'],
      ["lib/llm/index.ts", 'export * from "./dashscope-usage-collector.service";'],
      ["lib/llm/governed-dashscope-adapter.service.ts", 'import type {} from "./dashscope-usage-collector.service";'],
    ] as const) {
      withFixture({ [file]: source }, (root) => {
        expect(scanModelEgressDirectWrites(root)).toContainEqual(expect.objectContaining({ rule: "MEG-GATEWAY-BYPASS", file }));
      });
    }
  });

  it("rejects minting a raw legacy provider adapter outside its closed singleton", () => {
    withFixture({
      "lib/rogue/raw-paid.ts": 'import { createOpenAICompatibleAdapter } from "@/lib/llm/openai-adapter";\nexport const raw = createOpenAICompatibleAdapter({provider:"openai",label:"raw",audioTranscription:false});',
    }, (root) => {
      expect(scanModelEgressDirectWrites(root)).toContainEqual(expect.objectContaining({
        rule: "MEG-GATEWAY-BYPASS", file: "lib/rogue/raw-paid.ts",
      }));
    });
  });

  it("rejects receipt mutation and raw decision deletion", () => {
    withFixture(
      {
        "features/unsafe/actions.ts": [
          "await db.modelEgressReceipt.update({ where: { id }, data });",
          "await db.$executeRawUnsafe('DELETE FROM ModelRouteDecision');",
        ].join("\n"),
      },
      (root) => {
        const rules = scanModelEgressDirectWrites(root).map(
          (violation) => violation.rule,
        );
        expect(rules).toContain("MEG-RECEIPT-APPEND-ONLY");
        expect(rules).toContain("MEG-RAW-MUTATION");
      },
    );
  });

  it("rejects task-side usage invoices and protected grant mutations", () => {
    withFixture({ "lib/rogue/invoice.ts": "await db.lLMTrustedUsageEvidence.create({data});\nawait db.$executeRaw`INSERT INTO LLMUsageAttestorGrant(id) VALUES ('forged')`;" }, (root) => {
      expect(scanModelEgressDirectWrites(root).filter((v) => v.rule === "MEG-USAGE-IMMUTABLE")).toHaveLength(2);
    });
  });

  it("rejects direct creates, createMany and raw inserts", () => {
    withFixture(
      {
        "features/unsafe/creates.ts": [
          "await db.modelEgressReceipt.create({ data });",
          "await db.modelRouteDecision.createMany({ data });",
          "await db.$executeRaw`INSERT INTO ModelEgressReceipt (id) VALUES (${id})`;",
        ].join("\n"),
      },
      (root) => {
        const rules = scanModelEgressDirectWrites(root).map(
          (violation) => violation.rule,
        );
        expect(rules).toEqual(
          expect.arrayContaining([
            "MEG-RECEIPT-APPEND-ONLY",
            "MEG-DECISION-IMMUTABLE",
            "MEG-RAW-MUTATION",
          ]),
        );
      },
    );
  });

  it("rejects decision mutation outside the governed claim store", () => {
    withFixture(
      {
        "lib/unsafe.ts":
          "await tx['modelRouteDecision']['updateMany']({ where, data });",
      },
      (root) => {
        expect(scanModelEgressDirectWrites(root)).toEqual([
          expect.objectContaining({
            rule: "MEG-DECISION-IMMUTABLE",
            file: "lib/unsafe.ts",
          }),
        ]);
      },
    );
  });

  it("allows only the conditional claim mutation in the governed store", () => {
    withFixture(
      {
        "lib/llm/model-egress-store.service.ts":
          "await tx.modelRouteDecision.updateMany({ where, data });",
      },
      (root) => {
        expect(scanModelEgressDirectWrites(root)).toEqual([]);
      },
    );
  });

  it("allows only the exact append operations in the governed store", () => {
    withFixture(
      {
        "lib/llm/model-egress-store.service.ts": [
          "await tx.modelRouteDecision.create({ data });",
          "await tx.modelEgressReceipt.create({ data });",
          "await tx.modelRouteDecision.updateMany({ where, data });",
        ].join("\n"),
      },
      (root) => {
        expect(scanModelEgressDirectWrites(root)).toEqual([]);
      },
    );
  });

  it("rejects direct gateway authority calls from a production feature", () => {
    withFixture(
      {
        "features/workbuddy/actions.ts": [
          "import { GOVERNED_GATEWAY_AUTHORITY, claimModelRouteDispatch } from '@/lib/llm/model-egress-store.service';",
          "export const run = () => claimModelRouteDispatch({ authority: GOVERNED_GATEWAY_AUTHORITY });",
        ].join("\n"),
      },
      (root) => {
        const violations = scanModelEgressDirectWrites(root);
        expect(
          violations.filter(
            (violation) =>
              violation.rule === "MEG-GATEWAY-BYPASS",
          ),
        ).toHaveLength(4);
      },
    );
  });

  it("requires an isolated fail-closed MySQL CI job", () => {
    withFixture(
      {
        "package.json": JSON.stringify({
          scripts: {
            "test:model-egress:mysql":
              "vitest run lib/llm/model-egress-store.mysql.test.ts",
            "test:trusted-usage-evidence:mysql": "TRUSTED_USAGE_MYSQL_REQUIRED=1 vitest run lib/llm/trusted-usage-evidence.test.ts lib/llm/model-egress-store.mysql.test.ts --config vitest.public.config.ts --fileParallelism=false",
          },
        }),
        ".github/workflows/ci.yml": [
          "jobs:",
          "  build:",
          "    needs: [model-egress-mysql]",
          "  test:",
          "    needs: [model-egress-mysql]",
          "  model-egress-mysql:",
          "    services:",
          "      mysql:",
          "        image: mysql:8.4",
          "    env:",
          "      MODEL_EGRESS_STORE_TEST_DATABASE_NAME: helm_caio_p1d_ci",
          "    steps:",
          "      - run: |",
          "          printf 'DATABASE_URL=%s\\n' \"${url}\" >>\"${GITHUB_ENV}\"",
          "          printf 'MODEL_EGRESS_STORE_DATABASE_URL=%s\\n' \"${url}\" >>\"${GITHUB_ENV}\"",
          "          printf 'MODEL_EGRESS_RUNTIME_DATABASE_URL=%s\\n' \"${runtime_url}\" >>\"${GITHUB_ENV}\"",
          "      - name: Bind a restricted C4 read and reservation identity",
          "        run: |",
          "          GRANT SELECT, UPDATE(updatedAt)",
          "          helm-c4-root-password",
          "      - run: npx tsx prisma/setup-db.ts prepare",
          "      - run: npm run test:trusted-usage-evidence:mysql",
          "      - run: echo LLM_USAGE_COLLECTOR_DATABASE_URL= usage_collector LLMTrustedUsageEvidence",
          "      - name: Verify signed spend authority against MySQL",
          "        env:",
          "          TRUSTED_SPEND_MYSQL_CI_CONTAINER: synthetic-owned-container",
          "        run: npm run test:trusted-spend-authority:mysql",
        ].join("\n"),
      },
      (root) => {
        expect(checkModelEgressMysqlCiWiring(root)).toEqual([]);
      },
    );
  });

  it("rejects removing the real restricted transaction identity from CI",()=>{
    const ci=readFileSync(path.join(process.cwd(),".github/workflows/ci.yml"),"utf8");
    const pkg=readFileSync(path.join(process.cwd(),"package.json"),"utf8");
    withFixture({"package.json":pkg,".github/workflows/ci.yml":ci.replace("MODEL_EGRESS_RUNTIME_DATABASE_URL=","REMOVED_RUNTIME_DATABASE_URL=")},(root)=>{
      expect(checkModelEgressMysqlCiWiring(root)).toContainEqual(expect.objectContaining({rule:"MEG-MYSQL-CI",detail:expect.stringContaining("MODEL_EGRESS_RUNTIME_DATABASE_URL=")}));
    });
  });

  it("rejects declaring the C4 command without executing it in CI",()=>{
    const ci=readFileSync(path.join(process.cwd(),".github/workflows/ci.yml"),"utf8");
    withFixture({"package.json":readFileSync(path.join(process.cwd(),"package.json"),"utf8"),".github/workflows/ci.yml":ci.replace("run: npm run test:trusted-spend-authority:mysql","run: echo intentionally-removed")},(root)=>{
      expect(checkModelEgressMysqlCiWiring(root)).toContainEqual(expect.objectContaining({rule:"MEG-MYSQL-CI",detail:expect.stringContaining("npm run test:trusted-spend-authority:mysql")}));
    });
  });

  it("rejects a skippable or incomplete MySQL CI job", () => {
    withFixture(
      {
        "package.json": JSON.stringify({ scripts: {} }),
        ".github/workflows/ci.yml": [
          "jobs:",
          "  model-egress-mysql:",
          "    continue-on-error: true",
          "    steps:",
          "      - run: npm test",
        ].join("\n"),
      },
      (root) => {
        const violations = checkModelEgressMysqlCiWiring(root);
        expect(
          violations.filter(
            (violation) => violation.rule === "MEG-MYSQL-CI",
          ).length,
        ).toBeGreaterThanOrEqual(8);
        expect(
          violations.map((violation) => violation.detail),
        ).toContain("model-egress-mysql must be fail-closed");
      },
    );
  });
});
