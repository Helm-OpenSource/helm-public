import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isMysqlCiService } from "@/tests/mysql-ci-service";

const fixture = vi.hoisted(() => ({
  planError: "", mode: 0o444, uid: 0, directory: 0o555, sticky: 0o1777, tmpUid: 0, regular: true,
  links: 1, namespace: "net:[42]", interfaces: ["lo"], record: "",
}));

vi.mock("node:fs", async (original) => ({
  ...await original<typeof import("node:fs")>(),
  lstatSync(path: string) {
    if (path === "/tmp") return { isDirectory: () => true, uid: fixture.tmpUid, mode: fixture.sticky };
    if (path === "/tmp/core-plan" && fixture.planError === "ENOENT") return undefined;
    if (path === "/tmp/core-plan" && fixture.planError) throw new Error(fixture.planError);
    if (path === "/tmp/core-plan") return { isDirectory: () => true, uid: 0, mode: fixture.directory };
    if (path !== "/tmp/core-plan/mysql-service" || !fixture.record) throw new Error("no service");
    return { isFile: () => fixture.regular, uid: fixture.uid, mode: fixture.mode,
      nlink: fixture.links, size: fixture.record.length };
  },
  readlinkSync: (path: string) => path === "/proc/self/ns/net" ? fixture.namespace : "",
  readdirSync: (path: string) => path === "/sys/class/net" ? fixture.interfaces : [],
  readFileSync: (path: string) => path === "/tmp/core-plan/mysql-service" ? fixture.record : "",
}));

const id = "d".repeat(64);
const database = "helm_caio_p1d_ci";
const url = new URL("mysql://helm_ci@127.0.0.1:3306/" + database + "?charset=utf8mb4");
url.password = "a".repeat(48);
const initial = { ...fixture, record: id + " " + database + " net:[42]\n" };
beforeEach(() => {
  Object.assign(fixture, initial);
  vi.stubEnv("GITHUB_ACTIONS", undefined);
  vi.stubEnv("HELM_CI_MYSQL_DATABASE", database);
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  vi.stubGlobal("process", new Proxy(process, { get: (p, key) => key === "platform" ? "linux" : Reflect.get(p, key) }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("accepts only the service in the isolated network namespace", () => {
  expect(isMysqlCiService(id, url)).toBe(true);
  for (const other of [undefined, "isolated-mysql", id.slice(0, 12), "e".repeat(64)]) {
    expect(isMysqlCiService(other, url)).toBe(false);
  }
  for (const change of ["localhost", "127.0.0.2", "example.invalid"]) {
    expect(isMysqlCiService(id, new URL(url.href.replace("127.0.0.1", change)))).toBe(false);
  }
  for (const suffix of ["&socket=/tmp/db", "&host=localhost", "&socket="]) {
    expect(isMysqlCiService(id, new URL(url.href + suffix))).toBe(false);
  }
  for (const [before, after] of [["helm_ci", "root"], ["3306", "3307"], [database, "other"]]) {
    expect(isMysqlCiService(id, new URL(url.href.replace(before, after)))).toBe(false);
  }
  vi.stubEnv("HELM_CI_MYSQL_DATABASE", "other");
  expect(isMysqlCiService(id, url)).toBe(false);
});

it.each([
  { record: "" }, { record: initial.record + "extra" }, { record: initial.record.replace(database, "other") },
  { mode: 0o644 }, { uid: 1000 }, { directory: 0o777 }, { sticky: 0o777 },
  { regular: false }, { links: 2 }, { namespace: "net:[43]" }, { interfaces: ["lo", "eth0"] },
])("rejects missing, mutable or unrelated service evidence %j", (change) => {
  Object.assign(fixture, change);
  expect(isMysqlCiService(id, url)).toBe(false);
});

it("does not let a hosted flag override a mismatched service", () => {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  expect(isMysqlCiService("e".repeat(64), url)).toBe(false);
});

it.each(["EACCES", "ENOTDIR", "ELOOP", ""])("fails closed for an inaccessible or incomplete plan %s", (error) => {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  fixture.planError = error;
  fixture.record = "";
  expect(isMysqlCiService(id, url)).toBe(false);
});

it("rejects an absent plan outside hosted CI", () => {
  fixture.planError = "ENOENT";
  expect(isMysqlCiService(id, url)).toBe(false);
});

it.each([{ sticky: 0o777 }, { tmpUid: 1000 }])("rejects an unsafe temporary directory before hosted fallback %j", (change) => {
  fixture.planError = "ENOENT";
  vi.stubEnv("GITHUB_ACTIONS", "true");
  Object.assign(fixture, change);
  expect(isMysqlCiService(id, url)).toBe(false);
});

it("preserves the hosted service ID format without accepting arbitrary labels", () => {
  fixture.record = "";
  vi.stubEnv("GITHUB_ACTIONS", "true");
  fixture.planError = "ENOENT";
  expect(isMysqlCiService(id.slice(0, 12), url)).toBe(true);
  const remote = new URL(url);
  remote.hostname = "example.invalid";
  expect(isMysqlCiService(id, remote)).toBe(false);
  remote.hostname = "127.0.0.1";
  remote.username = "root";
  expect(isMysqlCiService(id, remote)).toBe(false);
  expect(isMysqlCiService("isolated-mysql", url)).toBe(false);
});
