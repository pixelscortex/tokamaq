// Pure helpers for the database viewer: record ids, type hints, times, counts, and the
// schema-level relations between tables. Nothing here touches the DOM or the server.
import type { FieldSpec, PluginTableGroup, TableSummary } from "../host/database";

const RECORD_ID_RE = /^(?:[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*\/)?[A-Za-z][A-Za-z0-9_]*:[A-Za-z0-9_-]+$/;

export function isRecordId(value: unknown): value is string {
  return typeof value === "string" && RECORD_ID_RE.test(value);
}

export function splitRecordId(id: string): { prefix: string; key: string } {
  const colon = id.indexOf(":");
  if (colon < 0) return { prefix: "", key: id };
  return { prefix: id.slice(0, colon + 1), key: id.slice(colon + 1) };
}

/**
 * A record id as Paper draws it: the table as a muted prefix, then the key. The plugin
 * is dropped when the record lives in the plugin being viewed or in the host, so
 * `chat/threads:01j9` reads `threads:01j9` inside Chat, `host/members:usr_01a9` reads
 * `members:usr_01a9`, and `code/projects:prj_7c2e` keeps its plugin.
 */
export function recordLabel(id: string, currentPlugin?: string): { prefix: string; key: string } {
  const { prefix, key } = splitRecordId(id);
  const slash = prefix.indexOf("/");
  const owner = prefix.slice(0, slash);
  if (slash > 0 && (owner === currentPlugin || owner === "host"))
    return { prefix: prefix.slice(slash + 1), key };
  return { prefix, key };
}

export function isTimestampField(fieldName: string, typeLabel?: string): boolean {
  if (typeLabel?.startsWith("timestamp")) return true;
  if (typeLabel && !typeLabel.startsWith("number") && typeLabel !== "any") return false;
  return (
    fieldName === "_creationTime" ||
    fieldName.endsWith("At") ||
    fieldName === "lastSeen" ||
    fieldName === "timestamp"
  );
}

/** The short type hint beside a column or field name: `ref`, `bool`, `json?`, `ts`. */
export function typeHint(field: Pick<FieldSpec, "name" | "typeLabel" | "refTarget">): string {
  const optional = field.typeLabel.endsWith("?");
  const base = optional ? field.typeLabel.slice(0, -1) : field.typeLabel;
  let hint = base;
  if (base === "id" && field.name === "_id") hint = "id";
  else if (base.startsWith("id<") || field.refTarget) hint = base.endsWith("[]") ? "ref[]" : "ref";
  else if (base === "boolean") hint = "bool";
  else if (base === "timestamp" || isTimestampField(field.name, field.typeLabel)) hint = "ts";
  else if (base === "object" || base.endsWith("[]")) hint = "json";
  return optional ? `${hint}?` : hint;
}

function validTime(value: unknown): Date | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 946_684_800_000) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const UNITS: [limit: number, size: number, short: string, long: string][] = [
  [60, 1, "s", "second"],
  [3600, 60, "m", "minute"],
  [86_400, 3600, "h", "hour"],
  [Infinity, 86_400, "d", "day"],
];

function relativeParts(value: unknown): { count: number; unit: (typeof UNITS)[number] } | undefined {
  const date = validTime(value);
  if (!date) return undefined;
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  const unit = UNITS.find(([limit]) => seconds < limit) ?? UNITS[3];
  return { count: Math.floor(seconds / unit[1]), unit };
}

/** "38s ago", "2m ago", "1d ago": the grid's relative time. Null when not a timestamp. */
export function formatShortTimestamp(value: unknown): string | null {
  const parts = relativeParts(value);
  return parts ? `${parts.count}${parts.unit[2]} ago` : null;
}

/** "2 minutes ago": the inspector's second line under a timestamp. */
export function formatLongRelative(value: unknown): string | undefined {
  const parts = relativeParts(value);
  if (!parts) return undefined;
  if (parts.count === 0 && parts.unit[2] === "s") return "just now";
  return `${parts.count} ${parts.unit[3]}${parts.count === 1 ? "" : "s"} ago`;
}

export function formatFullIso(value: unknown): string | undefined {
  return validTime(value)?.toISOString();
}

/** "2026-12-14 09:41:07.412Z": the ISO time with a space, as the inspector shows it. */
export function formatSpacedIso(value: unknown): string | undefined {
  return formatFullIso(value)?.replace("T", " ");
}

export function summarizeObject(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (value && typeof value === "object") {
    const count = Object.keys(value).length;
    return `{ ${count} key${count === 1 ? "" : "s"} }`;
  }
  return String(value);
}

export function formatFilterChipValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return `"${value}"`;
  return String(value);
}

/** 142, 3.4k, 1.2M: row counts in the sidebar. */
export function compactCount(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => {});
}

/** A ref target as `plugin/table`, read relative to the plugin that declared it. */
export function qualifyTarget(target: string, ownerPlugin: string): string {
  return target.includes("/") ? target : `${ownerPlugin}/${target}`;
}

/** An edge table links two records: its `from` and `to` refs, or its only two required refs. */
export function edgeEnds(table: TableSummary): { from: FieldSpec; to: FieldSpec } | undefined {
  const refs = table.fields.filter((field) => field.refTarget && !field.optional && field.name !== "_id");
  const from = refs.find((field) => field.name === "from");
  const to = refs.find((field) => field.name === "to");
  if (from && to) return { from, to };
  return refs.length === 2 ? { from: refs[0], to: refs[1] } : undefined;
}

export interface Relation {
  plugin: string;
  table: TableSummary;
  field: FieldSpec;
  edge: boolean;
}

/** Every field in every table whose ref points at `plugin/table`: the records that point here. */
export function reverseRelations(groups: PluginTableGroup[], plugin: string, table: string): Relation[] {
  const target = `${plugin}/${table}`;
  const out: Relation[] = [];
  for (const group of groups) {
    for (const candidate of group.tables) {
      for (const field of candidate.fields) {
        if (field.refTarget && qualifyTarget(field.refTarget, group.id) === target)
          out.push({ plugin: group.id, table: candidate, field, edge: Boolean(edgeEnds(candidate)) });
      }
    }
  }
  return out;
}

/** A table's name as seen from `currentPlugin`: bare inside it, `plugin/table` outside. */
export function tableName(plugin: string, table: string, currentPlugin: string): string {
  return plugin === currentPlugin ? table : `${plugin}/${table}`;
}

/** The field a record is best known by, for the line under a ref chip. */
export function displayLabel(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  for (const key of ["name", "title", "memberName", "label", "email"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

const OP_LABEL: Record<string, string> = {
  eq: "=",
  neq: "≠",
  contains: "contains",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
};

/** A filter operator as the query bar writes it: `=`, `≠`, `contains`, `≥`. */
export function opLabel(op: string): string {
  return OP_LABEL[op] ?? op;
}

/** Detail the inspector reads lazily: a referenced record's name and a relation's count. */
export interface InspectorLookups {
  label: (id: string) => Promise<string | undefined>;
  count: (plugin: string, table: string, field: string, value: string) => Promise<number | undefined>;
}
