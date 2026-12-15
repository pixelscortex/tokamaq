import { createRoot, flush } from "../../app/node_modules/solid-js/dist/solid.js";
import { authCaller, published } from "../../packages/sdk/src/index.ts";
import { clientRouter, QueryCache } from "../../packages/sdk/src/query-cache.ts";
import { createServers } from "../../app/src/host/servers.ts";
import { createSession } from "../../app/src/shell/session.ts";
import { api } from "probe-api";

const localSockets = new Set();
const windows = [];
let servers, session, origin;

window.setup = ({ address, proxy, endpoint }) => {
  // The actual shell uses Tauri to control the desktop Runner. Bridge those
  // three commands to the disposable Runner process through Playwright.
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    invoke(command, args) {
      if (command === "tokamaq_endpoint") return endpoint;
      if (command === "tokamaq_set_remote_runner") return window.setTarget(args.remote);
      if (command === "tokamaq_wait_remote_runner") return "registered"; // setTarget awaits registration.
      throw new Error("Unexpected native command: " + command);
    },
  };
  origin = proxy;
  const scoped = proxy.replace(/^http:/, "ws:") + "/ws";
  window.WebSocket = class extends WebSocket {
    constructor(url, protocols) {
      // Only /machine goes through the hold gate. Keep the same workspace
      // scope on direct IPC, but let the real server close the window socket.
      super(String(url) === scoped ? address : url, protocols);
      if (new URL(url).pathname === "/local-worker") {
        localSockets.add(this);
        this.addEventListener("close", () => localSockets.delete(this));
      }
    }
  };
  createRoot(() => {
    servers = createServers({ local: () => endpoint });
    session = createSession({
      routing: {},
      server: () => servers.current().id,
      getEndpoint: () => servers.endpointOf(servers.current()),
      remote: () => servers.current().kind === "remote",
    });
  });
  flush();
};

window.select = ({ key, userId }) => {
  servers.cloud.replace({
    platformUrl: origin,
    token: "fixture-login-" + userId,
    user: { id: userId, email: userId + "@example.test", name: userId },
  });
  flush();
  const saved = servers.save({
    name: "Disposable workspace",
    address: origin,
    displayName: "",
    token: key,
    platform: { url: origin, userId, workspaceId: "test" },
  });
  servers.select(saved.id);
  flush();
};
window.connection = () => {
  const connection = session.connection();
  return {
    state: connection.state,
    reason: connection.reason,
    needs: connection.needs,
    device: connection.client?.cacheIdentity?.device,
    local: servers.current().kind === "local",
    sockets: localSockets.size,
  };
};
window.observe = async () => {
  const { client } = session.connection();
  const cache = new QueryCache(clientRouter(client));
  const local = cache.acquire(api.reply.local, {});
  const preview = cache.acquire(published(api.reply.local, api.reply.shared), {});
  windows.push({ client, cache, local, preview });
  return client.query(authCaller, {});
};
window.read = (index) => {
  const { client, local, preview } = windows[index];
  return { identity: client.cacheIdentity, local: local.snapshot(), preview: preview.snapshot() };
};
window.advance = (step) =>
  windows.at(-1).client.mutation(api.reply.advance, {
    step,
    text: "Output " + step,
    reject: false,
  });
window.staleWrite = async (index) => {
  try {
    await windows[index].client.mutation(api.reply.advance, { step: 99, text: "retired", reject: false });
    return "unexpected success";
  } catch (error) {
    return error.message;
  }
};
window.signOut = () => {
  servers.cloud.replace(null);
  flush();
  return [localStorage.getItem("tokamaq.platform-account"), servers.list().length];
};
