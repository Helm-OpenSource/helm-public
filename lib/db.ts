// Same module as every `Prisma.sql` / `Prisma.empty` / `Prisma.join` caller. A packaged build can hold
// a second runtime copy behind `.prisma/client`, and a client from there treats nested fragments as values.
import { PrismaClient } from "@prisma/client";
import { readEnvVarFromRootFiles } from "@/lib/root-env";

declare global {
  var __prisma: PrismaClient | undefined;
}

const databaseUrl =
  process.env.DATABASE_URL ??
  readEnvVarFromRootFiles("DATABASE_URL", {
    fileNames: [".env.local", ".env"],
  });

if (databaseUrl) {
  process.env.DATABASE_URL = databaseUrl;
}

function createClient(): PrismaClient {
  const options = { datasources: databaseUrl ? { db: { url: databaseUrl } } : undefined };
  if (process.env.NODE_ENV !== "production") {
    return new PrismaClient({
      ...options,
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    });
  }

  // Prisma logs before callers can handle a rejection. Its message can contain row values.
  const client = new PrismaClient({ ...options, log: [{ emit: "event", level: "error" }] });
  client.$on("error", ({ message }) => {
    const category = message.includes("Inconsistent column data") ? "column_data"
      : message.includes("Server has closed the connection") ? "connection_closed"
      : message.includes("Timed out fetching a new connection") ? "pool_wait"
      : message.includes("Transaction API error") ? "transaction"
      : message.includes("Unique constraint failed") ? "unique_constraint"
      : "other";
    console.error(JSON.stringify({ event: "database_client_error", category }));
  });
  return client;
}

export const db = global.__prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  global.__prisma = db;
}
