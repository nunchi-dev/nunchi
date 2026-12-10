// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { focusById, h, replaceChildren } from '../src/ui/dom.js';

const region = () => document.getElementById('region') as HTMLElement;
const run = (disabled: boolean) => h('button', { type: 'button', id: 'run', disabled }, 'Run');

beforeEach(() => {
  document.body.innerHTML =
    '<div id="region"></div><button type="button" id="elsewhere">Elsewhere</button>';
});

describe('replaceChildren', () => {
  it('keeps focus on an element with the same id', () => {
    replaceChildren(region(), run(false));
    (document.getElementById('run') as HTMLElement).focus();
    replaceChildren(region(), run(false));
    expect(document.activeElement?.id).toBe('run');
  });

  it('gives focus back to a control once its action no longer disables it', () => {
    replaceChildren(region(), run(false));
    (document.getElementById('run') as HTMLElement).focus();
    // While the action runs the control is disabled and cannot hold focus.
    replaceChildren(region(), run(true));
    expect(document.activeElement).toBe(document.body);
    replaceChildren(region(), run(true));
    replaceChildren(region(), run(false));
    expect(document.activeElement?.id).toBe('run');
  });

  it('leaves focus where the visitor moved it in the meantime', () => {
    replaceChildren(region(), run(false));
    (document.getElementById('run') as HTMLElement).focus();
    replaceChildren(region(), run(true));
    (document.getElementById('elsewhere') as HTMLElement).focus();
    replaceChildren(region(), run(false));
    expect(document.activeElement?.id).toBe('elsewhere');
  });
});

describe('focusById', () => {
  it('moves focus only when it was lost', () => {
    replaceChildren(region(), run(false));
    (document.getElementById('elsewhere') as HTMLElement).focus();
    focusById('run');
    expect(document.activeElement?.id).toBe('elsewhere');
    (document.activeElement as HTMLElement).blur();
    focusById('run');
    expect(document.activeElement?.id).toBe('run');
  });
});
