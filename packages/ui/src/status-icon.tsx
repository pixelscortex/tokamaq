/*
  <StatusIcon status="needs-you" label="Fix total rounding" />  → "Fix total rounding, needs you"

  One shape per state. Only needs you (amber) and failed (red) are coloured;
  running and done take the row's tone. The word is in the name, not on screen.
*/
import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { cn, tv } from "./cn.ts";
import { Icon } from "./icon.tsx";
import { icons } from "./icons.ts";

export type Status = "running" | "needs-you" | "done" | "failed";

const shapes: Record<Status, { path: string; word: string }> = {
  running: { path: icons.running, word: "running" },
  "needs-you": { path: icons.needsYou, word: "needs you" },
  done: { path: icons.done, word: "done" },
  failed: { path: icons.failed, word: "failed" },
};

const statusVariants = tv({
  base: "inline-flex shrink-0",
  variants: {
    status: {
      running: "",
      "needs-you": "text-warn",
      done: "",
      failed: "text-removed",
    },
  },
});

export function StatusIcon(props: {
  status: Status;
  label?: string;
  size?: 12 | 16;
  class?: string;
}): JSX.Element {
  const shape = () => shapes[props.status];
  const ariaLabel = () => (props.label ? `${props.label}, ${shape().word}` : shape().word);
  return (
    <span data-slot="status-icon" class={cn(statusVariants({ status: props.status }), props.class)}>
      <Show
        when={props.status === "running"}
        fallback={<Icon path={shape().path} size={props.size} label={ariaLabel()} />}
      >
        <svg
          data-slot="icon"
          viewBox="0 0 16 16"
          fill="none"
          shape-rendering="geometricPrecision"
          class={cn("block shrink-0", props.size === 12 ? "size-3" : "size-4")}
          role="img"
          aria-label={ariaLabel()}
        >
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5" opacity="0.2" />
          <circle
            class="origin-center motion-safe:animate-spin"
            cx="8"
            cy="8"
            r="5.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-dasharray="8.64 35"
          />
        </svg>
      </Show>
    </span>
  );
}
