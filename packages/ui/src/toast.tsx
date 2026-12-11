/*
  Mount <Toast.Region /> once near the window root.
  Toast.toast("Changes saved");
  Toast.toast("Chat can’t run on this machine", {
    description: "Install the matching build in Plugins settings.",
    duration: Infinity,
    action: { label: "Open Plugins", onAction: openPlugins },
  });
*/
import * as Base from "@ui-sdk/solid/toast";
import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { buttonClass, ButtonContent } from "./button.tsx";
import { cn } from "./cn.ts";
import { icons } from "./icons.ts";

export function createToaster() {
  return Base.createToaster({ duration: 6_000 });
}

export const toast = createToaster();

export function Region(
  props: Omit<Base.ToastRegionProps, "children" | "class" | "side" | "align" | "expanded" | "maxVisible"> & {
    class?: string;
  },
): JSX.Element {
  const close = { variant: "ghost", icon: icons.close, label: "Dismiss notification" } as const;
  return (
    <Base.ToastRegion
      {...omit(props, "class")}
      toaster={props.toaster ?? toast}
      class={cn(
        "pointer-events-none fixed inset-auto end-4 z-50 m-0 max-w-dialog border-0 bg-transparent p-0 text-ink toast-position",
        props.class,
      )}
      side="bottom"
      align="end"
      maxVisible={3}
      expanded
    >
      {(item) => (
        <Base.Toast class="toast-swipe pointer-events-auto mt-2 flex items-start gap-2 rounded-lg surface-stage p-3 inset-ring inset-ring-edge shadow-float motion-safe:transition-opacity data-starting-style:opacity-0 data-ending-style:pointer-events-none data-ending-style:opacity-0">
          <div class="min-w-0 flex-1 self-center ps-1 wrap-anywhere">
            <Base.ToastTitle class="text-row font-semibold text-ink" />
            <Base.ToastDescription class="text-row text-ink-2" />
            <Show when={item.action}>
              <Base.ToastAction
                class={buttonClass({ variant: "quiet", class: "mt-2", children: undefined })}
              />
            </Show>
          </div>
          <Show when={item.dismissible !== false}>
            <Base.ToastClose
              class={buttonClass(close)}
              aria-label={close.label}
              action={item.cancel?.onCancel}
            >
              <ButtonContent {...close} />
            </Base.ToastClose>
          </Show>
        </Base.Toast>
      )}
    </Base.ToastRegion>
  );
}
