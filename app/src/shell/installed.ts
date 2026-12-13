import { type PluginSource, readSource } from "../host/plugin-releases";
import { type PluginProblem, readPluginProblems } from "../plugins/adapter";

/** One row of Settings → Plugins: a loaded plugin or a folder the server skipped. */
export type InstalledPlugin =
  | {
      state: "loaded";
      key: string;
      name: string;
      id: string;
      version: string;
      description: string;
      depends: string[];
      localRunner: boolean;
      bundleHash?: string;
      folder: string;
      /** The GitHub repository and release it was installed from; absent when placed by hand. */
      source?: PluginSource;
    }
  | { state: "failed"; key: string; reason: string; folder: string };

export type LoadedPlugin = Extract<InstalledPlugin, { state: "loaded" }>;

export interface InstalledPlugins {
  /** Absolute path of the folder the server scans for plugin builds. */
  folder: string;
  plugins: InstalledPlugin[];
  problems: ReadonlyMap<string, PluginProblem>;
}

/**
 * Reads what this page needs from `GET /plugins` (packages/server/PLUGINS.md):
 * `pluginsFolder`, each plugin's `folder`, and the `skipped` reasons with their
 * `skippedFolders`, `source` when a release install recorded one, and the latest
 * `problems`. Loaded plugins come first in catalog order, then skipped ones by key.
 */
export function readInstalled(value: unknown): InstalledPlugins {
  const catalog = (value ?? {}) as {
    pluginsFolder?: unknown;
    plugins?: unknown;
    skipped?: unknown;
    skippedFolders?: unknown;
    problems?: unknown;
  };
  const text = (item: unknown) => (typeof item === "string" ? item : "");
  const record = (item: unknown) =>
    item && typeof item === "object" ? (item as Record<string, unknown>) : ({} as Record<string, unknown>);
  const loaded = (Array.isArray(catalog.plugins) ? catalog.plugins : []).flatMap(
    (item): InstalledPlugin[] => {
      const entry = record(item);
      const plugin = record(entry.plugin);
      const entries = record(entry.entries);
      const hashes = record(entry.hashes);
      const id = text(plugin.id) || text(entry.id);
      if (!id) return [];
      const source = readSource(entry.source);
      const rawDepends = plugin.depends;
      const depends = Array.isArray(rawDepends)
        ? rawDepends.filter((d): d is string => typeof d === "string")
        : rawDepends && typeof rawDepends === "object"
          ? Object.keys(rawDepends as Record<string, unknown>)
          : [];
      const bundleHash = text(hashes["local.js"]) || text(hashes["bundle.js"]) || undefined;
      return [
        {
          state: "loaded",
          key: id,
          id,
          name: text(plugin.name) || id,
          version: text(plugin.version),
          description: text(plugin.description),
          depends,
          localRunner: Boolean(entries.local),
          ...(bundleHash && { bundleHash }),
          folder: text(entry.folder),
          ...(source && { source }),
        },
      ];
    },
  );
  const folders = record(catalog.skippedFolders);
  const failed = Object.entries(record(catalog.skipped))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, reason]): InstalledPlugin => ({
      state: "failed",
      key,
      reason: text(reason),
      folder: text(folders[key]),
    }));
  return {
    folder: text(catalog.pluginsFolder),
    plugins: [...loaded, ...failed],
    problems: new Map(Object.entries(readPluginProblems(catalog.problems))),
  };
}
