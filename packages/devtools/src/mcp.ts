import { createInterface } from "node:readline";
import { runTool } from "./client.ts";

const string = { type: "string" };
function tool(name: string, description: string, properties = {}, required: string[] = []) {
  return {
    name: "tokamaq_" + name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}

const tools = [
  tool("health", "Check the desktop process, WebView heartbeat and active server."),
  tool("explain", "Inspect pending operations and recent UI errors.", { region: string }),
  tool("events", "Read UI or Rust events after a sequence number.", {
    after: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 500 },
    source: { type: "string", enum: ["ui", "rust", "all"] },
  }),
  tool("snapshot", "Inspect shell, page and interactive components."),
  tool("export", "Return the last 64 KiB of complete Rust and UI event lines as NDJSON."),
  tool("query", "Find controls or items within a component ref.", {
    text: string,
    within: string,
    kind: string,
  }),
  tool(
    "act",
    "Run ordered actions using refs and actions from snapshot or query.",
    {
      steps: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          required: ["ref", "action"],
          properties: { ref: string, action: string, args: { type: "array", items: {} } },
        },
      },
    },
    ["steps"],
  ),
  tool(
    "navigate",
    "Open an app path, optionally switching servers first.",
    { href: string, serverId: string },
    ["href"],
  ),
  tool("capture", "Capture the main WebView as a PNG on macOS."),
];

type Params = { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };

async function call({ name, arguments: args = {} }: Params) {
  try {
    if (!name || !tools.some((tool) => tool.name === name)) throw new Error("Unknown Tokamaq tool.");
    const result = await runTool(name.slice("tokamaq_".length), args);
    if (Buffer.isBuffer(result)) {
      if (name === "tokamaq_export") {
        const limit = 64 * 1024;
        const tail = result.subarray(-limit - 1);
        const text = tail.length <= limit ? tail.toString() : tail.toString("utf8", tail.indexOf("\n") + 1);
        return { content: [{ type: "text", text }] };
      }
      return { content: [{ type: "image", mimeType: "image/png", data: result.toString("base64") }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(result) }], isError: !result.ok };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text }], isError: true };
  }
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

async function respond(line: string) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return { id: null, error: { code: -32700, message: "Parse error" } };
  }
  if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return { id: null, error: { code: -32600, message: "Invalid request" } };
  }
  const { id, method, params = {} } = request;
  if (id === undefined) return; // Notifications, including notifications/initialized.
  if (!params || typeof params !== "object" || Array.isArray(params))
    return { id, error: { code: -32602, message: "Invalid params" } };
  switch (method) {
    case "initialize":
      return {
        id,
        result: {
          protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: "tokamaq-devtools", version: "0.1.0-dev.1" },
        },
      };
    case "ping":
      return { id, result: {} };
    case "tools/list":
      return { id, result: { tools } };
    case "tools/call":
      return { id, result: await call(params) };
    default:
      return { id, error: { code: -32601, message: "Method not found" } };
  }
}

export async function serveMcp() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const response = await respond(line);
    if (response) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\n");
  }
}
