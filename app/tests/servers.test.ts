import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createRoot, flush } from "solid-js";
import { loadPlatformAccount, savePlatformAccount, PlatformSessionExpired } from "../src/host/cloud";
import { hostedTokenKey } from "../src/host/endpoint";
import { createServers, type Servers } from "../src/host/servers";
import { loadServers } from "../src/host/saved-servers";

const local = () => ({ http: "http://127.0.0.1:43123", ws: "ws://127.0.0.1:43123/ws", token: "local" });
const make = (options: Parameters<typeof createServers>[0] = { local }) =>
  createRoot((dispose) => ({ servers: createServers(options), dispose }));
const join = (servers: Servers, address: string, token = "t".repeat(32)) =>
  servers.save({ address, token, name: new URL(address).hostname, displayName: "Noor" });

beforeEach(() => localStorage.clear());

test("This Mac comes first, joined servers follow, and the choice survives a restart", async () => {
  const first = make();
  expect(first.servers.list().map((server) => server.name)).toEqual(["This Mac"]);
  const studio = join(first.servers, "https://noor-studio.up.railway.app");
  expect(first.servers.select(studio.id)).toBe(true);
  expect(first.servers.select("missing")).toBe(false);
  first.dispose();

  const second = make();
  expect(second.servers.current()).toMatchObject({
    kind: "remote",
    address: "https://noor-studio.up.railway.app",
  });
  expect(second.servers.displayName()).toBe("Noor");
  expect(await second.servers.endpointOf(second.servers.current())).toEqual({
    http: "https://noor-studio.up.railway.app",
    ws: "wss://noor-studio.up.railway.app/ws",
    token: "t".repeat(32),
  });
  expect(await second.servers.endpointOf(second.servers.list()[0]!)).toEqual(local());
  second.dispose();
});

test("joining a saved address again replaces its token and keeps its name", () => {
  const { servers, dispose } = make();
  const first = join(servers, "http://127.0.0.1:43124", "old");
  servers.rename(first.id, "Sam's server");
  const again = join(servers, "http://127.0.0.1:43124", "new");
  expect(again).toMatchObject({ id: first.id, name: "Sam's server", token: "new" });
  flush();
  expect(servers.list()).toHaveLength(2);
  dispose();
});

test("removing the selected server falls back to This Mac and forgets its token", () => {
  const { servers, dispose } = make();
  const studio = join(servers, "https://noor-studio.up.railway.app", "secret-token");
  servers.select(studio.id);
  servers.remove(studio.id);
  flush();
  expect(servers.current().id).toBe("local");
  expect(JSON.stringify(loadServers())).not.toContain("secret-token");
  dispose();
});

test("a page served by a hosted server has only that server, with the token it saved before", async () => {
  localStorage.setItem(hostedTokenKey, "saved-before");
  const { servers, dispose } = make({ origin: "https://tokamaq.example.app" });
  expect(servers.canAdd).toBe(false);
  expect(servers.list()).toEqual([
    expect.objectContaining({ id: "origin", kind: "origin", name: "tokamaq", token: "saved-before" }),
  ]);
  join(servers, "https://tokamaq.example.app", "replaced");
  flush();
  expect(await servers.endpointOf(servers.current())).toMatchObject({ token: "replaced" });
  expect(localStorage.getItem(hostedTokenKey)).toBe("replaced");
  servers.remove("origin");
  expect(servers.list()).toHaveLength(1);
  dispose();
});

test("prefixed hosted workspaces on one origin keep isolated credentials and ignore legacy token", async () => {
  localStorage.setItem(hostedTokenKey, "legacy-token");
  const wsA = make({ origin: "https://edge.example.app/w/ws_alpha" });
  expect(wsA.servers.current()).toMatchObject({
    id: "origin:https://edge.example.app/w/ws_alpha",
    token: "",
  });
  join(wsA.servers, "https://edge.example.app/w/ws_alpha", "token-alpha");
  flush();
  wsA.dispose();

  const wsB = make({ origin: "https://edge.example.app/w/ws_beta" });
  expect(wsB.servers.current()).toMatchObject({
    id: "origin:https://edge.example.app/w/ws_beta",
    token: "",
  });
  join(wsB.servers, "https://edge.example.app/w/ws_beta", "token-beta");
  flush();
  wsB.dispose();

  const wsAAgain = make({ origin: "https://edge.example.app/w/ws_alpha" });
  expect(await wsAAgain.servers.endpointOf(wsAAgain.servers.current())).toEqual({
    http: "https://edge.example.app/w/ws_alpha",
    ws: "wss://edge.example.app/w/ws_alpha/ws",
    token: "token-alpha",
  });
  expect(localStorage.getItem(hostedTokenKey)).toBe("legacy-token");
  wsAAgain.dispose();
});

