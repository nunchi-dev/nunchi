// A tiny DOM builder. Text always goes through text nodes, never innerHTML, so labels that come
// from the server (value labels, rule summaries) cannot inject markup.

export type Child = Node | string | number | null | undefined | false | readonly Child[];

type Handler = (event: Event) => void;
export type Attrs = Readonly<
  Record<string, string | number | boolean | null | undefined | Handler>
>;

function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else if (typeof child === 'string' || typeof child === 'number')
      parent.appendChild(document.createTextNode(String(child)));
    else parent.appendChild(child as Node);
  }
}

/** Creates an element. Attributes set to false, null or undefined are left out. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (typeof value === 'function') {
      if (!name.startsWith('on')) throw new Error(`handler for ${name} must be named on<event>`);
      element.addEventListener(name.slice(2), value);
    } else element.setAttribute(name, value === true ? '' : String(value));
  }
  append(element, children);
  return element;
}

/** Sets CSS custom properties through the CSSOM, which a strict style-src policy allows. */
export function withStyle<E extends HTMLElement>(
  element: E,
  properties: Readonly<Record<string, string>>,
): E {
  for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value);
  return element;
}

/** Replaces the children of `parent`, keeping focus on an element with the same id if possible. */
export function replaceChildren(parent: Element, ...children: Child[]): void {
  const active = document.activeElement;
  const focusedId = active && parent.contains(active) && active.id ? active.id : null;
  const fragment = document.createDocumentFragment();
  append(fragment, children);
  parent.replaceChildren(fragment);
  if (focusedId) {
    const next = document.getElementById(focusedId);
    if (next instanceof HTMLElement) next.focus({ preventScroll: true });
  }
}
