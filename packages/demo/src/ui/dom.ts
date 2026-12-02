// A tiny DOM builder. Text always goes through text nodes, never innerHTML, so values from the
// server or the browser (User-Agent strings, font names) cannot inject markup.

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

function setAttrs(element: Element, attrs: Attrs | null | undefined): void {
  if (!attrs) return;
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (typeof value === 'function') {
      if (!name.startsWith('on')) throw new Error(`handler for ${name} must be named on<event>`);
      element.addEventListener(name.slice(2), value);
    } else if (value === true) element.setAttribute(name, '');
    else element.setAttribute(name, String(value));
  }
}

/** Creates an HTML element. Attributes set to false, null or undefined are left out. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  setAttrs(element, attrs);
  append(element, children);
  return element;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Creates an SVG element. */
export function s<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  setAttrs(element, attrs);
  append(element, children);
  return element;
}

/** Ids of focused controls that were disabled by a render, per region: they get focus back. */
const waitingFocus = new WeakMap<Element, string>();

const focusLost = (active: Element | null) => !active || active === document.body;

/**
 * Replaces the children of `parent`, keeping focus on an element with the same id if possible.
 * A control that is disabled while its action runs cannot take focus, so focus falls to the body;
 * its id is kept, and a later render of the same region gives focus back once it is enabled, as
 * long as focus has not gone anywhere else in the meantime.
 */
export function replaceChildren(parent: Element, ...children: Child[]): void {
  const active = document.activeElement;
  const focusedId =
    active && parent.contains(active) && active.id
      ? active.id
      : focusLost(active)
        ? (waitingFocus.get(parent) ?? null)
        : null;
  waitingFocus.delete(parent);
  const fragment = document.createDocumentFragment();
  append(fragment, children);
  parent.replaceChildren(fragment);
  if (focusedId) {
    const next = document.getElementById(focusedId);
    if (!(next instanceof HTMLElement) || !parent.contains(next)) return;
    next.focus({ preventScroll: true });
    if (document.activeElement !== next) waitingFocus.set(parent, focusedId);
  }
}

/**
 * Moves focus to the element with this id when the control that had it is gone and focus fell to
 * the body: to the content that replaced it. Focus the visitor has put elsewhere stays there.
 */
export function focusById(id: string): void {
  if (!focusLost(document.activeElement)) return;
  const element = document.getElementById(id);
  if (element instanceof HTMLElement) element.focus();
}
