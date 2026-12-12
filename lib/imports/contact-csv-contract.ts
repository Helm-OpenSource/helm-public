import { z } from "zod";

export const CONTACT_CSV_LIMIT_BYTES = 128 * 1024;
export const CONTACT_CSV_CAPABILITIES = {
  preview: "platform.contact-csv.preview",
  import: "platform.contact-csv.run",
  result: "platform.contact-csv.result",
} as const;
export const CONTACT_CSV_ROUTES = {
  preview: "imports/csv/contacts/preview:POST",
  import: "imports/csv/contacts:POST",
  result: "imports/csv/contacts:GET",
} as const;
export const contactCsvOperationKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const contactCsvInput = z.object({
  csvText: z.string().min(1).max(CONTACT_CSV_LIMIT_BYTES),
  mapping: z.record(z.string(), z.string()).optional(),
}).strict();
export const contactCsvApplyInput = contactCsvInput.extend({
  operationKey: contactCsvOperationKey,
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
});
