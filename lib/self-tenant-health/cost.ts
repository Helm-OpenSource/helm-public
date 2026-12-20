import type {
  TenantHealthBudgetState,
  TenantHealthCostBucket,
  TenantHealthLLMUsageInput,
} from "@/lib/self-tenant-health/types";

type CostProfile = {
  provider: string;
  model: string;
  promptMinorUnitPerMillionTokens: number;
  completionMinorUnitPerMillionTokens: number;
};

// Internal pilot estimates only. These values drive budget buckets and are not
// a provider billing statement.
const COST_PROFILES: CostProfile[] = [
  // Conservative pilot estimates for budget and health buckets, not billing
  // evidence: a value below the real price can flip a bucket or budget state
  // right at a threshold (see the boundary tests).
  // qwen3.8-max and qwen3.7-max use the CNY list price directly (cn-beijing
  // 2026-10-31: 12/36 CNY per 1M tokens), not a round trip through USD, which
  // came out about 1% low (1188/3565).
  // qwen4-max uses the CNY list price directly as well (cn-beijing 2026-12-17:
  // 10/30 CNY per 1M tokens, single 0-1M tier).
  { provider: "qwen", model: "qwen4-max", promptMinorUnitPerMillionTokens: 1000, completionMinorUnitPerMillionTokens: 3000 },
  { provider: "qwen", model: "qwen3.8-max", promptMinorUnitPerMillionTokens: 1200, completionMinorUnitPerMillionTokens: 3600 },
  { provider: "qwen", model: "qwen3.7-max", promptMinorUnitPerMillionTokens: 1200, completionMinorUnitPerMillionTokens: 3600 },
  // TODO: qwen3.7-plus / qwen3.7-flash below are still USD list prices (read
  // 2026-08-18) converted at ~1 USD = 7.2 CNY, so they carry the same kind of
  // error; move them to CNY list prices once those are re-read from the page.
  { provider: "qwen", model: "qwen3.7-plus", promptMinorUnitPerMillionTokens: 199, completionMinorUnitPerMillionTokens: 793 },
  { provider: "qwen", model: "qwen3.7-flash", promptMinorUnitPerMillionTokens: 119, completionMinorUnitPerMillionTokens: 713 },
  { provider: "qwen", model: "qwen3.6-plus", promptMinorUnitPerMillionTokens: 800, completionMinorUnitPerMillionTokens: 2400 },
  { provider: "qwen", model: "qwen3.6-flash", promptMinorUnitPerMillionTokens: 120, completionMinorUnitPerMillionTokens: 360 },
  { provider: "qwen", model: "qwen-plus-latest", promptMinorUnitPerMillionTokens: 800, completionMinorUnitPerMillionTokens: 2400 },
  { provider: "qwen", model: "qwen-turbo-latest", promptMinorUnitPerMillionTokens: 120, completionMinorUnitPerMillionTokens: 360 },
  { provider: "openai", model: "gpt-4.1-mini", promptMinorUnitPerMillionTokens: 300, completionMinorUnitPerMillionTokens: 1200 },
  { provider: "openai", model: "gpt-4.1", promptMinorUnitPerMillionTokens: 1500, completionMinorUnitPerMillionTokens: 6000 },
  { provider: "openai", model: "gpt-5.2", promptMinorUnitPerMillionTokens: 2500, completionMinorUnitPerMillionTokens: 10000 },
  { provider: "openai", model: "gpt-5.4", promptMinorUnitPerMillionTokens: 3000, completionMinorUnitPerMillionTokens: 12000 },
];

function normalize(value: string) {
  return value.trim().toLowerCase();
}

export function findLLMCostProfile(provider: string, model: string) {
  const providerKey = normalize(provider);
  const modelKey = normalize(model);
  return (
    COST_PROFILES.find(
      (profile) =>
        normalize(profile.provider) === providerKey &&
        normalize(profile.model) === modelKey,
    ) ?? null
  );
}

export function estimateLLMCallCostMinorUnit(input: {
  provider: string;
  model: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
}) {
  const profile = findLLMCostProfile(input.provider, input.model);
  if (!profile) return null;
  // Missing usage is unknown, not zero: a priced model must not read as free.
  if (input.promptTokens == null || input.completionTokens == null) return null;

  const promptTokens = Math.max(input.promptTokens, 0);
  const completionTokens = Math.max(input.completionTokens, 0);
  const cost =
    (promptTokens * profile.promptMinorUnitPerMillionTokens +
      completionTokens * profile.completionMinorUnitPerMillionTokens) /
    1_000_000;

  return Math.ceil(cost);
}

export function sumEstimatedLLMCostMinorUnit(rows: TenantHealthLLMUsageInput[]) {
  let total = 0;
  let unknownCount = 0;

  for (const row of rows) {
    const cost = estimateLLMCallCostMinorUnit({
      provider: row.provider,
      model: row.model,
      promptTokens: row.tokenUsagePrompt,
      completionTokens: row.tokenUsageCompletion,
    });
    if (cost === null) {
      unknownCount += 1;
      continue;
    }
    total += cost;
  }

  return {
    estimatedCostMinorUnit: unknownCount === rows.length && rows.length > 0 ? null : total,
    unknownCount,
  };
}

export function bucketEstimatedCostMinorUnit(
  costMinorUnit: number | null,
): TenantHealthCostBucket {
  if (costMinorUnit === null) return "unknown";
  if (costMinorUnit < 10_000) return "cny_0_100";
  if (costMinorUnit < 100_000) return "cny_100_1000";
  if (costMinorUnit < 1_000_000) return "cny_1000_10000";
  return "cny_10000_plus";
}

export function resolveBudgetState(input: {
  estimatedCostMinorUnit: number | null;
  monthlyLimitMinorUnit: number | null;
  warningThresholdPercent?: number | null;
}): TenantHealthBudgetState {
  if (input.estimatedCostMinorUnit === null) return "unknown";
  if (!input.monthlyLimitMinorUnit || input.monthlyLimitMinorUnit <= 0) {
    return "not_configured";
  }

  const usagePercent =
    (input.estimatedCostMinorUnit / input.monthlyLimitMinorUnit) * 100;
  const warningThreshold = input.warningThresholdPercent ?? 80;

  if (usagePercent >= 100) return "blocked";
  if (usagePercent >= Math.max(warningThreshold, 95)) return "risk";
  if (usagePercent >= warningThreshold) return "watch";
  return "ok";
}
