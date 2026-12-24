import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { runRenewalCommand } from "./command";
import { renewalList } from "./renewal";
import { activeLineage, successorId } from "./windows";

const start = new Date("2033-05-01T00:00:00.000Z");
const cut = new Date("2033-05-31T16:00:00.000Z"); // midnight in the budget timezone
const end = new Date("2033-06-30T16:00:00.000Z");
const original = { id: "first", state: "active", validFrom: start, validUntil: end,
  priceVersionId: "old", effectiveFrom: start, effectiveUntil: cut, dbNow: cut };
const successor = { ...original, id: successorId(original.id), priceVersionId: "new", validFrom: cut,
  effectiveFrom: cut, effectiveUntil: end };
const request = { kind: "spend_grant_renewal", workspaceId: "ws", payerAccountId: "payer", expectedPayerVersion: 3,
  bindingId: "binding", expectedBindingVersion: 1, previousGrantId: "first", expectedGrantVersion: 3,
  productCode: "synthetic", billingEventRef: "event:sample", meterUnit: "document", priceVersionId: "new",
  priceContentHash: "a".repeat(64), validFrom: cut.toISOString(), validUntil: end.toISOString() };

describe("renewal inputs and meter windows", () => {
  it("takes the intersection, refuses ambiguity, missing ancestors, gaps, overlaps and pauses", () => {
    expect(activeLineage([successor, original], new Date(+cut - 1))).toEqual([original]);
    expect(activeLineage([successor, original])).toEqual([successor, original]);
    for (const rows of [[], [successor], [original, successor, { ...successor, id: "extra" }],
      [original, { ...successor, state: "paused" }], [{ ...original, state: "revoked" }, successor],
      [{ ...original, validUntil: new Date(+cut - 1) }, successor],
      [{ ...original, effectiveUntil: new Date(+cut + 1) }, successor]]) {
      expect(() => activeLineage(rows)).toThrow("grant_not_active");
    }
    expect(() => activeLineage([successor, original], end)).toThrow("grant_not_active");
  });

  it("accepts only a pinned price, positive versions, one request per predecessor and strict UTC windows", () => {
    const list = (...entries: object[]) => renewalList.safeParse({ evidenceRef: "synthetic", entries }).success;
    expect(list(request)).toBe(true);
    expect(list(request, request)).toBe(false);
    for (const change of [{ kind: "spend_grant" }, { expectedGrantVersion: 0 }, { expectedPayerVersion: "3" },
      { priceContentHash: "unknown" }, { bindingId: "binding " }, { validFrom: "2033-05-31T16:00:00+00:00" },
      { validUntil: request.validFrom }, { monthlyLimitFen: "10001" }, { priceLabel: "approved_billing_price" }]) {
      expect(list({ ...request, ...change })).toBe(false);
    }
  });

  it("keeps unresolved metering policies out of approval and lookup, including a late first record", async () => {
    const client = {} as PrismaClient; // invalid inputs must fail before opening a transaction
    const common = ["--list-file=example", "--actor-user-id=maker"];
    for (const extra of [{ firstEventAt: start.toISOString() }, { splitAtMidnight: true },
      { evidenceComplete: false }, { backfill: true }]) {
      const bytes = Buffer.from(JSON.stringify({ evidenceRef: "synthetic", entries: [{ ...request, ...extra }] }));
      expect(await runRenewalCommand(client, ["--command=renewal-draft", ...common], () => bytes))
        .toMatchObject({ ok: false, code: "list_invalid" });
    }
    for (const args of [["--command=renewal-review", ...common], ["--command=renewal-draft", ...common, "--apply"],
      ["--command=renewal-check", ...common, "--apply", "--plan-sha=a", "--list-sha=b"],
      ["--command=renewal-check", ...common, "--actor-user-id=other"], ["--command=renewal-check", ...common, "--at=" + cut.toISOString()],
      ["--command=reservation-check", "--actor-user-id=maker", "--workspace-id=ws", "--payer-account-id=payer",
        "--operation-ref=late", "--at=" + start.toISOString()]]) {
      expect(await runRenewalCommand(client, args, () => Buffer.alloc(0))).toMatchObject({ ok: false, code: "usage" });
    }
  });
});
