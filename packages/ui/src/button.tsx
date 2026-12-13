/*
  <Button variant="brand" onClick={merge}>Merge</Button>
  <Button>Cancel</Button>
  <Button variant="ghost" icon={icons.more} label="Thread actions" />

  brand or primary: the one main action in a region. outline: the default.
  destructive: only the button that deletes. ghost: icon buttons and quiet
  actions. An icon-only button needs a label; it becomes its name.
  quiet: ink text on a soft fill that strengthens on hover, for notice actions.
  bare: colour-only hover for chrome icons, with a 12 px glyph in the usual target.

  size: md (32) is the default. sm (24) is for quiet actions in dense rows and
  dialogs, with 12 px text and a 14 px icon. lg (48) only matches a roomy row.
*/
import { Button as Base } from "@ui-sdk/solid/button";
import { omit } from "solid-js";
import type { ComponentProps, JSX } from "@solidjs/web";
import { cn, tv } from "./cn.ts";
import { Icon } from "./icon.tsx";

export const buttonVariants = tv({
  base: [
    "relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-sm",
    "text-row font-medium whitespace-nowrap select-none transition duration-200 focus-ring",
    "disabled:cursor-default disabled:opacity-50 data-disabled:cursor-default data-disabled:opacity-50",
    "aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent",
    "data-pending:cursor-progress",
  ],
  variants: {
    variant: {
      // The white label is 4.7:1 on the dark brand fill and brightening drops it to
      // 4.1, so hover fills the top to full brand instead of brightening. Press keeps
      // the key's darkening, restated so it wins over the hover reset.
      brand: [
        "key from-brand to-brand/85 text-brand-ink",
        "hover:to-brand hover:brightness-100 active:brightness-90",
      ],
      primary: "key from-ink to-ink/85 text-stage light:hover:brightness-150",
      destructive: "key from-removed to-removed/85 text-stage",
      outline: [
        "border-b-2 border-edge-strong/50 inset-ring inset-ring-edge-strong/50 text-ink shadow-quiet",
        "hover:bg-edge active:bg-edge-strong/45",
      ],
      ghost:
        "text-ink-2 hover:bg-edge hover:text-ink active:bg-edge-strong/45 data-open:bg-edge data-open:text-ink",
      quiet: "bg-edge/50 text-ink hover:bg-edge",
      bare: "text-ink-3 transition-none hover:text-ink",
    },
    size: { sm: "h-6 px-2 gap-1 text-label", md: "h-8 px-3", lg: "h-12 px-4" },
    iconOnly: { true: "px-0" },
  },
  compoundVariants: [
    { iconOnly: true, size: "sm", class: "w-6" },
    { iconOnly: true, size: "md", class: "w-8" },
    { iconOnly: true, size: "lg", class: "w-12" },
    { iconOnly: true, variant: "ghost", class: "text-ink-3" },
  ],
  defaultVariants: { variant: "outline", size: "md" },
});

export type ButtonVariant = "brand" | "primary" | "outline" | "destructive" | "ghost" | "quiet" | "bare";
export type ButtonSize = "sm" | "md" | "lg";

export type ButtonLook = { variant?: ButtonVariant; size?: ButtonSize; class?: string } & (
  | {
      icon?: string;
      /** A mark of your own (an agent's logo, say) in the icon's place, before the text. */
      lead?: JSX.Element;
      label?: undefined;
      children: JSX.Element;
    }
  | { icon: string; lead?: undefined; label: string; children?: undefined }
);

export const lookKeys = ["variant", "size", "icon", "lead", "label", "children", "class"] as const;

export function buttonClass(props: ButtonLook): string {
  return cn(
    buttonVariants({ variant: props.variant, size: props.size, iconOnly: props.label !== undefined }),
    props.class,
  );
}

export function ButtonContent(props: ButtonLook): JSX.Element {
  return (
    <>
      {props.icon && (
        <Icon path={props.icon} size={props.variant === "bare" ? 12 : props.size === "sm" ? 14 : undefined} />
      )}
      {/* Beside the text, never inside it: the text is trimmed to its cap height to sit dead
          centre, and a mark inside that line moves the line's baseline to the mark's bottom edge. */}
      {props.lead}
      {props.children !== undefined && (
        <span class={props.variant === "quiet" ? undefined : "text-trim"}>{props.children}</span>
      )}
    </>
  );
}

export type ButtonProps = Omit<ComponentProps<typeof Base>, "children" | "class"> & ButtonLook;

export function Button(props: ButtonProps): JSX.Element {
  const rest = omit(props, ...lookKeys);
  return (
    <Base {...rest} data-slot="button" class={buttonClass(props)} aria-label={props.label}>
      <ButtonContent {...props} />
    </Base>
  );
}
