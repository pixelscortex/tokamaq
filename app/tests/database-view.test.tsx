import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { screen } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";
import type { FieldSpec, PluginTableGroup } from "../src/host/database";
import { DataTable, EmptyGrid } from "../src/shell/database-grid";
import { RecordInspector } from "../src/shell/database-inspector";

const field = (name: string, typeLabel: string, refTarget?: string): FieldSpec => ({
  name,
  typeLabel,
  validator: "",
  optional: typeLabel.endsWith("?"),
  refTarget,
  indexedBy: [],
});
const fields = [
  field("_id", "id"),
  field("title", "string"),
  field("createdBy", "id<host/members>", "host/members"),
  field("archived", "boolean"),
  field("tags", "string[]"),
  field("updatedAt", "number"),
];
const row = {
  _id: "chat/threads:01j9k4m2",
  title: "Fix flaky session test on main",
  createdBy: "host/members:usr_01a9",
  archived: false,
  tags: ["ci", "flaky"],
  updatedAt: Date.now() - 120_000,
};
const groups: PluginTableGroup[] = [
  {
    id: "chat",
    title: "Chat",
    version: "0.4.2",
    tables: [
      { plugin: "chat", table: "threads", rowCount: 1, fields, indexes: [] },
      {
        plugin: "chat",
        table: "messages",
        rowCount: 14,
        fields: [field("threadId", "id<threads>", "threads")],
        indexes: [],
      },
    ],
  },
];

let warnings: unknown[][] = [];
let dispose: (() => void) | undefined;
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((...args) => void warnings.push(args));
});
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

test("the grid draws ids as keys, refs as chips that open their record, and relative times", async () => {
  const opened: string[] = [];
  const selected: unknown[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <DataTable
        fields={fields}
        rows={[row]}
        plugin="chat"
        sortField="updatedAt"
        order="desc"
        onSelectRow={(r) => selected.push(r)}
        onOpenRecord={(id) => opened.push(id)}
      />
    ),
    host,
  );
  flush();
  expect(screen.getByText("01j9k4m2")).toBeTruthy();
  expect(screen.getByText("2m ago")).toBeTruthy();
  expect(screen.getByText("2 items")).toBeTruthy();
  await userEvent.click(screen.getByTitle("Inspect host/members:usr_01a9"));
  expect(opened).toEqual(["host/members:usr_01a9"]);
  expect(selected).toEqual([]);
  await userEvent.click(screen.getByText("Fix flaky session test on main"));
  expect(selected).toEqual([row]);
  expect(warnings.filter((w) => String(w[0]).includes("STRICT_READ"))).toEqual([]);
});

test("a filter with no match offers the field's real values and a way out", async () => {
  const applied: unknown[] = [];
  let cleared = false;
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <EmptyGrid
        table="thread_viewers"
        total={318}
        filter={{ field: "role", op: "eq", value: "editor" }}
        distinctValues={[
          { value: "viewer", count: 221 },
          { value: "owner", count: 97 },
        ]}
        onClearFilter={() => (cleared = true)}
        onEditFilter={() => {}}
        onApplyValue={(f, v) => applied.push([f, v])}
      />
    ),
    host,
  );
  flush();
  expect(screen.getByText("No rows match this filter")).toBeTruthy();
  await userEvent.click(screen.getByText('"viewer"'));
  expect(applied).toEqual([["role", "viewer"]]);
  await userEvent.click(screen.getByText("Clear filter"));
  expect(cleared).toBe(true);
});

test("the inspector lists typed fields, resolves a ref's name and counts the records that point here", async () => {
  const opened: string[][] = [];
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <RecordInspector
        record={row}
        plugin="chat"
        table="threads"
        fields={fields}
        groups={groups}
        loading={false}
        lookups={{ label: async () => "SHighGamer HG", count: async () => 14 }}
        onClose={() => {}}
        onOpenRecord={() => {}}
        onOpenTable={(plugin, table, filter) => opened.push([plugin, table, filter.field, filter.value])}
      />
    ),
    host,
  );
  flush();
  expect(screen.getByText('"ci"')).toBeTruthy();
  expect(await screen.findByText("SHighGamer HG")).toBeTruthy();
  expect(await screen.findByText("14")).toBeTruthy();
  await userEvent.click(screen.getByText(".threadId"));
  expect(opened).toEqual([["chat", "messages", "threadId", "chat/threads:01j9k4m2"]]);
  expect(warnings.filter((w) => String(w[0]).includes("STRICT_READ"))).toEqual([]);
});
