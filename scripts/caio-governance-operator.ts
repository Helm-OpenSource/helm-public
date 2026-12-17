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
 * --help is offline: it prints usage before anything touches the database. Every result goes to stdout
 * as JSON with a closed result code or a whitelisted summary: one line with --json, indented without.
 * Exit code 1 on refusal, 2 on a usage error. While an operation runs, anything a library prints
 * (for example a database client error naming a source path, host or port) is discarded, so stdout
 * carries the result only and stderr stays empty.
 */

import { readFileSync } from "node:fs";

import {
  CAIO_GOVERNANCE_OPERATIONS,
  caioGovernanceCliUsage,
  parseCaioGovernanceCliArgs,
  runCaioGovernanceOperation,
} from "@/lib/caio-operator/governance-operator";
import { db } from "@/lib/db";

// Bound before anything else can replace them; the only writer of results.
const writeStdout = process.stdout.write.bind(process.stdout);
let compact = process.argv.includes("--json");

function emit(body: unknown): void {
  writeStdout(`${compact ? JSON.stringify(body) : JSON.stringify(body, null, 2)}\n`);
}

/** From here on, library output (Prisma error logs and the like) reaches neither stream. */
function silenceLibraryOutput(): void {
  const discard = ((..._args: unknown[]) => true) as typeof process.stdout.write;
  process.stdout.write = discard;
  process.stderr.write = discard as typeof process.stderr.write;
}

async function main(): Promise<number> {
  const args = parseCaioGovernanceCliArgs(process.argv.slice(2));
  if (args.mode === "invalid") {
    emit({ ok: false, code: "usage", reason: args.reason });
    return 2;
  }
  if (args.mode === "help") {
    writeStdout(`${caioGovernanceCliUsage()}\n`);
    return 0;
  }
  compact = args.json;
  if (args.mode === "template") {
    const { access, actor, template } = CAIO_GOVERNANCE_OPERATIONS[args.operation];
    const readOnly = "readOnly" in CAIO_GOVERNANCE_OPERATIONS[args.operation];
    emit({ operation: args.operation, access, actor, readOnly, template });
    return 0;
  }
  let rawInput: unknown;
  try {
    rawInput = JSON.parse(readFileSync(args.inputFile, "utf8"));
  } catch {
    emit({ ok: false, code: "input_invalid", reason: "input_file_unreadable_or_not_json" });
    return 1;
  }
  silenceLibraryOutput();
  const result = await runCaioGovernanceOperation({
    operation: args.operation,
    workspaceId: args.workspaceId,
    actorUserId: args.actorUserId,
    rawInput,
    apply: args.apply,
  });
  emit({ operation: args.operation, applied: args.apply && result.ok, ...result });
  return result.ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    // Never the error itself: its message can name a source path, host or port.
    emit({ ok: false, code: "unavailable" });
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect().catch(() => undefined));
