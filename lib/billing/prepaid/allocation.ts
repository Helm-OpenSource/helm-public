import { MAX_FEN } from "../funds/money";

// Quantities are totals from a single authoritative meter, never independently rounded legs.
export function meteredUnits(total: bigint, perUnit: bigint) {
  if (total < BigInt(0) || total > MAX_FEN || perUnit <= BigInt(0) || perUnit > MAX_FEN) throw new Error("meter_invalid");
  return (total + perUnit - BigInt(1)) / perUnit;
}

export function allocateCharge(input: {
  gross: bigint; held: bigint; available: bigint; ceiling: bigint;
  confirmedShortfall: boolean; supplementLimit?: bigint;
}) {
  const { gross, held, available, ceiling, confirmedShortfall, supplementLimit } = input;
  const zero = BigInt(0);
  if ([gross, held, available, supplementLimit ?? zero].some(n => n < zero || n > MAX_FEN) || !held) {
    throw new Error("allocation_invalid");
  }
  if (gross > ceiling) return { state: "pending", reason: "hard_limit" } as const;
  const missing = gross > held ? gross - held : zero;
  if (missing && !confirmedShortfall) return { state: "pending", reason: "unconfirmed" } as const;
  const extra = missing < available ? missing : available;
  if (extra && (supplementLimit === undefined || extra > supplementLimit)) {
    return { state: "pending", reason: "supplement_not_authorized" } as const;
  }
  const personal = gross - missing + extra;
  return { state: "allocated", personal, company: gross - personal, extra, released: held + extra - personal } as const;
}
