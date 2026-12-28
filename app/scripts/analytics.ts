import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const COLLECTOR = "http://127.0.0.1:4318";
const VIEWER = "http://localhost:8000";

async function listening() {
  // Any HTTP answer means something is receiving; an empty request stores nothing.
  return fetch(COLLECTOR + "/v1/traces", { method: "POST", signal: AbortSignal.timeout(1_000) }).then(
    () => true,
    () => false,
  );
}

/** Start the local viewer unless one already runs. Returns the endpoint to export to. */
export async function startAnalytics(): Promise<{ endpoint: string; viewer?: ChildProcess }> {
  if (await listening()) return { endpoint: COLLECTOR };
  const dir = join(homedir(), ".cache", "tokamaq");
  mkdirSync(dir, { recursive: true });
  const viewer = spawn(
    "otel-desktop-viewer",
    ["--open-browser=false", "--db", join(dir, "analytics.duckdb")],
    { stdio: "ignore", windowsHide: true },
  );
  let failure: string | undefined;
  viewer.on("error", () => {
    failure = "otel-desktop-viewer is not installed. See packages/devtools/SKILL.md.";
  });
  viewer.on("exit", (code) => {
    failure ??= `otel-desktop-viewer stopped with code ${code}. Is port 4317, 4318 or 8000 in use?`;
  });
  for (let attempt = 0; attempt < 50 && !failure; attempt++) {
    if (await listening()) {
      console.log(`Analytics: ${VIEWER}`);
      return { endpoint: COLLECTOR, viewer };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  viewer.kill();
  throw new Error(failure ?? "otel-desktop-viewer did not start.");
}
