import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build, workspace } from "../../../../e2e/fake-agent/harness.mjs";

export async function buildCheckout(plugins) {
  const root = join(plugins, "checkout");
  const src = join(root, "src/server");
  await mkdir(src, { recursive: true });
  await symlink(join(workspace, "app/node_modules"), join(root, "node_modules"), "dir");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "checkout", type: "module" }));
  await writeFile(
    join(root, "plugin.ts"),
    `
    import { definePlugin } from "@tokamaq/sdk";
    export default definePlugin({id:"checkout", version:"1.0.0"});
  `,
  );
  await writeFile(
    join(src, "schema.ts"),
    `
    import { table, schema, t } from "@tokamaq/sdk";
    export default schema({
      folders:table({root:t.string()}).runner(),
      output:table({text:t.string()}).runner().sync(),
      threads:table({title:t.string()}).server(),
    });
  `,
  );
  await writeFile(
    join(src, "publication.ts"),
    `
    import { server, v } from "@tokamaq/sdk";
    export const receive = server.internalMutation({
      args: {table:v.string(), record:v.any(), previous:v.any(), version:v.number()},
      handler: () => null,
    });
  `,
  );
  await writeFile(
    join(src, "folders.ts"),
    `
    import { runner, server, t } from "@tokamaq/sdk";
    import { internal } from "./_generated/internal";
    export const list = runner.query(({db}) => db.query("folders").collect());
    export const read = server.query(({db}) => db.query("output").collect());
    export const inspect = server.internalQuery(({db}) => db.query("output").collect());
    export const privateList = runner.internalQuery(({db}) => db.query("folders").collect());
    export const inspected = server.internalAction(async ctx =>
      ctx.runQuery(internal.folders.inspect, {}));
    export const check = runner.internalAction(async(ctx) => {
      const folders = await ctx.runQuery(internal.folders.privateList, {});
      const items = await ctx.runAction(internal.folders.inspected, {});
      if (folders.length !== items.length) throw new Error("Unpublished local result");
      return items.length;
    });
    export const verify = runner.action(async ctx => ctx.runAction(internal.folders.check, {}));
    export const secret = runner.internalMutation({
      args:{root:t.string()},
      handler:async({db}, input) => {
        await db.insert("folders", input);
        await db.insert("output", {text:"published"});
        return "written";
      },
    });
    export const attach = runner.action({
      args:{root:t.string()},
      handler:async(ctx, input) => {
        const result = await ctx.runMutation(internal.folders.secret, input);
        await ctx.flushPublications();
        return result;
      },
    });
  `,
  );
  await writeFile(join(src, "api.ts"), 'export {list, read, attach, verify} from "./folders";');
  build(root);
  return JSON.parse(await readFile(join(root, "dist/manifest.json"), "utf8"));
}
