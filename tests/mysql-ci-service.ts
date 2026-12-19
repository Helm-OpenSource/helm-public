import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";

const database = "helm_caio_p1d_ci";
const plan = "/tmp/core-plan";
const service = plan + "/mysql-service";

// Caller still checks its database, URL, role and ID length (some require 64).
// An external Linux runner must prove isolation independently of the job env.
export function isMysqlCiService(id: string | undefined, target: URL): boolean {
  if (!id || !/^[a-f0-9]{12,64}$/u.test(id)) return false;
  // All roles in this matrix share one service, including billing and usage.
  if (process.platform !== "linux" || !process.getuid?.() ||
      process.env.HELM_CI_MYSQL_DATABASE !== database ||
      target.protocol !== "mysql:" || target.hostname !== "127.0.0.1" || target.port !== "3306" ||
      !["helm_ci", "c4_runtime", "c5_writer", "usage_collector"].includes(target.username) ||
      !/^[0-9a-f]{48}$/u.test(target.password) || target.hash !== "" ||
      target.pathname !== "/" + database || target.search !== "?charset=utf8mb4") return false;

  try {
    // A sticky root-owned tmpfs protects the plan entry from replacement.
    const tmp = lstatSync("/tmp");
    if (!tmp.isDirectory() || tmp.uid !== 0 || !(tmp.mode & 0o1000)) return false;
    // Only an absent plan permits the hosted path. I/O errors, dangling
    // symlinks and incomplete bindings must never fall back to a runner flag.
    const dir = lstatSync(plan, { throwIfNoEntry: false });
    if (!dir) return process.env.GITHUB_ACTIONS === "true";
    if (id.length !== 64) return false;
    const file = lstatSync(service);
    if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o7777) !== 0o555 ||
        !file.isFile() || file.uid !== 0 || (file.mode & 0o7777) !== 0o444 ||
        file.nlink !== 1 || file.size > 160) return false;
    const network = readlinkSync("/proc/self/ns/net");
    const interfaces = readdirSync("/sys/class/net");
    return interfaces.length === 1 && interfaces[0] === "lo" && /^net:\[\d+\]$/u.test(network) &&
      readFileSync(service, "utf8") === `${id} ${database} ${network}\n`;
  } catch {
    return false;
  }
}
