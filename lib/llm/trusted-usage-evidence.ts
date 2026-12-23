/** Metadata-only attestation, not a provider signature or production grant. */
import { createHash, createPublicKey, verify } from "node:crypto";
import type { TenantModelRoute } from "./model-route-contracts";
import { authorityDate, authorityHash, authorityRef, canonicalAuthorityJson, exactObject, refuse, type SpendCurrency } from "./trusted-spend-authority";
export const USAGE_SCHEMA = "helm.trusted-usage/v1" as const;
export const USAGE_SOURCE = "helm.controlled-http-usage/v1" as const;
/** Third-party response bytes: only their digest and counts are kept. Still our own capture, never a provider signature. */
export const DASHSCOPE_USAGE_SOURCE = "helm.dashscope-chat-completions-usage/v1" as const;
export const USAGE_SOURCES = [USAGE_SOURCE, DASHSCOPE_USAGE_SOURCE] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];
/** Prisma returns unsigned MySQL metadata as bigint. Preserve case-sensitive
 * mode zero without accepting string coercion or unsupported server modes. */
export function readMysqlTableNameMode(value: unknown): 0 | 1 | 2 {
  if (value === 0 || value === BigInt(0)) return 0;
  if (value === 1 || value === BigInt(1)) return 1;
  if (value === 2 || value === BigInt(2)) return 2;
  return refuse("usage_mysql_table_name_mode_invalid");
}
export function bytesHash(bytes: Uint8Array): string { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
export function hash(value: unknown): string {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value)) refuse("usage_hash_invalid");
  return value;
}
export function units(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) refuse("usage_units_invalid");
  return value;
}
/** This protocol explicitly requires canonical JSON. No duplicate key, unknown
 * category or ignored token class can become an input/output-only invoice. */
export function boundedCanonical(bytes: Uint8Array, maximum = 65_536): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maximum) refuse("usage_size_invalid");
  let text: string, value: unknown;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)); value = JSON.parse(text); }
  catch { return refuse("usage_json_invalid"); }
  const depth = (v: unknown, n: number): void => {
    if (n > 12) refuse("usage_depth_invalid");
    if (v && typeof v === "object") for (const child of Object.values(v)) depth(child, n + 1);
  };
  depth(value, 0);
  if (canonicalAuthorityJson(value) !== text) refuse("usage_json_not_canonical");
  return value;
}
export type UsageGrant = {
  schema: "helm.usage-attestor-grant/v1"; id: string; workspaceId: string; source: UsageSource;
  sourceHash: string; adapterKey: string; registrationHash: string; provider: string; model: string;
  modelVersion: string; sku: string; endpointFingerprint: string; publicKeyPem: string;
  validFrom: string; validUntil: string;
};
export function readUsageGrant(json: string): UsageGrant {
  const g = exactObject(boundedCanonical(Buffer.from(json), 16_384), ["schema", "id", "workspaceId", "source", "sourceHash", "adapterKey", "registrationHash", "provider", "model", "modelVersion", "sku", "endpointFingerprint", "publicKeyPem", "validFrom", "validUntil"]);
  if (g.schema !== "helm.usage-attestor-grant/v1" || !(USAGE_SOURCES as readonly unknown[]).includes(g.source)) refuse("usage_purpose_invalid");
  for (const k of ["id", "workspaceId", "adapterKey", "provider", "model", "modelVersion", "sku"]) authorityRef(g[k]);
  for (const k of ["sourceHash", "registrationHash", "endpointFingerprint"]) hash(g[k]);
  if (typeof g.publicKeyPem !== "string" || g.publicKeyPem.length > 2_048 || createPublicKey(g.publicKeyPem).asymmetricKeyType !== "ed25519" || authorityDate(g.validFrom) >= authorityDate(g.validUntil)) refuse("usage_grant_invalid");
  return g as UsageGrant;
}
export type UsageEvidence = {
  schema: typeof USAGE_SCHEMA; workspaceId: string; decisionId: string; providerIdempotencyKey: string;
  claimHash: string; runtimeHash: string; routeRef: string; grantId: string; grantHash: string;
  pricingVersion: string; priceRef: string; priceHash: string; fxRef: string | null; fxHash: string | null;
  quoteHash: string; requestDigest: string; responseDigest: string; providerRequestRefHash: string;
  outputContentHash: string; promptTokens: number; completionTokens: number; capturedAt: string;
  requestDisposition: "accepted"; outcome: "success";
};
const EVIDENCE_FIELDS = ["schema", "workspaceId", "decisionId", "providerIdempotencyKey", "claimHash", "runtimeHash", "routeRef", "grantId", "grantHash", "pricingVersion", "priceRef", "priceHash", "fxRef", "fxHash", "quoteHash", "requestDigest", "responseDigest", "providerRequestRefHash", "outputContentHash", "promptTokens", "completionTokens", "capturedAt", "requestDisposition", "outcome"] as const;
export function readUsageEvidence(json: string, signature: string, grant: UsageGrant): UsageEvidence {
  const e = exactObject(boundedCanonical(Buffer.from(json), 16_384), EVIDENCE_FIELDS);
  if (e.schema !== USAGE_SCHEMA || e.requestDisposition !== "accepted" || e.outcome !== "success") refuse("usage_disposition_invalid");
  for (const k of ["workspaceId", "decisionId", "providerIdempotencyKey", "routeRef", "grantId", "pricingVersion", "priceRef"]) authorityRef(e[k]);
  for (const k of ["claimHash", "runtimeHash", "grantHash", "priceHash", "quoteHash", "requestDigest", "responseDigest", "providerRequestRefHash", "outputContentHash"]) hash(e[k]);
  if ((e.fxRef === null) !== (e.fxHash === null)) refuse("usage_fx_invalid");
  if (e.fxRef !== null) { authorityRef(e.fxRef); hash(e.fxHash); }
  units(e.promptTokens); units(e.completionTokens); const at = authorityDate(e.capturedAt);
  if (e.workspaceId !== grant.workspaceId || e.grantId !== grant.id || e.grantHash !== authorityHash(grant) || at < authorityDate(grant.validFrom) || at >= authorityDate(grant.validUntil)) refuse("usage_grant_binding_invalid");
  const sig = Buffer.from(signature, "base64");
  if (sig.length !== 64 || sig.toString("base64") !== signature || !verify(null, Buffer.from(json), grant.publicKeyPem, sig)) refuse("usage_signature_invalid");
  return e as UsageEvidence;
}
export function decodeControlledResponse(bytes: Uint8Array, requestId: string, modelVersion: string) {
  const response = exactObject(boundedCanonical(bytes), ["schema", "requestId", "requestRef", "usage", "output"]);
  if (response.schema !== "helm.controlled-model-response/v1" || response.requestId !== requestId) refuse("usage_response_binding_invalid");
  authorityRef(response.requestRef);
  const usage = exactObject(response.usage, ["promptTokens", "completionTokens", "totalTokens"]);
  const input = units(usage.promptTokens), output = units(usage.completionTokens);
  if (units(usage.totalTokens) !== input + output) refuse("usage_total_invalid");
  const content = exactObject(response.output, ["rawOutput", "modelVersion", "promptTokens", "completionTokens"]);
  if (typeof content.rawOutput !== "string" || Buffer.byteLength(content.rawOutput) > 49_152 || content.modelVersion !== modelVersion || content.promptTokens !== input || content.completionTokens !== output) refuse("usage_output_invalid");
  return { requestRef: response.requestRef as string, promptTokens: input, completionTokens: output,
    output: content as { rawOutput: string; modelVersion: string; promptTokens: number; completionTokens: number } };
}

