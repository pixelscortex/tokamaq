import { createComponent, createRenderEffect } from "../../app/node_modules/solid-js/dist/solid.js";
import { render } from "../../app/node_modules/@solidjs/web/dist/web.js";
import { authCaller, published, TokamaqClient, WebSocketTransport } from "../../packages/sdk/src/index.ts";
import { ClientContext, useMutation, useQuery } from "../../packages/sdk/solid.ts";
import { LocalFunctions } from "../../packages/runtime/js/local.ts";
import { runnerLauncher, runnerDatabase } from "../../packages/runtime/js/runner.ts";
import { CachedTransport } from "../../app/src/host/cached-transport.ts";
import { api } from "probe-api";

const notices = new Map();
const reply = published(api.reply.local, api.reply.shared);
const text = (step) => "Output " + step;

// Timestamp delivery before the SDK dispatches the same unmodified frame.
window.WebSocket = class extends WebSocket {
  constructor(url, protocols) {
    super(url, protocols);
    if (new URL(url).pathname === "/local-worker") {
      this.addEventListener("message", (event) => {
        const time = performance.now();
        const { type, result } = JSON.parse(event.data);
        const version = result?.Ok?.version;
        if (type === "subscription" && version && result.Ok.value === text(version) && !notices.has(version))
          notices.set(version, time);
      });
    }
  }
};

async function open({ address, workspace, key, endpoint }) {
  const socket = new WebSocket(address, ["tokamaq", "tokamaq.bearer." + key]);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Workspace socket failed"));
  });
  const server = new WebSocketTransport(socket);
  const launch = async () => endpoint;
  const local =
    endpoint &&
    new LocalFunctions(server, runnerLauncher(launch), workspace, async () => true, runnerDatabase(launch));
  const transport = new CachedTransport(server, workspace, () => local?.runner.reset());
  const client = new TokamaqClient(transport, local);
  await client.query(authCaller, {});
  const output = document.createElement("p");
  if (local) {
    output.id = "producer";
    output.style.willChange = "transform"; // Give the producer an identifiable Paint layer.
  }
  const root = document.createElement("section");
  document.body.append(root);
  const panel = { output, history: [], client, errors: [] };
  render(
    () =>
      createComponent(ClientContext, {
        value: client,
        get children() {
          const current = useQuery(reply);
          if (local) panel.advance = useMutation(api.reply.advance);
          createRenderEffect(
            () => ({
              value: current(),
              pending: current.unsynced,
              error: current.error,
              publication: current.publication,
            }),
            ({ value, pending, error, publication }) => {
              if (error) panel.errors.push(error.message);
              panel.pending = pending;
              panel.publication = publication;
              if (output.textContent === (value ?? "")) return;
              output.textContent = value ?? "";
              panel.history.push(output.textContent);
              panel.painted?.(value);
            },
          );
          return output;
        },
      }),
    root,
  );
  return panel;
}

window.mount = async ({ address, workspace, mac, phone, endpoint }) => {
  const desktop = await open({ address, workspace, key: mac, endpoint });
  const second = await open({ address, workspace: address, key: phone });
  const errors = () => [...desktop.errors, ...second.errors];
  window.statusOfProbe = () => ({
    desktop: desktop.history,
    second: second.history,
    pending: desktop.pending,
    publication: desktop.publication,
    errors: errors(),
  });
  window.receipts = async () => (await second.client.query(api.reply.receipts, {})).map((row) => row.step);
  window.advance = async (step, reject = false) => {
    const value = text(step);
    const painted = Promise.withResolvers();
    desktop.painted = (current) => {
      if (current !== value) return;
      performance.mark("probe-step-" + step);
      // Start at the actual DOM change, independently of mutation/ack timing.
      requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve(performance.now())));
    };
    const start = performance.now();
    const [end] = await Promise.all([painted.promise, desktop.advance({ step, text: value, reject })]);
    if (desktop.output.textContent !== value) throw new Error("Local output regressed");
    if (step > 1 && (!notices.has(step) || notices.get(step) > end)) throw new Error("Missing Runner notice");
    const delivered = notices.get(step);
    return {
      step,
      start,
      delivered,
      end,
      submit: end - start,
      notice: end - delivered,
      pending: desktop.pending,
    };
  };
};
