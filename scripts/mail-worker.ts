#!/usr/bin/env tsx

/**
 * Controlled CLI: the member mail worker (lib/mail/worker). It is the only process that opens member mail credentials
 * and connects to the mail server, and it runs under the worker database identity.
 *
 *   npm run mail:worker -- --once                                   # one pass
 *   npm run mail:worker -- --interval-seconds=30 --heartbeat-file=/run/mail-worker/heartbeat   # long-running
 *
 * With HELM_MEMBER_MAIL_ENABLED off it prints {"ok":true,"code":"disabled"} and keeps erasing disconnected mailboxes
 * and applying retention, without syncing. A deployment whose credential vault lives outside Core registers it first and
 * calls runMailWorkerCli from its own entry point instead (see docs/product/HELM_MEMBER_MAIL.en.md).
 * Prints one JSON summary line per pass. Exit codes: 0 ok / stopped, 2 usage, 1 failure.
 */

import { db } from "@/lib/db";
import { runMailWorkerCli } from "@/lib/mail/worker";

runMailWorkerCli(process.argv.slice(2))
  .then(async (code) => {
    await db.$disconnect();
    process.exit(code);
  })
  .catch(async () => {
    // The error text may name the database; the worker logs closed codes only.
    console.error(JSON.stringify({ ok: false, code: "failed" }));
    await db.$disconnect();
    process.exit(1);
  });
