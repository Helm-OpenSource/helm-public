#!/usr/bin/env tsx

/**
 * Controlled CLI for CAIO governance records (principal bindings, mandate lifecycle, guardian stop,
 * CEO resume) and OWNER read-only queries. Write operations validate only by default; pass --apply
 * to write. Read-only operations run without --apply and refuse it.
 *
 *   npm run caio:governance-operator -- --help
 *   npm run caio:governance-operator -- --template=<operation> [--json]
 *   npm run caio:governance-operator -- --operation=<operation> --workspace-id=<id> \
 *     --actor-user-id=<id> --input-file=<path.json> [--apply] [--json]
 *
 * --help is offline: it prints usage before anything touches the database. Output is one JSON line
 * with a closed result code or a whitelisted summary; exit code 1 on refusal, 2 on a usage error.
 */

import { readFileSync } from "node:fs";

import {
  CAIO_GOVERNANCE_OPERATIONS,
  caioGovernanceCliUsage,
  parseCaioGovernanceCliArgs,
  runCaioGovernanceOperation,
} from "@/lib/caio-operator/governance-operator";
import { db } from "@/lib/db";

async function main(): Promise<number> {
  const args = parseCaioGovernanceCliArgs(process.argv.slice(2));
  if (args.mode === "invalid") {
    console.error(JSON.stringify({ ok: false, code: "usage", reason: args.reason }));
    return 2;
  }
  if (args.mode === "help") {
    console.log(caioGovernanceCliUsage());
    return 0;
  }
  if (args.mode === "template") {
    const { access, actor, template } = CAIO_GOVERNANCE_OPERATIONS[args.operation];
    const readOnly = "readOnly" in CAIO_GOVERNANCE_OPERATIONS[args.operation];
    const body = { operation: args.operation, access, actor, readOnly, template };
    console.log(args.json ? JSON.stringify(body) : JSON.stringify(body, null, 2));
    return 0;
  }
  let rawInput: unknown;
  try {
    rawInput = JSON.parse(readFileSync(args.inputFile, "utf8"));
  } catch {
    console.error(JSON.stringify({ ok: false, code: "input_invalid", reason: "input_file_unreadable_or_not_json" }));
    return 1;
  }
  const result = await runCaioGovernanceOperation({
    operation: args.operation,
    workspaceId: args.workspaceId,
    actorUserId: args.actorUserId,
    rawInput,
    apply: args.apply,
  });
  console.log(JSON.stringify({ operation: args.operation, applied: args.apply && result.ok, ...result }));
  return result.ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    console.error(JSON.stringify({ ok: false, code: "unavailable" }));
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
