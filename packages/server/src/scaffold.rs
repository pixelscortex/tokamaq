use std::{fs, path::Path};

/// The skill `plugin create` writes into every new plugin. It is the same file
/// `npx skills add pixelscortex/tokamaq` installs, so the two cannot drift.
const SKILL: &str = include_str!("../../../skills/develop-tokamaq-plugin/SKILL.md");

/// Create source only. The normal builder generates the installable artifact.
///
/// The plugin uses the public package names: no `@tokamaq/*`
/// dependency (that repository's `setup.sh` links them) and configs that
/// extend Tokamaq's packages by name, so it builds there without edits.
pub(crate) fn create(folder: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let id = folder
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Expected a plugin folder with a lowercase identifier")?;
    server::data::DataSpace::plugin(id)?;
    if matches!(id, "auth" | "tokamaq.host") {
        return Err(format!("The plugin id {id} is reserved").into());
    }
    // Reserve the destination before writing so an existing plugin cannot be overwritten.
    fs::create_dir(folder)?;
    fs::create_dir_all(folder.join("src/server"))?;
    fs::create_dir_all(folder.join("src/client"))?;
    let package = serde_json::json!({
        "name": id,
        "version": "0.1.0",
        "private": true,
        "type": "module"
    });
    let files = [
        (
            "package.json",
            format!("{}\n", serde_json::to_string_pretty(&package)?),
        ),
        (
            "plugin.ts",
            format!(
                "import {{ definePlugin }} from \"@tokamaq/sdk\";\n\nexport default definePlugin({{ id: {id:?}, version: \"0.1.0\", permissions: [] }});\n"
            ),
        ),
        (
            "tsconfig.json",
            "{\n  \"extends\": \"./src/client/tsconfig.json\",\n  \"include\": [\"plugin.ts\", \"src/server/**/*.ts\"],\n  \"exclude\": [\"src/client\"]\n}\n".into(),
        ),
        (
            "src/server/tsconfig.json",
            "{\n  \"extends\": \"@tokamaq/sdk/tsconfig.server.json\",\n  \"include\": [\"**/*.ts\"]\n}\n".into(),
        ),
        (
            "src/server/schema.ts",
            concat!(
                "import { schema, table, t } from \"@tokamaq/sdk\";\n\n",
                "export const threads = table({\n",
                "  title: t.string(),\n",
                "  ownerId: t.string(),\n",
                "}).server();\n\n",
                "export const checkouts = table({\n",
                "  threadId: t.id(threads),\n",
                "  root: t.string(),\n",
                "})\n",
                "  .index((f) => [f.threadId])\n",
                "  .runner();\n\n",
                "export const replies = table({\n",
                "  threadId: t.id(threads),\n",
                "  text: t.string(),\n",
                "  version: t.number(),\n",
                "  producer: t.string(),\n",
                "})\n",
                "  .index((f) => [f.threadId])\n",
                "  .runner()\n",
                "  .sync();\n\n",
                "export default schema({ threads, checkouts, replies });\n",
            )
            .into(),
        ),
        (
            "src/server/threads.ts",
            concat!(
                "import { createServer, fail, t } from \"@tokamaq/sdk\";\n",
                "import appSchema from \"./schema\";\n\n",
                "const server = createServer(appSchema);\n\n",
                "export const list = server.query(async (ctx) => {\n",
                "  const rows = await ctx.db.threads.order(\"desc\").collect();\n",
                "  return rows.filter((row) => row.ownerId === ctx.auth.user.id);\n",
                "});\n\n",
                "export const create = server.mutation({\n",
                "  args: { title: t.string() },\n",
                "  async handler(ctx, { title }) {\n",
                "    const trimmed = title.trim();\n",
                "    if (!trimmed) return fail(\"invalid_title\", { message: \"Title is required\" });\n",
                "    return ctx.db.threads.insert({ title: trimmed, ownerId: ctx.auth.user.id });\n",
                "  },\n",
                "});\n",
            )
            .into(),
        ),
        (
            "src/server/checkouts.ts",
            concat!(
                "import { createRunner, fail, t } from \"@tokamaq/sdk\";\n",
                "import appSchema, { threads } from \"./schema\";\n\n",
                "const runner = createRunner(appSchema);\n\n",
                "export const forThread = runner.query({\n",
                "  args: { threadId: t.id(threads) },\n",
                "  async handler(ctx, { threadId }) {\n",
                "    return ctx.db.checkouts.withIndex(\"by_threadId\", (q) => q.eq(\"threadId\", threadId)).first();\n",
                "  },\n",
                "});\n\n",
                "export const attach = runner.mutation({\n",
                "  args: { threadId: t.id(threads), root: t.string() },\n",
                "  async handler(ctx, { threadId, root }) {\n",
                "    const trimmed = root.trim();\n",
                "    if (!trimmed) return fail(\"invalid_root\", { message: \"Checkout path is required\" });\n",
                "    const existing = await ctx.db.checkouts.withIndex(\"by_threadId\", (q) => q.eq(\"threadId\", threadId)).first();\n",
                "    if (existing) {\n",
                "      await ctx.db.checkouts.patch(existing._id, { root: trimmed });\n",
                "      return existing._id;\n",
                "    }\n",
                "    return ctx.db.checkouts.insert({ threadId, root: trimmed });\n",
                "  },\n",
                "});\n",
            )
            .into(),
        ),
        (
            "src/server/replies.ts",
            concat!(
                "import { createRunner, createServer, fail, t, type PublishedValue, type LocalPublishedValue } from \"@tokamaq/sdk\";\n",
                "import appSchema, { threads } from \"./schema\";\n\n",
                "const runner = createRunner(appSchema);\n",
                "const server = createServer(appSchema);\n",
                "export interface ReplyView {\n",
                "  readonly text: string;\n",
                "}\n\n",
                "export const local = runner.query({\n",
                "  args: { threadId: t.id(threads) },\n",
                "  async handler(ctx, { threadId }): Promise<LocalPublishedValue<ReplyView> | null> {\n",
                "    const row = await ctx.db.replies.withIndex(\"by_threadId\", (q) => q.eq(\"threadId\", threadId)).first();\n",
                "    if (!row) return null;\n",
                "    return { key: String(row._id), writer: row._id, version: row.version, producer: row.producer, value: { text: row.text } };\n",
                "  },\n",
                "});\n\n",
                "export const shared = server.query({\n",
                "  args: { threadId: t.id(threads) },\n",
                "  async handler(ctx, { threadId }): Promise<PublishedValue<ReplyView> | null> {\n",
                "    const thread = await ctx.db.threads.get(threadId);\n",
                "    if (!thread || thread.ownerId !== ctx.auth.user.id) return null;\n",
                "    const row = await ctx.db.replies.withIndex(\"by_threadId\", (q) => q.eq(\"threadId\", threadId)).first();\n",
                "    if (!row) return null;\n",
                "    return { key: String(row._id), version: row.version, producer: row.producer, value: { text: row.text } };\n",
                "  },\n",
                "});\n\n",
                "export const save = runner.mutation({\n",
                "  args: { threadId: t.id(threads), text: t.string() },\n",
                "  async handler(ctx, { threadId, text }) {\n",
                "    const trimmed = text.trim();\n",
                "    if (!trimmed) return fail(\"invalid_reply\", { message: \"Reply text is required\" });\n",
                "    const existing = await ctx.db.replies.withIndex(\"by_threadId\", (q) => q.eq(\"threadId\", threadId)).first();\n",
                "    if (existing) {\n",
                "      await ctx.db.replies.patch(existing._id, { text: trimmed, version: existing.version + 1 });\n",
                "      return existing._id;\n",
                "    }\n",
                "    return ctx.db.replies.insert({ threadId, text: trimmed, version: 1, producer: ctx.auth.device.id });\n",
                "  },\n",
                "});\n",
            )
            .into(),
        ),
        (
            "src/server/publication.ts",
            concat!(
                "import { createServer, fail, t } from \"@tokamaq/sdk\";\n",
                "import appSchema, { threads } from \"./schema\";\n\n",
                "const server = createServer(appSchema);\n\n",
                "// Mandatory private receiver for one-way Runner -> Server publication.\n",
                "export const receive = server.internalMutation({\n",
                "  args: {\n",
                "    table: t.string(),\n",
                "    record: t.object({\n",
                "      _id: t.string(),\n",
                "      _creationTime: t.number(),\n",
                "      threadId: t.id(threads),\n",
                "      text: t.string(),\n",
                "      version: t.number(),\n",
                "      producer: t.string(),\n",
                "    }),\n",
                "    previous: t.union(t.any(), t.null()),\n",
                "    version: t.number(),\n",
                "  },\n",
                "  async handler(ctx, { table, record, version }) {\n",
                "    if (table !== \"replies\") {\n",
                "      return fail(\"unexpected_table\", { table });\n",
                "    }\n",
                "    const thread = await ctx.db.threads.get(record.threadId);\n",
                "    if (!thread || thread.ownerId !== ctx.auth.user.id || record.producer !== ctx.auth.device.id || record.version !== version) {\n",
                "      return fail(\"unauthorized\", { threadId: record.threadId });\n",
                "    }\n",
                "    return null;\n",
                "  },\n",
                "});\n",
            )
            .into(),
        ),
        (
            "src/client/tsconfig.json",
            "{\n  \"extends\": \"@tokamaq/sdk/tsconfig.window.json\",\n  \"include\": [\"**/*.ts\", \"**/*.tsx\"]\n}\n".into(),
        ),
        (
            "src/client/styles.css",
            "@import \"tailwindcss/utilities.css\" layer(utilities);\n@import \"@tokamaq/ui/theme.css\" reference;\n@source \"./\";\n".into(),
        ),
        (
            "src/client/api.tsx",
            format!(
                concat!(
                    "import {{ For, Show }} from \"solid-js\";\n",
                    "import {{ isFailure, published, type Id }} from \"@tokamaq/sdk\";\n",
                    "import {{ state, useMutation, useQuery, view }} from \"@tokamaq/sdk/client\";\n",
                    "import {{ api }} from \"../server/_generated/api\";\n\n",
                    "const selectedThreadId = state<Id<\"threads\"> | null>(null);\n",
                    "const replyForThread = published(api.replies.local, api.replies.shared);\n\n",
                    "export const Home = view({{ route: \"/\", title: {id:?} }}, () => {{\n",
                    "  const threads = useQuery(api.threads.list);\n",
                    "  const createThread = useMutation(api.threads.create);\n",
                    "  const activeThreadId = () => selectedThreadId() ?? threads()?.[0]?._id ?? null;\n",
                    "  const checkout = useQuery(\n",
                    "    api.checkouts.forThread,\n",
                    "    () => {{\n",
                    "      const threadId = activeThreadId();\n",
                    "      return threadId ? {{ threadId }} : null;\n",
                    "    }},\n",
                    "    {{ on: \"caller\" }},\n",
                    "  );\n",
                    "  const reply = useQuery(replyForThread, () => {{\n",
                    "    const threadId = activeThreadId();\n",
                    "    return threadId ? {{ threadId }} : null;\n",
                    "  }});\n\n",
                    "  return (\n",
                    "    <section aria-label={id:?} class=\"flex flex-col gap-3 p-8\">\n",
                    "      <button\n",
                    "        type=\"button\"\n",
                    "        data-part=\"new-thread\"\n",
                    "        onClick={{() =>\n",
                    "          void createThread({{ title: \"New thread\" }}).then((result) => {{\n",
                    "            if (!isFailure(result)) selectedThreadId.set(result);\n",
                    "          }})\n",
                    "        }}\n",
                    "      >\n",
                    "        New thread\n",
                    "      </button>\n",
                    "      <ul data-part=\"threads\">\n",
                    "        <For each={{threads() ?? []}}>\n",
                    "          {{(thread) => (\n",
                    "            <li>\n",
                    "              <button type=\"button\" onClick={{() => selectedThreadId.set(thread._id)}}>\n",
                    "                {{thread.title}}\n",
                    "              </button>\n",
                    "            </li>\n",
                    "          )}}\n",
                    "        </For>\n",
                    "      </ul>\n",
                    "      <Show when={{activeThreadId()}}>\n",
                    "        <p data-part=\"checkout\" class=\"text-row text-ink-2\">\n",
                    "          {{checkout()?.root ?? \"No local checkout\"}}\n",
                    "        </p>\n",
                    "        <p data-part=\"reply\" role=\"status\" class=\"text-row text-ink-2\">\n",
                    "          {{reply()?.text ?? \"No published reply yet\"}}\n",
                    "        </p>\n",
                    "      </Show>\n",
                    "    </section>\n",
                    "  );\n",
                    "}});\n",
                ),
                id = id,
            ),
        ),
        (
            "DESIGN.md",
            format!(
                concat!(
                    "# {id}\n\n",
                    "## Screens\n\n",
                    "- **Home** (route `/`): server thread list with window selection, local Runner checkout (`checkouts.forThread`), and opted-in published reply (`published(replies.local, replies.shared)`).\n\n",
                    "## If you change X, check Y\n\n",
                    "Nothing depends on `{id}` yet.\n",
                ),
                id = id,
            ),
        ),
        ("SKILL.md", SKILL.into()),
    ];
    for (path, contents) in files {
        fs::write(folder.join(path), contents)?;
    }
    println!("Created plugin {id} at {}", folder.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::create;
    use std::{
        fs,
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn temp_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tokamaq-scaffold-{label}-{nonce}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn creates_v2_plugin_layout() {
        let base = temp_dir("ok");
        let plugin = base.join("demo");
        create(&plugin).expect("scaffold should succeed");

        for rel in [
            "package.json",
            "plugin.ts",
            "tsconfig.json",
            "src/server/tsconfig.json",
            "src/server/schema.ts",
            "src/server/threads.ts",
            "src/server/checkouts.ts",
            "src/server/replies.ts",
            "src/server/publication.ts",
            "src/client/tsconfig.json",
            "src/client/styles.css",
            "src/client/api.tsx",
            "DESIGN.md",
            "SKILL.md",
        ] {
            assert!(plugin.join(rel).is_file(), "missing {rel}");
        }

        let schema = fs::read_to_string(plugin.join("src/server/schema.ts")).unwrap();
        assert!(schema.contains(".server()"));
        assert!(schema.contains(".runner()"));
        assert!(schema.contains(".sync()"));

        let publication = fs::read_to_string(plugin.join("src/server/publication.ts")).unwrap();
        assert!(publication.contains("server.internalMutation"));
        assert!(publication.contains("ctx.auth.user.id"));

        let client = fs::read_to_string(plugin.join("src/client/api.tsx")).unwrap();
        assert!(client.contains("published(api.replies.local, api.replies.shared)"));
        assert!(client.contains("state<Id<\"threads\"> | null>(null)"));

        // Existing folder must not be overwritten.
        assert!(create(&plugin).is_err());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_reserved_and_invalid_ids() {
        let base = temp_dir("bad");
        assert!(create(&base.join("auth")).is_err());
        assert!(create(&base.join("tokamaq.host")).is_err());
        assert!(create(&base.join("BadName")).is_err());
        let _ = fs::remove_dir_all(&base);
    }
}
