#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runTool } from "./client.ts";
import { serveMcp } from "./mcp.ts";

const usage = `Usage: tokamaq-devtools <command>
  health
  explain [--region <name>]
  events [--after <n>] [--limit <n>] [--source ui|rust|all]
  export [--out <path.jsonl>]  (defaults to stdout)
  snapshot
  query [--text <text>] [--within <ref>] [--kind <kind>]
  act '<json-steps-array>'
  navigate <href> [--server <id>]
  capture [--out <path.png>]  (defaults to stdout)
  mcp
  skill
`;

const flags: Record<string, string[]> = {
  health: [],
  explain: ["region"],
  events: ["after", "limit", "source"],
  export: ["out"],
  snapshot: [],
  query: ["text", "within", "kind"],
  act: [],
  navigate: ["server"],
  capture: ["out"],
  mcp: [],
  skill: [],
};

function parse(command: string, args: string[]): Record<string, unknown> {
  if (!Object.hasOwn(flags, command)) throw new Error(usage);
  const positional = command === "navigate" || command === "act";
  const { values, positionals } = parseArgs({
    args,
    options: Object.fromEntries(flags[command].map((flag) => [flag, { type: "string" }])),
    allowPositionals: positional,
  });
  if (positionals.length !== (positional ? 1 : 0)) throw new Error(usage);
  const input: Record<string, unknown> = { ...values };
  if (command === "act") input.steps = JSON.parse(positionals[0]);
  if (command === "navigate") return { href: positionals[0], serverId: values.server };
  for (const key of ["after", "limit"]) {
    if (values[key] !== undefined) input[key] = Number(values[key]);
  }
  return input;
}

async function main([command, ...args]: string[]) {
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage);
    return;
  }
  const input = parse(command, args);
  if (command === "mcp") return serveMcp();
  if (command === "skill") {
    process.stdout.write(readFileSync(new URL("../SKILL.md", import.meta.url)));
    return;
  }
  const result = await runTool(command, input);
  if (Buffer.isBuffer(result)) {
    if (typeof input.out === "string") writeFileSync(input.out, result, { mode: 0o600 });
    else process.stdout.write(result);
    return;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (!result.ok) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
