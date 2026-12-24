import assert from "node:assert/strict";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";

// Validate in every process, including the archived release and both standalone fixture entry points.
export async function checkTarget(initial = false) {
  const url = process.env.BILLING_RENEWAL_UPGRADE_DATABASE_URL;
  if (!url) throw new Error("isolated_upgrade_database_required");
  const parsed = new URL(url);
  const socket = parsed.searchParams.get("socket");
  assert.equal(parsed.protocol, "mysql:");
  assert.equal(parsed.pathname, "/helm_renewal_upgrade_test");
  assert.deepEqual([...parsed.searchParams.keys()], socket ? ["socket"] : []);
  if (socket) {
    assert.match(socket, /^\/private\/tmp\/helm-billing-mysql\.[A-Za-z0-9]+\/db\.sock$/);
    const dir = lstatSync(dirname(socket)), file = lstatSync(socket);
    assert(file.isSocket() && dir.isDirectory() && realpathSync(socket) === socket);
    assert(dir.uid === process.getuid() && file.uid === dir.uid && !(dir.mode & 0o077));
  } else {
    assert(process.env.GITHUB_ACTIONS === "true" && parsed.hostname === "127.0.0.1" && parsed.port === "3306");
    assert.match(process.env.BILLING_MYSQL_CI_CONTAINER ?? "", /^[a-f0-9]{12,64}$/);
  }
  assert(!process.env.HELM_MEMBER_MAIL_DATABASE && !existsSync(".env.local") && !existsSync(".env"));
  parsed.searchParams.set("connection_limit", "1");
  if (!initial && (process.env.DATABASE_URL !== parsed.href || !process.env.BILLING_UPGRADE_SERVER_ID)) {
    throw new Error("upgrade_database_mismatch");
  }
  const db = new PrismaClient({ datasources: { db: { url: parsed.href } } });
  try {
    const [server] = await db.$queryRaw`SELECT @@skip_networking AS offline, @@datadir AS directory, DATABASE() AS db, @@server_uuid AS serverId`;
    assert.equal(server.db, "helm_renewal_upgrade_test");
    if (socket) assert(Number(server.offline) === 1 && realpathSync(server.directory) === join(dirname(socket), "data"));
    assert(server.serverId);
    if (initial) {
      assert.deepEqual(await db.$queryRaw`SHOW TABLES`, [], "use a fresh isolated database");
      return { DATABASE_URL: parsed.href, BILLING_UPGRADE_SERVER_ID: String(server.serverId) };
    }
    assert.equal(server.serverId, process.env.BILLING_UPGRADE_SERVER_ID);
  } finally { await db.$disconnect(); }
}
