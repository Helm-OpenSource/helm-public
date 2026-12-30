import { afterEach, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { prepaidWindow, resolvePrepaidWindow, type WindowOrder, type WindowResolution } from "./index";
import { windowAccess } from "./execution-eligibility";
import { executionIdentity } from "./execution-source";
import { consumerPolicy } from "../payer/consumer-policy";

const client = { $transaction: vi.fn() } as unknown as PrismaClient;
const lease = { live: () => true, exclusive: true };
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("cannot self-declare a supervisor lease or turn on execution with deployment switches", async () => {
  vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", "true");
  vi.stubEnv("HELM_FINANCIAL_ACTIONS_ENABLED", "true");
  vi.stubEnv("HELM_PERSONAL_WALLET_TARGET_KEY", undefined);
  expect(executionIdentity(client, lease)).toBeNull();
  expect(consumerPolicy()).toBeNull();
  const original: WindowOrder = { operationRef: "op", streamRef: "stream", requestId: "request",
    segment: 0, holdRef: null, startedBy: "actor", caseRef: "case", planVersion: "plan", capVersion: "cap",
    triggerKind: "scheduled", billingEventRef: "sample:duration", meterUnit: "minute", quantityLimit: "1" };
  const input: WindowResolution = { original, holdRef: "hold", actionKey: "start", evidenceRef: "event",
    outcome: { kind: "start" } };
  const authority = { identify: vi.fn(), authorize: vi.fn(), verify: vi.fn() };
  const denied = { status: "rejected", code: "prepaid_forbidden" };
  expect(await prepaidWindow(client, authority, "reserve", original, lease)).toMatchObject(denied);
  expect(await resolvePrepaidWindow(client, authority, "start", input, lease)).toMatchObject(denied);
  expect(await resolvePrepaidWindow(client, authority, "lookup", input, lease)).toMatchObject(denied);
  expect(client.$transaction).not.toHaveBeenCalled();
});

it("keeps authenticated reads separate from execution in a web process", () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("HELM_PERSONAL_WALLET_ENABLED", "true");
  vi.stubEnv("HELM_FINANCIAL_ACTIONS_ENABLED", "true");
  vi.stubEnv("HELM_PERSONAL_WALLET_TARGET_KEY", "a".repeat(64));
  expect(windowAccess(client, undefined, true)).toBeTypeOf("function");
  expect(windowAccess(client)).toBeNull();
  expect(windowAccess(client, lease)).toBeNull();
  expect(windowAccess(client, lease, true)).toBeNull();
});
