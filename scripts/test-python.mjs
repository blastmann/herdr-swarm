import { spawnSync } from "node:child_process";

// Do not accidentally invoke the Microsoft Store alias or a system Python older than 3.11.
const choices = process.env.PYTHON ? [[process.env.PYTHON]] :
  process.platform === "win32" ? [["py", "-3"], ["python"], ["python3"]] : [["python3"], ["python"]];
for (const [exe, ...args] of choices) {
  const probe = spawnSync(exe, [...args, "-c", "import sys; sys.exit(sys.version_info < (3, 11))"],
    { stdio: "ignore", timeout: 5000 });
  if (probe.status !== 0) continue;
  const test = spawnSync(exe, [...args, "-X", "utf8", "-B", "-m", "unittest", "discover", "-s", "tests", "-v"],
    { stdio: "inherit" });
  process.exit(test.status ?? 1);
}
console.error("Python 3.11+ is required. Set PYTHON to an interpreter path.");
process.exit(1);
