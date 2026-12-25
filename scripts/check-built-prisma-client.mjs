/**
 * Fails a build whose server chunks load the Prisma runtime by its subpath.
 *
 * `next build` keeps `@prisma/client` external behind an alias link, `@prisma/client-<hash>`. Code that takes PrismaClient from
 * `.prisma/client` is bundled instead, and only its runtime stays external, as `@prisma/client-<hash>/runtime/library.js`. Once a
 * package expands that link into a directory, this runtime and the one behind the plain import are two copies: nested Prisma.sql
 * fragments fail with a MySQL syntax error, Prisma.join in an IN list matches nothing, and Prisma error classes are not recognised.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME = /@prisma\/client-[0-9a-f]+\/runtime\//gu;
const PLAIN = /["']@prisma\/client-[0-9a-f]+["']/gu;

export function inspectServerOutput(serverDir) {
  const result = { files: 0, plain: 0, runtime: [] };
  for (const entry of readdirSync(serverDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const source = readFileSync(file, "utf8");
    result.files += 1;
    result.plain += source.match(PLAIN)?.length ?? 0;
    const count = source.match(RUNTIME)?.length ?? 0;
    if (count > 0) result.runtime.push({ file: path.relative(serverDir, file), count });
  }
  return result;
}

/** The reason to fail, or null. No plain import at all means the build changed shape and this check no longer sees anything. */
export function failureOf({ plain, runtime }) {
  if (runtime.length > 0) {
    return `${runtime.length} server chunk(s) load the Prisma runtime by its subpath; import from @prisma/client only: ${
      runtime.slice(0, 5).map((item) => item.file).join(", ")}`;
  }
  return plain === 0 ? "no @prisma/client reference found in the server output; update this check for the new build layout" : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const serverDir = path.resolve(process.argv[2] ?? ".next/server");
  const reason = existsSync(serverDir) ? failureOf(inspectServerOutput(serverDir)) : `${serverDir} does not exist`;
  if (reason) {
    console.error(`built-prisma-client: FAIL - ${reason}`);
    process.exit(1);
  }
  console.log("built-prisma-client: PASS");
}
