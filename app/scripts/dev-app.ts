import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startAnalytics } from "./analytics.ts";

const app = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2).filter((arg) => arg !== "--analytics");
const analytics = args.length < process.argv.length - 2 ? await startAnalytics() : undefined;
const child = spawn(process.execPath, ["run", "tauri", "dev", ...args], {
  cwd: app,
  env: analytics ? { ...process.env, TOKAMAQ_OTLP_ENDPOINT: analytics.endpoint } : process.env,
  stdio: "inherit",
  windowsHide: process.platform === "win32",
});
const forward = (signal: NodeJS.Signals) => child.kill(signal);
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
try {
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
} finally {
  analytics?.viewer?.kill();
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);
}
