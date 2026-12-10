/**
 * The observer around `document.open()` and `document.write()`, which erase its listeners (review
 * findings extension-docs-2 and -r5-1): the pagehide flush is armed again after the call, in the
 * realm of the document whichever realm's method ran, and what was recorded is sent before it,
 * now and then.
 */

import { describe, expect, it } from 'vitest';
import type { Win } from '../../src/main-world/hooks.ts';
import { instrumentDocuments } from '../../src/main-world/instrument/documents.ts';
import { Recorder } from '../../src/main-world/recorder.ts';

function setup(
  page: { state: string; script?: object | null } = { state: 'complete' },
  everyScript = false,
) {
  const log: string[] = [];
  class FakeDocument {
    readonly view: object;
    constructor(view: object) {
      this.view = view;
    }
    get defaultView(): object {
      return this.view;
    }
    get readyState(): string {
      return page.state;
    }
    get currentScript(): object | null {
      return page.script ?? null;
    }
    open(): FakeDocument {
      log.push('open');
      return this;
    }
    write(): void {
      log.push('write');
    }
    writeln(): void {
      log.push('writeln');
    }
  }
  let now = 1000;
  const win = {
    Document: FakeDocument,
    performance: { now: () => now },
    setTimeout: () => 0,
    crypto: { getRandomValues: (bytes: Uint8Array) => bytes },
    addEventListener: (type: string) => log.push(`listen ${type}`),
    location: { href: 'https://shop.example/' },
  } as unknown as Win & { top: unknown; parent: unknown };
  win.top = win;
  win.parent = win;
  const recorder = new Recorder(win, {
    transport: {
      send: (json) => {
        log.push(`send ${(JSON.parse(json) as { events: unknown[] }).events.length}`);
        return true;
      },
      retry: () => {},
    },
    emitAllRequests: false,
    everyScript,
  });
  instrumentDocuments(win, recorder);
  const document = new FakeDocument(win);
  log.length = 0;
  const advance = (ms: number) => {
    now += ms;
  };
  return { log, recorder, document, FakeDocument, advance };
}

describe('document.open() and document.write()', () => {
  it('sends what was recorded before document.open(), and arms the flush after', () => {
    const { log, recorder, document } = setup();
    recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
    log.length = 0;
    document.open();
    expect(log.indexOf('send 1')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('send 1')).toBeLessThan(log.indexOf('open'));
    expect(log.lastIndexOf('listen pagehide')).toBeGreaterThan(log.indexOf('open'));
  });

  // Review finding extension-docs-2, sixth round: a script it writes can remove the frame.
  it('sends what was recorded before a write', () => {
    for (const method of ['write', 'writeln'] as const) {
      for (const state of ['loading', 'interactive', 'complete']) {
        const { log, recorder, document } = setup({ state });
        recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
        log.length = 0;
        document[method]();
        expect(log.indexOf('send 1'), `${method} ${state}`).toBeGreaterThanOrEqual(0);
        expect(log.indexOf('send 1')).toBeLessThan(log.indexOf(method));
      }
    }
  });

  // Such a write reopens nothing if the parser runs the script, but does if it was added
  // meanwhile (review finding extension-docs-2, ninth round).
  it('does not let a write of a script element use up the flush of the other calls', () => {
    const sentBy = (calls: readonly (readonly [string, object | null, string])[], wait = 0) => {
      const page = { state: 'loading', script: null as object | null };
      const { log, recorder, document, advance } = setup(page);
      for (const [state, script, method] of calls) {
        page.state = state;
        page.script = script;
        recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
        document[method as 'write']();
        advance(wait);
      }
      return log.filter((entry) => entry.startsWith('send')).length;
    };
    const parsed = ['loading', {}, 'write'] as const;
    const parsedLine = ['loading', {}, 'writeln'] as const;
    const others = [
      ['loading', null, 'write'],
      ['complete', {}, 'write'],
      ['interactive', {}, 'writeln'],
      ['loading', {}, 'open'],
    ] as const;
    expect(sentBy([parsed])).toBe(1);
    expect(sentBy([parsed, parsedLine, parsed])).toBe(1);
    expect(sentBy([parsed, parsedLine, parsed], 200)).toBe(3);
    for (const other of others) {
      expect(sentBy([parsed, other]), other.join()).toBe(2);
      expect(sentBy([other, parsed]), other.join()).toBe(2);
      expect(sentBy([other, others[0], others[3]]), other.join()).toBe(1);
    }
  });

  // Review finding radar-r11-1: the first batch tells Radar the document's origin, once it listens.
  it("does not send what was recorded before a script element's write in Radar's build", () => {
    for (const method of ['write', 'writeln'] as const) {
      const { log, recorder, document } = setup({ state: 'loading', script: {} }, true);
      recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
      log.length = 0;
      document[method]();
      expect(log).toEqual([method, 'listen pagehide']);
      document.open();
      expect(log).toContain('send 1');
    }
    for (const page of [{ state: 'loading' }, { state: 'complete', script: {} }]) {
      const { log, recorder, document } = setup(page, true);
      recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
      document.write();
      expect(log).toContain('send 1');
    }
  });

  it('sends at most one batch per flush delay for a page that reopens documents in a loop', () => {
    const { log, recorder, document, advance } = setup();
    const sent = () => log.filter((entry) => entry.startsWith('send'));
    for (let i = 0; i < 40; i++) {
      recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: i });
      document[(['open', 'write', 'writeln'] as const)[i % 3] ?? 'open']();
    }
    expect(sent()).toEqual(['send 1']);
    advance(200);
    document.open();
    expect(sent()).toEqual(['send 1', 'send 39']);
  });

  it('only arms the flush again when there is nothing to send', () => {
    const { log, document } = setup();
    document.open();
    expect(log).toEqual(['open', 'listen pagehide']);
  });

  it("leaves another realm's document to its own observer", () => {
    const { log, recorder, FakeDocument } = setup();
    recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
    log.length = 0;
    const asked: unknown[] = [];
    const view = {};
    Object.defineProperty(view, Symbol.for('nunchi.observer'), {
      value: (lost: unknown) => asked.push(lost),
    });
    // The page calls this realm's `open` on a document of another one.
    new FakeDocument(view).open();
    expect(asked).toEqual([undefined]);
    // Nothing is armed here after the call.
    expect(log.at(-1)).toBe('open');
  });
});