test("opening a prefixed workspace /join#<jwt> bootstraps the token synchronously before first connect", async () => {
  const previous = window.location.href;
  window.history.replaceState(null, "", "/w/ws_boot/join#hdr.payload.sig");
  try {
    const origin = `${window.location.origin}/w/ws_boot`;
    const { servers, dispose } = make({ origin });
    expect(servers.current()).toMatchObject({
      id: `origin:${origin}`,
      token: "hdr.payload.sig",
    });
    expect(await servers.endpointOf(servers.current())).toMatchObject({
      http: origin,
      token: "hdr.payload.sig",
    });
    expect(window.location.hash).toBe("");
    dispose();
  } finally {
    window.history.replaceState(null, "", previous);
  }
});

afterEach(() => vi.unstubAllGlobals());

const account = (id: string) => ({
  platformUrl: "https://cloud.example",
  token: "login-" + id,
  user: { id, email: id + "@example.test", name: id },
});
const workspace = (servers: Servers, token = "fresh.jwt.token") =>
  servers.save({
    address: "https://workspace.example",
    token,
    name: "Team",
    displayName: "Noor",
    platform: { url: "https://cloud.example", userId: "noor", workspaceId: "team" },
  });
const expired = "header." + btoa(JSON.stringify({ exp: 1 })) + ".sig";

test("sign-out removes cloud credentials even if the manual server uses the same address", async () => {
  savePlatformAccount(account("noor"));
  const { servers, dispose } = make();
  const manual = join(servers, "https://workspace.example", "device");
  const path = join(servers, "https://other.example/w/team", "private");
  const remote = workspace(servers);
  expect(remote.id).not.toBe(manual.id);
  servers.select(manual.id);
  flush();
  expect(await servers.endpointOf(path)).toMatchObject({ token: "private" });
  servers.cloud.replace(null);
  flush();
  expect(servers.current().id).toBe(manual.id);
  expect(loadServers().servers.map((s) => s.token)).toEqual(["device", "private"]);
  expect(loadPlatformAccount()).toBeNull();
  await expect(servers.endpointOf(remote)).rejects.toThrow(PlatformSessionExpired);
  dispose();
});

test("signing out from an older window keeps manual servers saved by a newer one", () => {
  savePlatformAccount(account("noor"));
  const first = make();
  first.servers.select(workspace(first.servers).id);
  const other = make();
  const manual = join(other.servers, "https://other.example", "device");
  other.servers.select(manual.id);
  first.servers.cloud.replace(null);
  flush();
  expect(first.servers.current().id).toBe("local");
  expect(first.servers.displayName()).toBe("");
  expect(loadServers().servers.map((item) => item.token)).toEqual(["device"]);
  expect(loadServers().selected).toEqual(manual.id);
  first.dispose();
  other.dispose();
});

test("stale workspace responses cannot restore a previous login or expire the next one", async () => {
  savePlatformAccount(account("noor"));
  const { servers, dispose } = make();
  const remote = workspace(servers, expired);
  servers.select(remote.id);
  flush();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    await pending;
    return Response.json({ workspaceId: "team", httpUrl: "https://workspace.example", token: "late" });
  });
  vi.stubGlobal("fetch", fetch);
  const old = servers.cloud.account()!;
  const list = servers.cloud.request(old, async () => {
    await pending;
    throw new PlatformSessionExpired();
  });
  const refresh = servers.endpointOf(remote);
  const probe = servers.endpointOf(remote);
  expect(fetch).toHaveBeenCalledTimes(1);
  servers.cloud.replace(account("omar"));
  flush();
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
  expect(servers.current().id).toBe("local");
  release();
  await Promise.all(
    [refresh, probe, list].map((task) => expect(task).rejects.toThrow(PlatformSessionExpired)),
  );
  expect(loadServers().servers).toEqual([]);
  expect(loadPlatformAccount()?.user.id).toBe("omar");
  expect(() => workspace(servers)).toThrow(PlatformSessionExpired);
  dispose();
});

test("expired workspace tokens never fall back to stale credentials on outage or 401", async () => {
  savePlatformAccount(account("noor"));
  const { servers, dispose } = make();
  const remote = workspace(servers, expired);
  servers.select(remote.id);
  flush();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 })),
  );
  await expect(servers.endpointOf(remote)).rejects.toThrow("503");
  expect(servers.current().id).toBe(remote.id);
  await expect(servers.endpointOf(remote)).rejects.toThrow(PlatformSessionExpired);
  flush();
  expect(loadPlatformAccount()).toBeNull();
  expect(servers.current().id).toBe("local");
  dispose();
});

test("a fresh workspace JWT from another account cannot reconnect after restart", async () => {
  savePlatformAccount(account("noor"));
  const first = make();
  const remote = workspace(first.servers);
  first.servers.select(remote.id);
  first.dispose();
  savePlatformAccount(account("omar"));
  const second = make();
  flush();
  expect(second.servers.current().id).toBe("local");
  expect(loadServers().servers).toEqual([]);
  await expect(second.servers.endpointOf(remote)).rejects.toThrow(PlatformSessionExpired);
  second.dispose();
});
