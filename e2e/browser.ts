import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

process.chdir(resolve(import.meta.dirname, ".."));
const args = process.argv.slice(2);
await mkdir("app/.dev", { recursive: true });
const directory = await mkdtemp(resolve("app/.dev/browser-"));
const env = {
  ...process.env,
  TOKAMAQ_PLUGIN_DIR: `${directory}/plugins`,
  TOKAMAQ_FIXTURE_SOURCE: `${directory}/fixture`,
  TOKAMAQ_OTHER_DRAFT_SOURCE: `${directory}/other-draft`,
  TOKAMAQ_E2E_WEB_ROOT: `${directory}/web`,
  // The preview serves this build throughout the suite, even if app/dist is rebuilt.
  TOKAMAQ_E2E_PREVIEW_DIR: `${directory}/preview`,
  TOKAMAQ_SERVER_DIR: `${directory}/local`,
  TOKAMAQ_ALLOWED_ORIGINS: `http://127.0.0.1:${process.env.TOKAMAQ_E2E_PORT ?? "1420"}`,
  VITE_TOKAMAQ_HTTP: "http://127.0.0.1:43123",
  VITE_TOKAMAQ_TOKEN: randomBytes(32).toString("hex"),
  TOKAMAQ_E2E_HOSTED_TOKEN: randomBytes(32).toString("hex"),
};
function run(command: string, args: string[], processEnv: NodeJS.ProcessEnv = env) {
  const result = spawnSync(command, args, { env: processEnv, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
}
try {
  await mkdir(env.TOKAMAQ_SERVER_DIR, { mode: 0o700 });
  await writeFile(`${env.TOKAMAQ_SERVER_DIR}/server.token`, env.VITE_TOKAMAQ_TOKEN, { mode: 0o600 });
  for (const [fixture, destination] of [
    ["integration", env.TOKAMAQ_FIXTURE_SOURCE],
    ["other-draft", env.TOKAMAQ_OTHER_DRAFT_SOURCE],
  ]) {
    await cp(`app/tests/fixtures/${fixture}`, destination, {
      recursive: true,
      filter: (source) => !source.split("/").includes("dist"),
    });
  }
  run("cargo", [
    "build",
    "--locked",
    "-p",
    "server",
    "-p",
    "tokamaq-runner",
    "-p",
    "tokamaq-plugin-host",
    "--jobs",
    "2",
  ]);
  run("proto", ["run", "bun", "--", "app/scripts/integration-fixture.ts", "--with-fixture-sign-in"]);
  const build = ["run", "bun", "--", "run", "--cwd", "app", "build"];
  run("proto", [...build, "--outDir", env.TOKAMAQ_E2E_WEB_ROOT], {
    ...env,
    VITE_TOKAMAQ_HTTP: undefined,
    VITE_TOKAMAQ_TOKEN: undefined,
  });
  // Like the desktop build: the preview serves nested routes without a <base>.
  run("proto", [...build, "--base", "/"]);
  run("proto", [
    "run",
    "bun",
    "--",
    "x",
    "playwright",
    "test",
    "--config",
    "e2e/playwright.config.ts",
    ...args,
  ]);
} finally {
  await rm(directory, { recursive: true, force: true });
}
