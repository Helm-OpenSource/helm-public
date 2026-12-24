import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { manageRollout } from "../lib/billing/renewals/rollout";

async function main() {
  // No fallback to the platform CLI's connection or local env files.
  const url = process.env.BILLING_RENEWAL_ROLLOUT_DATABASE_URL;
  if (!url) throw new Error("deployment_database_required");
  const args: unknown[] = process.argv.slice(2);
  if (args[0] === "begin" && args.length === 2) args[1] = JSON.parse(readFileSync(String(args[1]), "utf8"));
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    console.log(JSON.stringify(await manageRollout(db, args)));
  } finally {
    await db.$disconnect();
  }
}
main().catch(() => {
  console.error(JSON.stringify({ ok: false, code: "renewal_rollout_refused" }));
  process.exitCode = 1;
});
