// Runs the REAL sweep handler (plugins/ai/src/server/liveness.ts) over a small in-memory db.
// R=<folder holding tokamaq and tokamaq-plugins> bun --no-install queue-replay.mjs
import { plugin } from "bun";
const R = process.env.R;
const sdk = await import(R + "/tokamaq/packages/sdk/src/index.ts");
const agentTurn = await import(R + "/tokamaq/packages/sdk/src/agent-turn.ts");
plugin({
  name: "links",
  setup(b) {
    b.module("@tokamaq/sdk", () => ({
      exports: {
        ...sdk,
        createServer: () => {
          const raw = (d) => d;
          return { query: raw, mutation: raw, internalQuery: raw, internalMutation: raw };
        },
      },
      loader: "object",
    }));
    b.module("@tokamaq/sdk/agent-turn", () => ({ exports: agentTurn, loader: "object" }));
    const api = new Proxy({}, { get: (_, k) => k });
    for (const id of ["chat", "mcp", "code"])
      b.module(`plugin:${id}/server`, () => ({ exports: { api }, loader: "object" }));
  },
});
const { sweep } = await import(R + "/tokamaq-plugins/plugins/ai/src/server/liveness.ts");
let now = 1_000_000;
Date.now = () => now;
const T = {};
let ids = 0;
const rows = (n) => (T[n] ??= []);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function q(name, conds = [], dir = 1, fields = []) {
  const run = () =>
    rows(name)
      .filter((r) =>
        conds.every(([o, k, v]) =>
          o === "eq"
            ? r[k] === v
            : o === "gte"
              ? r[k] >= v
              : o === "gt"
                ? r[k] > v
                : o === "lt"
                  ? r[k] < v
                  : r[k] <= v,
        ),
      )
      .sort((a, b) => dir * (fields.reduce((c, f) => c || cmp(a[f], b[f]), 0) || cmp(a._id, b._id)))
      .map((r) => ({ ...r }));
  return {
    withIndex(ix, f) {
      const c = [];
      const rec = new Proxy({}, { get: (_, o) => (k, v) => (c.push([o, k, v]), rec) });
      f?.(rec);
      return q(name, c, dir, ix.replace(/^by_/, "").split("_"));
    },
    order: (d) => q(name, conds, d === "desc" ? -1 : 1, fields),
    collect: async () => run(),
    first: async () => run()[0] ?? null,
    take: async (n) => run().slice(0, n),
  };
}
const find = (id) =>
  Object.values(T)
    .flat()
    .find((r) => r._id === id);
const db = {
  query: (n) => q(n),
  get: async (id) => (find(id) ? { ...find(id) } : null),
  insert: async (n, r) => {
    const _id = String(++ids).padStart(4, "0");
    rows(n).push({ ...r, _id });
    return _id;
  },
  patch: async (id, p) => void Object.assign(find(id), p),
  replace: async (id, r) => {
    const o = find(id);
    for (const k in o) if (k !== "_id") delete o[k];
    Object.assign(o, r);
  },
  delete: async (id) => {
    for (const n in T) T[n] = T[n].filter((r) => r._id !== id);
  },
};
const ctx = { db, use: () => new Proxy({}, { get: () => async () => null }), auth: {} };
const s = (n) => (now - 1_000_000 === 0 ? 0 : (now - 1_000_000) / 1000);
const handler = sweep.handler ?? sweep;
const turn = (d, state, startedAt, x = {}) =>
  db.insert("turns", {
    threadId: "t",
    messageId: d + startedAt,
    sender: { id: d, name: d, device: d },
    agent: { id: "x", name: "x" },
    state,
    startedAt,
    ...x,
  });
// t=0 A's second message queued, t=1 B's queued, t=2 A's first message begins (startedAt reset by promoteQueued), t=60 it ends and A's app quits.
const base = now;
const a2 = await turn("A", "queued", base),
  b1 = await turn("B", "queued", base + 1000);
await turn("A", "done", base + 2000, { finishedAt: base + 60_000, replyId: "r" });
let headAt;
for (now = base + 5000; now <= base + 200_000; now += 5000) {
  await handler(ctx, {});
  if (!headAt && (await db.get(a2)).state === "interrupted") {
    headAt = now;
    console.log(`t=${(now - base) / 1000}s  A's stranded message settled; B's message becomes the head`);
  }
  if ((await db.get(b1)).state === "interrupted") {
    console.log(
      `t=${(now - base) / 1000}s  B's message INTERRUPTED "${(await db.get(b1)).error}" after ${(now - headAt) / 1000}s at the head (promise: 45s)`,
    );
    break;
  }
}
