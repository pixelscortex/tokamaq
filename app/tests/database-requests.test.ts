import { waitFor } from "@testing-library/dom";
import { createRoot, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { getRecentUiEvents } from "../src/devtools/recorder";
import { fetchDatabaseTables } from "../src/host/database";
import { useDatabaseState } from "../src/shell/database-state";

const endpoint = { http: "http://localhost:9000", ws: "ws://localhost:9000/ws", token: "private-key" };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("database diagnostics keep the original status and exclude credentials", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response("not JSON"))
    .mockRejectedValueOnce(new Error("Bad token " + endpoint.token));
  vi.stubGlobal("fetch", request);
  const signal = new AbortController().signal;
  const result = await fetchDatabaseTables(endpoint, signal);
  expect(result).toMatchObject({ ok: false, forbidden: true });
  await fetchDatabaseTables(endpoint, signal);
  await fetchDatabaseTables(endpoint, signal);
  const events = getRecentUiEvents().slice(-6);
  expect(events[0]).toMatchObject({
    kind: "op.start",
    region: "shell.database",
    detail: { path: "/database/tables", origin: endpoint.http, hasToken: true },
  });
  expect(events[1]).toMatchObject({
    kind: "op.end",
    opId: events[0].opId,
    status: 401,
    durationMs: expect.any(Number),
  });
  expect(events[3]).toMatchObject({ kind: "op.error", status: 200, message: expect.any(String) });
  expect(events[5]).toMatchObject({ kind: "op.error", message: "Bad token [redacted]" });
  expect(JSON.stringify(events)).not.toContain(endpoint.token);
});

test("database diagnostics distinguish caller cancellation from timeouts", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    (_url: URL, { signal }: RequestInit) =>
      new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
  );
  const controller = new AbortController();
  const first = fetchDatabaseTables(endpoint, controller.signal);
  controller.abort();
  await first;
  const second = fetchDatabaseTables(endpoint, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(15_000);
  await second;
  const events = getRecentUiEvents();
  expect(events.at(-3)).toMatchObject({ kind: "op.abort", message: "Aborted by caller" });
  expect(events.at(-1)).toMatchObject({ kind: "op.abort", message: "Request timed out" });
});

test("a late page cannot replace rows from a new filter, even if fetch ignores cancellation", async () => {
  let reply!: (response: Response) => void;
  let pageSignal!: AbortSignal;
  vi.stubGlobal("fetch", (url: URL, { signal }: { signal: AbortSignal }) => {
    if (url.pathname === "/database/tables")
      return Response.json({ groups: [{ id: "p", tables: [{ table: "notes" }] }] });
    if (url.searchParams.get("offset") === "1") {
      pageSignal = signal;
      return new Promise<Response>((resolve) => (reply = resolve));
    }
    const name = url.searchParams.get("filterValue") ?? "first";
    return Response.json({ rows: [{ name }], hasMore: true, nextOffset: 1 });
  });
  await createRoot(async (dispose) => {
    try {
      const db = useDatabaseState(endpoint);
      flush();
      await waitFor(() => expect(db.rowsData()?.rows).toEqual([{ name: "first" }]));
      const page = db.loadMore();
      db.setFilter({ field: "name", op: "eq", value: "latest" });
      flush();
      expect(pageSignal.aborted).toBe(true);
      await waitFor(() => expect(db.rowsData()?.rows).toEqual([{ name: "latest" }]));
      reply(Response.json({ rows: [{ name: "obsolete" }] }));
      await page;
      flush();
      expect(db.rowsData()?.rows).toEqual([{ name: "latest" }]);
      expect(db.loadingMore()).toBe(false);
    } finally {
      dispose();
    }
  });
});
