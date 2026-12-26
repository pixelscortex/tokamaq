import { expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { screen, waitFor } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";
import { view } from "@tokamaq/sdk/client";
import { WebPluginHost } from "../src/plugins/web-host";
import { ClientRouter, router } from "../src/router";
import { storeServers } from "../src/host/saved-servers";

function stubViews() {
  vi.spyOn(WebPluginHost.prototype, "importModule").mockImplementation(async (name) => ({
    View: view({ route: "/" }, () => <div>{name}</div>),
  }));
  vi.spyOn(WebPluginHost.prototype, "own").mockImplementation(() => () => {});
  vi.stubGlobal("fetch", async () => new Response("ok"));
}

function stubWorkspaceSockets() {
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    readyState = 0;
    bufferedAmount = 0;
    constructor(public url: URL) {
      super();
      sockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      }, 30);
    }
    send(text: string) {
      const { id, type } = JSON.parse(text);
      if (type !== "plugins") return;
      const plugin = this.url.hostname === "remote.test" ? "chat" : "code";
      const result = {
        Ok: {
          revision: "v1",
          plugins: [
            {
              plugin: {
                id: plugin,
                version: "1",
                contributes: { view: [{ id: "View", route: "/", title: plugin }] },
              },
              entries: { ui: { code: "ui.js", css: "" } },
              hashes: {},
            },
          ],
        },
      };
      setTimeout(() => {
        if (this.readyState === 1)
          this.dispatchEvent(
            new MessageEvent("message", { data: JSON.stringify({ type: "response", id, result }) }),
          );
      }, 140);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  return sockets;
}

test("switching from Code to a server without Code opens Chat on one connection", async () => {
  const user = userEvent.setup();
  stubViews();
  const sockets = stubWorkspaceSockets();
  storeServers({
    selected: "local",
    servers: [{ id: "remote", address: "https://remote.test", name: "Remote", token: "a".repeat(64) }],
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => (
      <ClientRouter
        getEndpoint={() => ({ ws: "ws://localhost/ws", http: "http://localhost", token: null })}
      />
    ),
    root,
  );
  try {
    // The first mount loads the whole shell; a busy CI runner takes over the default second.
    await screen.findByText("@plugins/code/ui", undefined, { timeout: 5_000 });
    await user.click(screen.getByRole("button", { name: "Server: This Mac" }));
    await user.click(await screen.findByText("Remote"));
    await screen.findByText("@plugins/chat/ui");
    await waitFor(() => expect(router.routesById).not.toHaveProperty("/p/code"));
    expect(screen.queryByText("@plugins/code/ui")).toBeNull();
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.readyState).toBe(3);
    expect(sockets[1]?.readyState).toBe(1);
  } finally {
    dispose();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
