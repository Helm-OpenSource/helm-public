#!/usr/bin/env tsx

/**
 * Controlled CLI for CAIO governance records (principal bindings, mandate lifecycle, guardian stop,
 * CEO resume), the OWNER's inventory confirmation and withdrawal (one asset per call), the OWNER's
 * observation program renewal (one program per call), and OWNER read-only queries. Write operations
 * validate only by default; pass --apply to write. Read-only operations run without --apply and
 * refuse it. Pass --input-file=/dev/stdin to give the input on stdin, so free text such as a reason
 * stays out of the command line.
 *
 *   npm run caio:governance-operator -- --help
 *   npm run caio:governance-operator -- --template=<operation> [--json]
 *   npm run caio:governance-operator -- --operation=<operation> --workspace-id=<id> \
 *     --actor-user-id=<id> --input-file=<path.json> [--apply] [--json]
 *
 * --help is offline: it prints usage before anything touches the database. Every result goes to stdout
 * as JSON with a closed result code or a whitelisted summary: one line with --json, indented without.
 * Exit code 1 on refusal, 2 on a usage error. Every refusal carries `operation` (null unless it names a
 * registered operation) and `applied` (true only when a write is confirmed). While an operation runs,
 * raw library output (for example a database client error naming a source path, host or port) is
 * discarded, so stdout carries the result only. The one thing let through, to stderr, is the database
 * client's structured category event (`{"event":"database_client_error","category":...}`, emitted in
 * production), which names no value.
 */

import { readFileSync } from "node:fs";

import {
  CAIO_GOVERNANCE_OPERATIONS,
  caioGovernanceCliUsage,
  isCaioGovernanceOperationKey,
  parseCaioGovernanceCliArgs,
  runCaioGovernanceOperation,
} from "@/lib/caio-operator/governance-operator";
import { db } from "@/lib/db";

// Bound before anything else can replace them; the only writer of results.
const writeStdout = process.stdout.write.bind(process.stdout);
const writeStderr = process.stderr.write.bind(process.stderr);
let compact = process.argv.includes("--json");
/** Set once the arguments name a registered operation; never an unregistered value. */
let operation: string | null = null;

/** The database client's production error event (`lib/db.ts`): a fixed event name and a closed category. */
const DATABASE_CLIENT_ERROR_EVENT = /^\{"event":"database_client_error","category":"[a-z_]+"\}\n$/u;

function registeredOperationIn(argv: readonly string[]): string | null {
  const named = argv.filter((arg) => arg.startsWith("--operation=") || arg.startsWith("--template="));
  if (named.length !== 1) return null;
  const value = named[0].slice(named[0].indexOf("=") + 1).trim();
  return isCaioGovernanceOperationKey(value) ? value : null;
}

function emit(body: unknown): void {
  writeStdout(`${compact ? JSON.stringify(body) : JSON.stringify(body, null, 2)}\n`);
}

function refuse(code: string, extra: Record<string, unknown> = {}): void {
  emit({ operation, applied: false, ok: false, code, ...extra });
}

/**
 * From here on, raw library output (Prisma error logs and the like) reaches neither stream. Only the
 * database client's structured category event passes, to stderr, so production monitoring keeps it.
 */
function silenceLibraryOutput(): void {
  const discard = ((..._args: unknown[]) => true) as typeof process.stdout.write;
  process.stdout.write = discard;
  process.stderr.write = ((chunk: unknown) => {
    if (typeof chunk === "string" && DATABASE_CLIENT_ERROR_EVENT.test(chunk)) writeStderr(chunk);
    return true;
  }) as typeof process.stderr.write;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  operation = registeredOperationIn(argv);
  const args = parseCaioGovernanceCliArgs(argv);
  if (args.mode === "invalid") {
    refuse("usage", { reason: args.reason });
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
    // Descriptor 0, not the path: Linux refuses to open /dev/stdin by name when stdin is a socket, which is
    // what a parent process or a remote runner may hand over.
    rawInput = JSON.parse(readFileSync(args.inputFile === "/dev/stdin" ? 0 : args.inputFile, "utf8"));
  } catch {
    refuse("input_invalid", { reason: "input_file_unreadable_or_not_json" });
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
    refuse("unavailable");
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect().catch(() => undefined));
