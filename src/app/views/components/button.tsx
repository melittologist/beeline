import type { Child } from "hono/jsx";

/**
 * Buttons and links-dressed-as-buttons.
 *
 * Variant is about weight on the page, not about what the action does:
 * `filled` for the one thing this screen wants you to do, `tonal` for
 * secondary actions, `outlined` for actions that sit beside content rather
 * than beneath it. A screen has at most one filled button.
 */
export type ButtonVariant = "filled" | "tonal" | "outlined";

const classes = (variant: ButtonVariant, base: string) =>
  variant === "filled" ? base : `${base} ${variant}`.trim();

export function Button({
  variant = "filled",
  type = "submit",
  form,
  formaction,
  name,
  value,
  children,
}: {
  variant?: ButtonVariant;
  type?: "submit" | "button";
  /**
   * The id of the form this button submits, for the case where two actions
   * belong on one row but write to two different places. Forms cannot nest,
   * so the alternative is stacking the buttons — which reads as a sequence
   * rather than as a choice. Plain HTML: no script involved.
   */
  form?: string;
  /**
   * Where this button sends its form, when that differs from the form's own
   * action: two buttons that must submit the same fields to two places (a
   * run's note goes with Approve and with Cancel alike). Native HTML.
   */
  formaction?: string;
  /** With `value`, what this button adds to the form's fields when it is the one pressed: two buttons that choose between two actions on the same fields. Native HTML. */
  name?: string;
  value?: string;
  children: Child;
}) {
  const cls = classes(variant, "");
  return (
    <button type={type} form={form} formaction={formaction} name={name} value={value} class={cls === "" ? undefined : cls}>
      {children}
    </button>
  );
}

/**
 * A link that looks like a button. Used when the action is a navigation —
 * "Fix on iNaturalist", "Edit this sample" — so it stays a real link:
 * middle-clickable, copyable, and reachable without JavaScript.
 */
export function LinkButton({
  href,
  variant = "filled",
  label,
  children,
}: {
  href: string;
  /** An accessible name where the visible text alone (such as "Download") does not say what is downloaded. */
  label?: string;
  variant?: ButtonVariant;
  children: Child;
}) {
  return (
    <a class={classes(variant, "button")} href={href} aria-label={label}>
      {children}
    </a>
  );
}

export const BUTTON_VARIANTS: ButtonVariant[] = ["filled", "tonal", "outlined"];
