import { expect, test } from "bun:test";
import { action, createRegistry, functionMetadata, mutation, query } from "../src/index.ts";

test("function metadata keeps optional descriptions and rejects more than 1024 UTF-8 bytes", () => {
  const functions = createRegistry({
    records: {
      read: query({ description: "Read a record", handler: () => null }),
      save: mutation({ handler: () => null }),
      move: action({ on: "caller", description: "🪟".repeat(256), handler: () => null }),
    },
  });
  const metadata = functionMetadata(functions);
  expect(metadata.find(({ name }) => name === "records:read").description).toBe("Read a record");
  expect(metadata.find(({ name }) => name === "records:save")).not.toHaveProperty("description");
  expect(metadata.find(({ name }) => name === "records:move").description).toHaveLength(512);
  expect(() => query({ description: "🪟".repeat(257), handler: () => null })).toThrow("1024 UTF-8 bytes");
});
