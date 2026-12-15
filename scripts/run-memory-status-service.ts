import { createServer } from "node:http";
import { Readable } from "node:stream";
import { z } from "zod";
import { GET, POST } from "@/app/api/blockers/[id]/terminal-status/route";
import { GET as commitmentRead, POST as commitmentWrite } from "@/app/api/commitments/[id]/terminal-status/route";
import { POST as resolve } from "@/app/api/blockers/[id]/terminal-resolve/route";
import { enablePrivateMemoryStatusProcess, memoryStatusDatabase } from "@/lib/memory/status-write-database";

const port = z.coerce.number().int().min(0).max(65535).safeParse(process.argv[2]);
if (!port.success) throw new Error("A private loopback listener port is required.");
enablePrivateMemoryStatusProcess();
const database = memoryStatusDatabase();
if (!database) throw new Error("An independent memory status credential is required.");

// Dedicated loopback receiver for an authenticated site's fixed routing. It
// deliberately has no website route tree or delegated database executor.
const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (input, output) => {
  try {
    const method = input.method;
    const url = new URL(input.url ?? "/", "http://localhost");
    const match = /^\/api\/(blockers|commitments)\/([A-Za-z0-9_-]{1,191})\/(terminal-status|terminal-resolve)$/u.exec(url.pathname);
    let handler;
    if (match?.[1] === "blockers") {
      handler = match[3] === "terminal-resolve" ? (method === "POST" ? resolve : null)
        : method === "GET" ? GET : method === "POST" ? POST : null;
    } else if (match?.[1] === "commitments" && match[3] === "terminal-status") {
      handler = method === "GET" ? commitmentRead : method === "POST" ? commitmentWrite : null;
    }
    if (!match || !handler) {
      output.writeHead(404, { "Cache-Control": "no-store" }).end();
      return;
    }
    const headers = new Headers();
    for (const name of ["authorization", "cookie", "origin", "sec-fetch-site", "content-type"]) {
      const value = input.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    const request = method === "POST" ? new Request(url, {
      method, headers, body: Readable.toWeb(input) as ReadableStream<Uint8Array>, duplex: "half",
    } as RequestInit) : new Request(url, { method, headers });
    const response = await handler(request, { params: Promise.resolve({ id: match[2] }) });
    const outgoing = Object.fromEntries(response.headers);
    output.writeHead(response.status, outgoing).end(Buffer.from(await response.arrayBuffer()));
  } catch {
    output.writeHead(503, { "Cache-Control": "no-store" }).end();
  }
});
server.listen(port.data, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") process.stdout.write(JSON.stringify({ port: address.port }) + "\n");
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => { void database.$disconnect(); }));
}
