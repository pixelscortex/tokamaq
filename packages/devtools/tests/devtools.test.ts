import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { client } from "../src/client.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==",
  "base64",
);

const tail = '{"service":"tokamaq-app"}\n{"source":"ui"}\n';
const ndjson = JSON.stringify({ message: "x".repeat(65536) }) + "\n" + tail;

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tokamaq-devtools-"));
  const file = join(dir, "devtools.json");
  const previous = process.env.TOKAMAQ_DEVTOOLS_FILE;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-only") {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/export" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(ndjson);
      return;
    }
    if (req.url === "/ui/capture") {
      res.writeHead(200, { "Content-Type": "image/png" }).end(png);
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body: body && JSON.parse(body) }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  writeFileSync(file, JSON.stringify({ pid: process.pid, url, token: "test-only" }), { mode: 0o600 });
  process.env.TOKAMAQ_DEVTOOLS_FILE = file;
  return () => {
    if (previous === undefined) delete process.env.TOKAMAQ_DEVTOOLS_FILE;
    else process.env.TOKAMAQ_DEVTOOLS_FILE = previous;
    server.close();
    rmSync(dir, { recursive: true });
  };
}

test("client authenticates and uses the bridge's query, navigation and capture formats", async () => {
  const cleanup = await fixture();
  try {
    assert.deepEqual(await client.events({ after: 12, limit: 3, source: "ui" }), {
      ok: true,
      method: "GET",
      url: "/events?after=12&limit=3&source=ui",
      body: "",
    });
    assert.deepEqual(await client.navigate("/settings/database", "local"), {
      ok: true,
      method: "POST",
      url: "/ui/navigate",
      body: { href: "/settings/database", serverId: "local" },
    });
    assert.deepEqual(await client.capture(), png);
  } finally {
    cleanup();
  }
});

test("export preserves raw NDJSON on stdout and in --out files", async () => {
  const cleanup = await fixture();
  try {
    const args = [join(import.meta.dirname, "../src/cli.ts"), "export"];
    const out = process.env.TOKAMAQ_DEVTOOLS_FILE + ".jsonl";
    assert.equal((await promisify(execFile)("bun", args)).stdout, ndjson);
    assert.equal((await promisify(execFile)("bun", [...args, "--out", out])).stdout, "");
    assert.equal(readFileSync(out, "utf8"), ndjson);
  } finally {
    cleanup();
  }
});

test("MCP stdio lists tools, explains a region and returns an inline PNG and bounded NDJSON", async () => {
  const cleanup = await fixture();
  try {
    const child = spawn("bun", [join(import.meta.dirname, "../src/cli.ts"), "mcp"]);
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    const closed = once(child, "close");
    for (const request of [
      { id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { method: "notifications/initialized" },
      { id: 1, method: "tools/list" },
      {
        id: 2,
        method: "tools/call",
        params: { name: "tokamaq_explain", arguments: { region: "shell.database" } },
      },
      { id: 3, method: "tools/call", params: { name: "tokamaq_capture" } },
      { id: 4, method: "ping" },
      { id: 5, method: "tools/call", params: { name: "tokamaq_export" } },
    ])
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n");
    child.stdin.end();
    assert.equal((await closed)[0], 0, errors);
    const messages = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      messages.map((message) => message.id),
      [0, 1, 2, 3, 4, 5],
    );
    assert.equal(messages[0].result.protocolVersion, "2025-06-18");
    assert.deepEqual(
      messages[1].result.tools.map(({ name }: { name: string }) => name).sort(),
      ["act", "capture", "events", "explain", "export", "health", "navigate", "query", "snapshot"].map(
        (name) => "tokamaq_" + name,
      ),
    );
    assert.equal(JSON.parse(messages[2].result.content[0].text).url, "/explain?region=shell.database");
    assert.deepEqual(messages[3].result.content, [
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
    ]);
    assert.deepEqual(messages[4].result, {});
    assert.deepEqual(messages[5].result.content, [{ type: "text", text: tail }]);
  } finally {
    cleanup();
  }
});
