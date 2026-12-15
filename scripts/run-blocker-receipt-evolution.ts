import { z } from "zod";

async function run() {
  const identity = process.env.HELM_MEMORY_EVOLUTION_DATABASE_URL;
  if (!identity) throw new Error("Evolution credential required");
  const worker = new URL(identity);
  if (worker.protocol !== "mysql:" || !worker.username) throw new Error("Invalid evolution credential");
  for (const value of [process.env.DATABASE_URL, process.env.HELM_MEMORY_STATUS_DATABASE_URL]) {
    if (value && decodeURIComponent(new URL(value).username) === decodeURIComponent(worker.username)) {
      throw new Error("Evolution requires an independent identity");
    }
  }
  const receiptId = z.string().regex(/^[A-Za-z0-9_-]{1,191}$/u).parse(process.argv[2]);
  const kind = z.enum(["blocker", "commitment"]).default("blocker").parse(process.argv[3]);
  process.env.DATABASE_URL = identity;
  const { db } = await import("@/lib/db");
  try {
    const { refreshMemoryReceiptEvolution } = await import("@/lib/memory/blocker-receipt-evolution");
    process.stdout.write(JSON.stringify({ state: await refreshMemoryReceiptEvolution(kind, receiptId) }) + "\n");
  } finally {
    await db.$disconnect();
  }
}

run().catch(() => {
  console.error("Memory evolution unavailable.");
  process.exitCode = 1;
});