const DASHSCOPE_RESPONSE_MAX_BYTES = 1_048_576;
const DASHSCOPE_CONTENT_MAX_BYTES = 65_536;
/**
 * Reads a DashScope chat completion as usage evidence. The bytes are third-party text, so canonical form is not
 * required: bounded strict UTF-8 JSON is, and the digest over these exact bytes is what the evidence keeps. Anything
 * short of a complete, stop-terminated answer from the requested model refuses, and a refusal leaves no success
 * evidence: the terminal cannot settle and the reservation stays held as unknown.
 */
export function decodeDashScopeChatCompletion(bytes: Uint8Array, requestedModel: string) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > DASHSCOPE_RESPONSE_MAX_BYTES) refuse("usage_size_invalid");
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes))); }
  catch { return refuse("usage_json_invalid"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("usage_json_invalid");
  const body = value as Record<string, unknown>;
  if (typeof body.id !== "string" || body.id.length === 0 || body.id.length > 190) refuse("usage_response_binding_invalid");
  if (typeof requestedModel !== "string" || requestedModel.length === 0 || body.model !== requestedModel) refuse("usage_response_binding_invalid");
  const usage = body.usage as Record<string, unknown> | null | undefined;
  if (!usage || typeof usage !== "object") refuse("usage_units_invalid");
  const promptTokens = units(usage.prompt_tokens), completionTokens = units(usage.completion_tokens);
  if (units(usage.total_tokens) !== promptTokens + completionTokens) refuse("usage_total_invalid");
  const choice = Array.isArray(body.choices) && body.choices.length === 1 ? body.choices[0] as Record<string, unknown> | null : null;
  const message = choice?.message as Record<string, unknown> | null | undefined;
  if (choice?.finish_reason !== "stop" || typeof message?.content !== "string" || message.content.length === 0 ||
      Buffer.byteLength(message.content) > DASHSCOPE_CONTENT_MAX_BYTES) refuse("usage_response_binding_invalid");
  return { requestRef: body.id, promptTokens, completionTokens, rawOutput: message.content, responseDigest: bytesHash(bytes) };
}

/** The claim as the adapter holds it; the collector re-reads and compares it, it never trusts these fields. */
export type DashScopeUsageCall = {
  workspaceId: string; providerIdempotencyKey: string; dispatchClaimHash: string;
  dispatchRuntimeHash: string; projectedPayloadHash: string; route: TenantModelRoute;
};
/** The exact bytes of one exchange plus the validated output the adapter is about to return. */
export type DashScopeUsageExchange = { requestBytes: Uint8Array; responseBytes: Uint8Array; output: unknown };
/** `actualCostUsdMicros` is in micro-units of `costCurrency`, the reservation's budget currency. */
export type DashScopeUsageRecord = { providerRequestRef: string; promptTokens: number; completionTokens: number;
  actualCostUsdMicros: number; costCurrency: SpendCurrency };
export type DashScopeUsageCapture = { leaseRemainingMs: number; record: (exchange: DashScopeUsageExchange) => Promise<DashScopeUsageRecord> };
/** Port between the provider adapter and its collector. It lives here so neither module has to import the other. */
export type DashScopeUsageCollector = {
  binding: { adapterKey: string; registrationHash: string; endpointFingerprint: string };
  prepare: (call: DashScopeUsageCall) => Promise<DashScopeUsageCapture>;
};
