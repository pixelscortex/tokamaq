import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build, workspace } from "../fake-agent/harness.mjs";

// One deterministic producer, one row per attempt, no external model or account.
export async function buildProbe(plugins) {
  const root = join(plugins, "probe");
  const src = join(root, "src/server");
  await mkdir(src, { recursive: true });
  await symlink(join(workspace, "app/node_modules"), join(root, "node_modules"), "dir");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "probe", type: "module" }));
  await writeFile(
    join(root, "plugin.ts"),
    `
    import { definePlugin } from "@tokamaq/sdk";
    export default definePlugin({id:"probe", version:"1.0.0"});
  `,
  );
  await writeFile(
    join(src, "schema.ts"),
    `
    import { table, schema, t } from "@tokamaq/sdk";
    export default schema({
      output: table({text:t.string(), step:t.number(), producer:t.string(), reject:t.boolean()}).runner().sync({allowUpdate:true}),
      received: table({step:t.number()}).server(),
    });
  `,
  );
  await writeFile(
    join(src, "publication.ts"),
    `
    import { fail, server, v } from "@tokamaq/sdk";
    export const receive = server.internalMutation({
      args: {table:v.string(), record:v.any(), previous:v.any(), version:v.number()},
      handler: async ({db}, {version, record}) => {
        await db.insert("received", {step:version});
        if ((record as {reject:boolean}).reject) return fail("declined");
        return null;
      },
    });
  `,
  );
  await writeFile(
    join(src, "reply.ts"),
    `
    import { runner, server, t } from "@tokamaq/sdk";
    export const advance = runner.mutation({
      args:{text:t.string(), step:t.number(), reject:t.boolean()},
      handler: async ({db, auth}, input) => {
        const [row] = await db.query("output").collect();
        if (row) await db.patch("output", row._id, input);
        else await db.insert("output", {...input, producer:auth.device.id});
        return input.step;
      },
    });
    export const local = runner.query(async ({db}) => {
      const [row] = await db.query("output").collect();
      return row ? {key:"attempt", writer:row._id, producer:row.producer, version:row.step, value:row.text} : null;
    });
    export const shared = server.query(async ({db}) => {
      const [row] = await db.query("output").collect();
      return row ? {key:"attempt", producer:row.producer, version:row.step, value:row.text} : null;
    });
    export const receipts = server.query(({db}) => db.query("received").collect());
  `,
  );
  await writeFile(join(src, "api.ts"), 'export {advance, local, shared, receipts} from "./reply";');
  build(root);
  return join(src, "_generated/api.ts");
}
