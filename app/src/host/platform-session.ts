import { createSignal, onCleanup } from "solid-js";
import {
  ACCOUNT_STORAGE_KEY,
  clearPlatformAccount,
  loadPlatformAccount,
  PlatformSessionExpired,
  savePlatformAccount,
  type PlatformAccount,
} from "./cloud";

/** One scope for every cloud request in this window, including background probes. */
export function createPlatformSession(
  storage: Storage,
  enabled: boolean,
  onChange: (account: PlatformAccount | null) => void,
) {
  let active = enabled ? loadPlatformAccount(storage) : null;
  const [account, setAccount] = createSignal(active, { ownedWrite: true });
  let controller = new AbortController();

  const sync = () => {
    if (!enabled || controller.signal.aborted) return;
    const next = loadPlatformAccount(storage);
    if (
      next?.token === active?.token &&
      next?.platformUrl === active?.platformUrl &&
      next?.user.id === active?.user.id
    )
      return;
    controller.abort();
    controller = new AbortController();
    active = next;
    onChange(active);
    setAccount(active);
  };
  const changed = (event: StorageEvent) => {
    if (event.key === ACCOUNT_STORAGE_KEY || event.key === null) sync();
  };
  if (enabled) window.addEventListener("storage", changed);
  onCleanup(() => {
    window.removeEventListener("storage", changed);
    controller.abort();
  });

  function current(expected: PlatformAccount | null): boolean {
    sync();
    return !controller.signal.aborted && active === expected;
  }

  function replace(next: PlatformAccount | null) {
    if (!enabled || controller.signal.aborted) return;
    if (next) savePlatformAccount(next, storage);
    else clearPlatformAccount(storage);
    sync();
  }

  async function request<T>(owner: PlatformAccount, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!current(owner)) throw new PlatformSessionExpired();
    const { signal } = controller;
    try {
      const result = await run(signal);
      // A late response can still resolve after abort, including after a new login.
      if (!current(owner)) throw new PlatformSessionExpired();
      return result;
    } catch (error) {
      if (error instanceof PlatformSessionExpired && current(owner)) replace(null);
      throw error;
    }
  }

  return { account, current, replace, request };
}
