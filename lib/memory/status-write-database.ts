import "server-only";

import { PrismaClient } from "@prisma/client";

let dedicated: { url: string; client: PrismaClient } | undefined;

let privateProcess = false;

export function enablePrivateMemoryStatusProcess() {
  privateProcess = true;
}

export function memoryStatusDatabase() {
  const value = process.env.HELM_MEMORY_STATUS_DATABASE_URL;
  const website = process.env.HELM_MEMORY_STATUS_WEBSITE_DB_USER;
  if (!privateProcess || !value || !website) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "mysql:" || !url.username
      || decodeURIComponent(url.username) === website) return null;
    // No website fallback. Keep connection options fixed for the process lifetime.
    if (!dedicated) dedicated = { url: value, client: new PrismaClient({ datasources: { db: { url: value } } }) };
    return dedicated.url === value ? dedicated.client : null;
  } catch {
    return null;
  }
}
