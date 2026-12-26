import { createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import type { PluginView } from "../plugins/views";

const storageKey = "tokamaq.railOrder";
const key = (view: PluginView) => JSON.stringify([view.plugin, view.id]);

function readOrder(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(saved) && saved.every((id) => typeof id === "string")) return saved;
  } catch {
    // A missing or unreadable preference leaves the plugin order intact.
  }
  return [];
}

export function createRailOrder(views: Accessor<PluginView[]>) {
  const [order, setOrder] = createSignal(readOrder(), { ownedWrite: true });
  const [held, setHeld] = createSignal<PluginView | null>(null, { ownedWrite: true });
  const items = createMemo(() => {
    const ranks = new Map(order().map((id, i) => [id, i]));
    const rank = (view: PluginView) => ranks.get(key(view)) ?? ranks.size;
    return [...views()].sort((a, b) => rank(a) - rank(b));
  });
  let cancel: (() => void) | undefined;
  onCleanup(() => cancel?.());

  function press(event: PointerEvent & { currentTarget: HTMLElement }) {
    if (event.button !== 0 || cancel || items().length < 2) return;
    const nav = event.currentTarget;
    const links = [...nav.querySelectorAll("a")];
    const start = links.findIndex((link) => link.contains(event.target as Node));
    const view = items()[start];
    if (!view) return;

    const previous = order();
    const initial = items().map(key);
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let positions: number[] = [];
    let slot = start;
    const timer = setTimeout(() => {
      positions = links.map((link) => {
        const rect = link.getBoundingClientRect();
        return rect.top + rect.height / 2;
      });
      nav.setPointerCapture(event.pointerId);
      setHeld(view);
    }, 350);

    function finish(drop = false) {
      clearTimeout(timer);
      controller.abort();
      cancel = undefined;
      setHeld(null);
      if (drop && slot !== start) {
        localStorage.setItem(storageKey, JSON.stringify(order()));
      } else setOrder(previous);
    }

    cancel = () => finish();
    window.addEventListener("blur", cancel, options);
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") finish();
      },
      options,
    );
    function end(e: PointerEvent) {
      if (e.pointerId === event.pointerId) finish(e.type === "pointerup");
    }
    window.addEventListener("pointercancel", end, options);
    window.addEventListener("pointerup", end, options);
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerId !== event.pointerId) return;
        if (!positions.length) {
          if (Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) > 6) finish();
          return;
        }
        const next = positions.reduce(
          (best, y, i) => (Math.abs(y - e.clientY) < Math.abs(positions[best]! - e.clientY) ? i : best),
          start,
        );
        if (slot === next) return;
        slot = next;
        const ids = [...initial];
        ids.splice(start, 1);
        ids.splice(slot, 0, key(view));
        setOrder(ids);
      },
      options,
    );
  }
  return { items, held, press };
}
