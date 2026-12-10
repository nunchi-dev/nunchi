// Port of FingerprintJS 5.3.0 getBlockedSelectors and its DOM helpers (parseSimpleCssSelector,
// addStyleString, selectorToElement), MIT License, Copyright (c) 2025 FingerprintJS, Inc; see the
// root NOTICE. W9's adapters rebuild FingerprintJS's domBlockers component from the result.

import { delay, removeQuietly } from '../../core/probe.js';
import { FPJS_FILTERS } from './fpjs-filters.js';

/** Names the selector list in the raw record and the registry params. */
export const FPJS_PROBE_SET = 'fpjs-5.3.0-filters';

/** Every selector of the filter list in upstream order, obfuscated entries decoded with `atob`. */
export function fpjsSelectors(atob: (data: string) => string): string[] {
  const selectors: string[] = [];
  for (const entries of Object.values(FPJS_FILTERS)) {
    for (const entry of entries)
      selectors.push(typeof entry === 'string' ? entry : atob(entry.b64));
  }
  return selectors;
}

type Attributes = Record<string, string[]>;

/** Tag and attributes of a simple selector; throws on syntax FingerprintJS does not support. */
export function parseSimpleCssSelector(selector: string): [tag: string | undefined, Attributes] {
  const errorMessage = `Unexpected syntax '${selector}'`;
  const tagMatch = /^\s*([a-z-]*)(.*)$/i.exec(selector) as RegExpExecArray;
  const tag = tagMatch[1] || undefined;
  const rest = tagMatch[2] ?? '';
  const attributes: Attributes = {};
  const partsRegex = /([.:#][\w-]+|\[.+?\])/gi;
  const addAttribute = (name: string, value: string) => {
    attributes[name] = attributes[name] || [];
    attributes[name].push(value);
  };
  let match = partsRegex.exec(rest);
  while (match) {
    const part = match[0];
    switch (part[0]) {
      case '.':
        addAttribute('class', part.slice(1));
        break;
      case '#':
        addAttribute('id', part.slice(1));
        break;
      case '[': {
        const attributeMatch = /^\[([\w-]+)([~|^$*]?=("(.*?)"|([\w-]+)))?(\s+[is])?\]$/.exec(part);
        if (!attributeMatch) throw new Error(errorMessage);
        addAttribute(attributeMatch[1] as string, attributeMatch[4] ?? attributeMatch[5] ?? '');
        break;
      }
      default:
        throw new Error(errorMessage);
    }
    match = partsRegex.exec(rest);
  }
  return [tag, attributes];
}

/** Applies `name: value !priority; ...` declarations to a style object. */
export function addStyleString(style: CSSStyleDeclaration, source: string): void {
  for (const property of source.split(';')) {
    const match = /^\s*([\w-]+)\s*:\s*(.+?)(\s*!([\w-]+))?\s*$/.exec(property);
    if (match) {
      const [, name, value, , priority] = match;
      style.setProperty(name as string, value as string, priority || '');
    }
  }
}

/** An element the selector matches. */
export function selectorToElement(document: Document, selector: string): HTMLElement {
  const [tag, attributes] = parseSimpleCssSelector(selector);
  const element = document.createElement(tag ?? 'div');
  for (const name of Object.keys(attributes)) {
    const value = (attributes[name] as string[]).join(' ');
    if (name === 'style') addStyleString(element.style, value);
    else element.setAttribute(name, value);
  }
  return element;
}

function forceShow(element: HTMLElement): void {
  element.style.setProperty('visibility', 'hidden', 'important');
  element.style.setProperty('display', 'block', 'important');
}

/**
 * The selectors whose element has no `offsetParent` once attached: a cosmetic filter hid it.
 * Everything between attaching and removing the probe tree runs synchronously, so no frame is
 * painted with it. FingerprintJS calls `show()` on `<dialog>` elements; no selector of the 5.3.0
 * list creates one (a unit test checks), and `show()` can move focus, so the call is left out.
 */
export async function blockedSelectors(
  document: Document,
  selectors: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const root = document.createElement('div');
  forceShow(root);
  const probes = selectors.map((selector) => {
    const element = selectorToElement(document, selector);
    const holder = document.createElement('div');
    forceShow(holder);
    holder.appendChild(element);
    root.appendChild(holder);
    return { selector, element };
  });
  while (!document.body) await delay(50, signal);
  document.body.appendChild(root);
  try {
    return probes.filter(({ element }) => !element.offsetParent).map(({ selector }) => selector);
  } finally {
    removeQuietly(root);
  }
}
