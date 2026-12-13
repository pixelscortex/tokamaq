import { invoke, isTauri } from "@tauri-apps/api/core";

/**
 * Intercepts clicks on external HTTPS links inside the Tauri webview and hands
 * them to the OS browser. WebKit otherwise ignores `target="_blank"` anchors
 * (such as "Open on GitHub" in Plugins settings or links inside chat messages).
 */
export function installExternalLinkOpener(): () => void {
  if (!isTauri()) return () => {};

  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>("a[href]");
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return;

    let url: URL;
    try {
      url = new URL(rawHref, window.location.href);
    } catch {
      return;
    }
    if (url.protocol !== "https:") return;
    const external = url.origin !== window.location.origin || anchor.target === "_blank";
    if (!external) return;

    event.preventDefault();
    void invoke("sign_in_open_browser", { url: url.toString() }).catch(() => {
      // Fall back quietly if the OS launcher rejects the URL.
    });
  };

  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
