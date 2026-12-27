import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findPlugins, missingFunctions } from "../src/test-plugins";

let root: string;
const write = async (path: string, text: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
};
const descriptor = (id: string) =>
  `import { definePlugin } from "@tokamaq/sdk";
  export default definePlugin({ id: "${id}", version: "0.1.0", name: "${id}", description: "Test", permissions: [] });`;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "tokamaq-find-")));
  await write("mine/plugin.ts", descriptor("mine"));
  await write("beside/plugin.ts", descriptor("beside"));
  await write("shipped/dist/manifest.json", JSON.stringify({ plugin: { id: "shipped", version: "2.0.0" } }));
});
afterAll(() => rm(root, { recursive: true, force: true }));

test("a bare id is found beside the plugin given by path", async () => {
  expect(await findPlugins(["./mine", "beside"], root)).toEqual([
    { id: "mine", from: "source", folder: join(root, "mine") },
    { id: "beside", from: "source", folder: join(root, "beside") },
  ]);
});

test("a folder with only a build is taken as built", async () => {
  expect(await findPlugins(["./shipped"], root)).toEqual([
    { id: "shipped", from: "build", folder: join(root, "shipped/dist") },
  ]);
});

test("a missing or repeated plugin is refused", async () => {
  await expect(findPlugins(["./mine", "no-such-plugin-here"], root)).rejects.toThrow(
    'No plugin source or build for "no-such-plugin-here"',
  );
  await expect(findPlugins(["./mine", "mine"], root)).rejects.toThrow('Two plugins are called "mine"');
});

test("hand-written references to functions that no longer exist are reported", async () => {
  await write(
    "mine/src/client/page.ts",
    `import { createApi } from "@tokamaq/sdk";
    const listed = createApi("beside", ["items:list", "items:gone"]);
    const typed = createApi<{ items: { list: unknown; lost: unknown } }>("beside");
    const absent = createApi("not-running", ["items:list"]);`,
  );
  await write("mine/src/server/_generated/api.ts", 'createApi("beside", ["items:generated"]);');
  const missing = await missingFunctions(
    await findPlugins(["./mine"], root),
    new Set(["mine", "beside"]),
    new Set(["beside/items:list"]),
  );
  const file = join("src", "client", "page.ts");
  expect(missing).toEqual([
    { plugin: "mine", file, line: 2, calls: "beside/items:gone" },
    { plugin: "mine", file, line: 3, calls: "beside/items:lost" },
  ]);
});
