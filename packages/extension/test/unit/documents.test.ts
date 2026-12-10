/**
 * The observer around `document.open()` and `document.write()`, which erase its listeners (review
 * finding extension-docs-2, fourth round): what was recorded goes out before the call, and the
 * pagehide flush is armed again after it, in the realm of the document whichever realm's method
 * ran.
 */

import { describe, expect, it } from 'vitest';
import type { Win } from '../../src/main-world/hooks.ts';
import { instrumentDocuments } from '../../src/main-world/instrument/documents.ts';
import { Recorder } from '../../src/main-world/recorder.ts';

function setup() {
  const log: string[] = [];
  class FakeDocument {
    readonly view: object;
    constructor(view: object) {
      this.view = view;
    }
    get defaultView(): object {
      return this.view;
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
  const win = {
    Document: FakeDocument,
    performance: { now: () => 1 },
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
    },
    emitAllRequests: false,
  });
  instrumentDocuments(win, recorder);
  const document = new FakeDocument(win);
  log.length = 0;
  return { log, recorder, document, FakeDocument };
}

describe('document.open() and document.write()', () => {
  it('sends what was recorded before the call erases the listeners, and arms the flush after', () => {
    for (const method of ['open', 'write', 'writeln'] as const) {
      const { log, recorder, document } = setup();
      recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
      log.length = 0;
      document[method]();
      expect(log.indexOf('send 1'), method).toBeGreaterThanOrEqual(0);
      expect(log.indexOf('send 1')).toBeLessThan(log.indexOf(method));
      expect(log.lastIndexOf('listen pagehide')).toBeGreaterThan(log.indexOf(method));
    }
  });

  it('only arms the flush again when there is nothing to send', () => {
    const { log, document } = setup();
    document.open();
    expect(log).toEqual(['listen pagehide', 'open', 'listen pagehide']);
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
    expect(asked).toEqual([0, 0]);
    expect(log).toEqual(['open']);
  });
});
