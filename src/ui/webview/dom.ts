/**
 * DOM helpers shared by the webviews. Everything is built with createElement/textContent (never
 * innerHTML), so message content is always inert text.
 */
import { jsonTokens } from "./text";

export type Child = Node | string | undefined | false;
type Props = Partial<Record<string, string | boolean | number>>;

/** Creates an element. `false`/`undefined` props and children are skipped; `value` is set as a property. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key === "class") el.className = String(value);
    else if (key === "value") (el as HTMLInputElement).value = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) {
    if (child === undefined || child === false) continue;
    el.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return el;
}

/** A decorative codicon (https://microsoft.github.io/vscode-codicons/). */
export function icon(name: string): HTMLElement {
  return h("span", { class: `codicon codicon-${name}`, "aria-hidden": "true" });
}

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

/**
 * A button with an optional leading codicon. With `iconOnly`, the label becomes the accessible
 * name and tooltip instead of visible text.
 */
export function btn(
  label: string,
  onClick: () => void,
  options: { icon?: string; variant?: ButtonVariant; iconOnly?: boolean } & Props = {},
): HTMLButtonElement {
  const { icon: iconName, variant = "secondary", iconOnly = false, class: extra, ...props } = options;
  const classes = ["btn", variant, iconOnly ? "icon-only" : "", typeof extra === "string" ? extra : ""].filter(Boolean).join(" ");
  const el = h(
    "button",
    { type: "button", class: classes, ...(iconOnly ? { "aria-label": label, title: label } : {}), ...props },
    iconName ? icon(iconName) : undefined,
    iconOnly ? undefined : h("span", {}, label),
  );
  el.addEventListener("click", onClick);
  return el;
}

/** JSON text as highlighted spans (classes `j-key`, `j-string`, …); invalid or truncated JSON still renders. */
export function highlightJson(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  for (const token of jsonTokens(text)) {
    fragment.append(token.kind === "plain" ? document.createTextNode(token.text) : h("span", { class: `j-${token.kind}` }, token.text));
  }
  return fragment;
}

/** Copies `text` to the clipboard and briefly swaps the button's icon to a check mark. */
export function copyButton(label: string, text: () => string, props: Props = {}): HTMLButtonElement {
  const button = btn(
    label,
    () => {
      void navigator.clipboard.writeText(text()).then(
        () => {
          const glyph = button.querySelector(".codicon");
          glyph?.classList.replace("codicon-copy", "codicon-check");
          button.classList.add("copied");
          button.setAttribute("title", "Copied");
          setTimeout(() => {
            glyph?.classList.replace("codicon-check", "codicon-copy");
            button.classList.remove("copied");
            button.setAttribute("title", label);
          }, 1200);
        },
        () => button.setAttribute("title", "Copy failed"),
      );
    },
    { icon: "copy", variant: "ghost", iconOnly: true, disabled: false, ...props },
  );
  return button;
}

/**
 * A labelled single-choice group drawn as connected buttons (role=radiogroup). Arrow keys move
 * between options; Space/Enter chooses.
 */
export function segmented(
  label: string,
  options: { text: string; icon?: string; selected: boolean; disabled?: boolean }[],
  onChoose: (index: number) => void,
  idPrefix: string,
): HTMLElement {
  const group = h("div", { class: "segmented", role: "radiogroup", "aria-label": label });
  options.forEach((option, index) => {
    const el = btn(option.text, () => !option.selected && onChoose(index), {
      icon: option.icon,
      role: "radio",
      "aria-checked": String(option.selected),
      class: option.selected ? "selected" : "",
      tabindex: option.selected ? 0 : -1,
      disabled: option.disabled ?? false,
      id: `${idPrefix}-${index}`,
    });
    el.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      const next = (index + (event.key === "ArrowRight" ? 1 : options.length - 1)) % options.length;
      (group.children[next] as HTMLElement | undefined)?.focus();
    });
    group.append(el);
  });
  return group;
}

/** Captures focus (by id or data-focus) and the caret, so a full re-render can restore them. */
export function captureFocus(): () => void {
  const focused = document.activeElement as HTMLElement | null;
  const selector = focused?.id
    ? `#${CSS.escape(focused.id)}`
    : focused?.dataset.focus
      ? `[data-focus="${CSS.escape(focused.dataset.focus)}"]`
      : focused?.dataset.seq
        ? `tr[data-seq="${CSS.escape(focused.dataset.seq)}"]`
        : undefined;
  const caret = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? ([focused.selectionStart, focused.selectionEnd] as const) : undefined;
  return () => {
    if (!selector) return;
    const el = document.querySelector<HTMLElement>(selector);
    el?.focus();
    if (caret && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      try {
        el.setSelectionRange(caret[0] ?? null, caret[1] ?? null);
      } catch {
        // number inputs do not support selection ranges
      }
    }
  };
}
