import { describe, expect, it } from "vitest";
import type { PluginTableGroup } from "../src/host/database";
import {
  compactCount,
  edgeEnds,
  formatFilterChipValue,
  formatFullIso,
  formatShortTimestamp,
  isRecordId,
  isTimestampField,
  recordLabel,
  reverseRelations,
  splitRecordId,
  summarizeObject,
  typeHint,
} from "../src/shell/database-format";
import { shellIcons } from "../src/shell/icons";
import { isShellPage, shellPages } from "../src/shell/pages";

describe("Database viewer formatting and shell registration", () => {
  it("registers /settings/database as a shell page with a database icon", () => {
    expect(shellPages.database.route).toBe("/settings/database");
    expect(shellPages.database.icon).toBe(shellIcons.database);
    expect(isShellPage("/settings/database")).toBe(true);
  });

  it("recognises plugin-qualified and unqualified record ids", () => {
    expect(isRecordId("chat/threads:01j9k4m2")).toBe(true);
    expect(isRecordId("host/members:user_abc-1")).toBe(true);
    expect(isRecordId("threads:abc123")).toBe(true);
    expect(isRecordId("https://example.com")).toBe(false);
    expect(isRecordId("not an id")).toBe(false);
    expect(splitRecordId("chat/threads:01j9k4m2")).toEqual({
      prefix: "chat/threads:",
      key: "01j9k4m2",
    });
  });

  it("formats timestamps, objects, and filter chip values safely", () => {
    expect(isTimestampField("_creationTime")).toBe(true);
    expect(isTimestampField("updatedAt")).toBe(true);
    expect(isTimestampField("title")).toBe(false);
    const now = Date.now();
    expect(formatShortTimestamp(now - 38_000)).toBe("38s ago");
    expect(formatShortTimestamp(now - 120_000)).toBe("2m ago");
    expect(formatShortTimestamp(123)).toBeNull();
    expect(formatFullIso(1_700_000_000_000)).toBe("2023-11-14T22:13:20.000Z");
    expect(summarizeObject([1, 2, 3])).toBe("3 items");
    expect(summarizeObject({ a: 1 })).toBe("{ 1 key }");
    expect(compactCount(3400)).toBe("3.4k");
    expect(compactCount(142)).toBe("142");
    expect(formatFilterChipValue(null)).toBe("null");
    expect(formatFilterChipValue("owner")).toBe('"owner"');
  });

  it("draws record ids relative to the plugin being viewed", () => {
    expect(recordLabel("chat/threads:01j9k4m2", "chat")).toEqual({ prefix: "threads:", key: "01j9k4m2" });
    expect(recordLabel("host/members:usr_01a9", "chat")).toEqual({ prefix: "members:", key: "usr_01a9" });
    expect(recordLabel("code/projects:prj_7c2e", "chat")).toEqual({
      prefix: "code/projects:",
      key: "prj_7c2e",
    });
  });

  it("names column types the way the grid header shows them", () => {
    const field = (name: string, typeLabel: string, refTarget?: string) => ({ name, typeLabel, refTarget });
    expect(typeHint(field("_id", "id"))).toBe("id");
    expect(typeHint(field("createdBy", "id<host/members>", "host/members"))).toBe("ref");
    expect(typeHint(field("archived", "boolean"))).toBe("bool");
    expect(typeHint(field("updatedAt", "number"))).toBe("ts");
    expect(typeHint(field("lastSeen", "timestamp?"))).toBe("ts?");
    expect(typeHint(field("tags", "string[]"))).toBe("json");
    expect(typeHint(field("summary", "string?"))).toBe("string?");
  });

  it("finds edge tables and the refs that point at a table", () => {
    const ref = (name: string, refTarget: string) => ({
      name,
      typeLabel: `id<${refTarget}>`,
      validator: "",
      optional: false,
      refTarget,
      indexedBy: [],
    });
    const viewers = {
      plugin: "chat",
      table: "thread_viewers",
      rowCount: 3,
      indexes: [],
      fields: [ref("from", "host/members"), ref("to", "threads")],
    };
    const messages = {
      plugin: "chat",
      table: "messages",
      rowCount: 9,
      indexes: [],
      fields: [ref("threadId", "threads")],
    };
    const groups: PluginTableGroup[] = [{ id: "chat", title: "Chat", tables: [viewers, messages] }];
    expect(edgeEnds(viewers)?.to.name).toBe("to");
    expect(edgeEnds(messages)).toBeUndefined();
    const into = reverseRelations(groups, "chat", "threads").map(
      (r) => `${r.table.table}.${r.field.name}:${r.edge}`,
    );
    expect(into).toEqual(["thread_viewers.to:true", "messages.threadId:false"]);
  });
});
