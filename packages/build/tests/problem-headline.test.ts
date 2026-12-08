import { expect, test } from "bun:test";
import { problemHeadline, withHeadline } from "../src/problem-headline";

const root = "/work/abc";
const output = [
  "430 |       const messages = error instanceof AggregateError ? error.errors : [error];",
  '435 |       throw new Error(diagnostics.join("\\n"), { cause: error });',
  "                      ^",
  "error: /work/abc/src/server/hello.ts:2:62: Unexpected end of file",
  "      at scanFiles (/tools/bundle.mjs:435:17)",
  "error: Build failed with 1 error:",
].join("\n");

test("a failed build is headed by its first error, not by the tool's source", () => {
  expect(problemHeadline(output, root)).toBe("src/server/hello.ts:2:62: Unexpected end of file");
  expect(withHeadline(output, root).split("\n")[0]).toBe("src/server/hello.ts:2:62: Unexpected end of file");
  expect(withHeadline(output, root)).toEndWith(output);
});

test("output without an error line, or already headed by it, is left as it is", () => {
  expect(withHeadline("Compiler exited with status 2", root)).toBe("Compiler exited with status 2");
  const headed = "src/a.ts:1:1: Bad\nmore";
  expect(withHeadline(`error: ${root}/src/a.ts:1:1: Bad\nmore`, root).split("\n")[0]).toBe(
    "src/a.ts:1:1: Bad",
  );
  expect(withHeadline(headed, root)).toBe(headed);
});
