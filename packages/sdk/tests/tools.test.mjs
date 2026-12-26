import { expect, test } from "bun:test";
import {
  action,
  createApi,
  createRegistry,
  functionMetadata,
  internalQuery,
  markTools,
  mcp,
  mutation,
  query,
} from "../src/index.ts";

const functions = functionMetadata(
  createRegistry({
    notes: {
      read: query({ description: "Read a note", handler: () => null }),
      remove: mutation({ handler: () => null }),
      secret: internalQuery({ description: "Hidden", handler: () => null }),
      send: action({ description: "Send a note", handler: () => null }),
    },
  }),
);
const api = createApi("notebook");
const mark = (...sets) =>
  markTools({ mcp: Object.fromEntries(sets.map((set, i) => [`s${i}`, set])) }, functions, "notebook");

test("only registered functions carry a tool name", () => {
  const marked = mark(mcp.register({ read: api.notes.read, send: api.notes.send }));
  expect(marked.map(({ name, tool }) => [name, tool])).toEqual([
    ["notes:read", "read"],
    ["notes:remove", undefined],
    ["notes:secret", undefined],
    ["notes:send", "send"],
  ]);
  expect(marked[1]).not.toHaveProperty("tool");
});

test("a plugin that offers an unusable tool is refused", () => {
  const refuses = (tools, message) => expect(() => mark(mcp.register(tools))).toThrow(message);
  refuses({ remove: api.notes.remove }, "needs a description");
  refuses({ secret: api.notes.secret }, "public functions");
  refuses({ gone: api.notes.gone }, "public functions");
  refuses({ theirs: createApi("chat").notes.read }, "public functions");
  refuses({ "no spaces": api.notes.read }, "Invalid tool name");
  refuses({ a: api.notes.read, b: api.notes.read }, "two tools");
  expect(() => mark(mcp.register({ read: api.notes.read }), mcp.register({ read: api.notes.send }))).toThrow(
    "registered twice",
  );
});

test("a foreign reference cannot match a nested local module", () => {
  const nested = [{ ...functions[0], name: "chat/notes:read" }];
  const tools = mcp.register({ read: createApi("chat").notes.read });
  expect(() => markTools({ mcp: { tools } }, nested, "notebook")).toThrow("public functions");
});

test("only split action descriptors defer description checks to the action host", () => {
  const tools = mcp.register({ send: api.notes.send });
  const actions = [{ ...functions[3], description: " " }];
  expect(() => markTools({ mcp: { tools } }, actions, "notebook")).toThrow("needs a description");
  expect(markTools({ mcp: { tools } }, actions, "notebook", true)[0].tool).toBe("send");
});
