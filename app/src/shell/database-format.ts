const RECORD_ID_RE = /^(?:[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*\/)?[A-Za-z][A-Za-z0-9_]*:[A-Za-z0-9_-]+$/;

export function isRecordId(value: unknown): value is string {
  return typeof value === "string" && RECORD_ID_RE.test(value);
}

export function splitRecordId(id: string): { prefix: string; key: string } {
  const colon = id.indexOf(":");
  if (colon < 0) return { prefix: "", key: id };
  return { prefix: id.slice(0, colon + 1), key: id.slice(colon + 1) };
}

export function isTimestampField(fieldName: string, typeLabel?: string): boolean {
  if (typeLabel?.startsWith("timestamp")) return true;
  return (
    fieldName === "_creationTime" ||
    fieldName.endsWith("At") ||
    fieldName === "lastSeen" ||
    fieldName === "timestamp"
  );
}

export function formatShortTimestamp(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 946_684_800_000) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const now = Date.now();
  const diffSec = Math.floor((now - value) / 1000);
  if (diffSec >= 0 && diffSec < 60) return "just now";
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec >= 3600 && diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  const month = date.toLocaleString("en-US", { month: "short" });
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${month} ${day} ${hh}:${mm}`;
}

export function formatFullIso(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function summarizeObject(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length} item${value.length === 1 ? "" : "s"}]`;
  if (value && typeof value === "object") {
    const count = Object.keys(value).length;
    return `{${count} key${count === 1 ? "" : "s"}}`;
  }
  return String(value);
}

export function formatFilterChipValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return `"${value}"`;
  return String(value);
}

export function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => {});
}
