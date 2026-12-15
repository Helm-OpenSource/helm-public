import "server-only";

import { createHash } from "node:crypto";
import { getImportConfig } from "@/lib/imports";
import { InvalidMeetingCsvRow, readMeetingCsvRow } from "@/lib/imports/meeting-csv-row";

const fields = getImportConfig("meetings").fields.map(field => field.key);
const domain = "meeting-csv-row:v1";

type MeetingCsvMappedRow = { rowNumber: number; mapped: Record<string, string> };

/** Commit to the exact mapped input consumed by the meeting writer. The
 * original submission digest binds the mapping and the entire CSV separately. */
export function bindMeetingCsvRow(contentHash: string, { rowNumber, mapped }: MeetingCsvMappedRow) {
  if (!/^[0-9a-f]{64}$/.test(contentHash) || !Number.isSafeInteger(rowNumber) || rowNumber < 2
      || Object.keys(mapped).length !== fields.length
      || !fields.every(field => Object.hasOwn(mapped, field) && typeof mapped[field] === "string")) {
    throw new Error("invalid_meeting_csv_row_binding");
  }
  const fieldsInOrder = fields.map(field => [field, mapped[field]]);
  return {
    rowNumber,
    digest: createHash("sha256").update(JSON.stringify([domain, contentHash, rowNumber, fieldsInOrder]), "utf8").digest("hex"),
  };
}


/** The payload is for the independent writer. Only its digest belongs in the opening manifest. */
export function prepareMeetingCsvRowWrite(contentHash: string, row: MeetingCsvMappedRow, startsAt: Date | null) {
  const { rowNumber, digest: originalDigest } = bindMeetingCsvRow(contentHash, row);
  const frozenStart = startsAt?.toISOString() ?? null;
  let projection;
  try {
    const { startsAt: validatedStart, endsAt, ...fields } = readMeetingCsvRow(row.mapped, startsAt);
    if (!Number.isFinite(endsAt.getTime())) throw new InvalidMeetingCsvRow("row_failed");
    projection = { kind: "ready" as const, ...fields, startsAt: validatedStart.toISOString(), endsAt: endsAt.toISOString() };
  } catch (error) {
    if (!(error instanceof InvalidMeetingCsvRow)) throw error;
    projection = { kind: "rejected" as const, code: error.code };
  }
  const bytes = JSON.stringify(["meeting-csv-row:v2", contentHash, rowNumber, originalDigest, frozenStart, projection]);
  return { rowNumber, bytes, digest: createHash("sha256").update(bytes, "utf8").digest("hex") };
}
