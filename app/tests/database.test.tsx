import { describe, expect, it } from "vitest";
import {
  formatFilterChipValue,
  formatFullIso,
  formatShortTimestamp,
  isRecordId,
  isTimestampField,
  splitRecordId,
  summarizeObject,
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
    expect(formatShortTimestamp(now - 5_000)).toBe("just now");
    expect(formatShortTimestamp(now - 120_000)).toBe("2m ago");
    expect(formatShortTimestamp(123)).toBeNull();
    expect(formatFullIso(1_700_000_000_000)).toBe("2023-11-14T22:13:20.000Z");
    expect(summarizeObject([1, 2, 3])).toBe("[3 items]");
    expect(summarizeObject({ a: 1 })).toBe("{1 key}");
    expect(formatFilterChipValue(null)).toBe("null");
    expect(formatFilterChipValue("owner")).toBe('"owner"');
  });
});
