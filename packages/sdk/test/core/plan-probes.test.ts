import { describe, expect, it, vi } from 'vitest';
import { iceCollector } from '../../src/collectors/network/index.js';
import { collect } from '../../src/core/client.js';
import type { ProbeParameters } from '../../src/core/payload.js';
import {
  type PlanProbeOptions,
  runPlanProbes,
  withIceServers,
} from '../../src/core/plan-probes.js';
import type { Collector } from '../../src/core/types.js';
import { fakeContext } from '../fake-env.js';

// The probes of a collection plan (docs/specs/dedup.md, "Probe parameters"), with a page made of
// plain objects. test/browser/core/probes.spec.ts runs them in browsers.

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, () => void>();
  parentNode: FakeNode | null = null;
  src = '';
  href = '';
  rel = '';
  referrerPolicy = '';
  constructor(readonly tag: string) {}
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
  }
  removeChild(node: FakeNode) {
    this.children.splice(this.children.indexOf(node), 1);
    node.parentNode = null;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  fire(type: string) {
    this.listeners.get(type)?.();
  }
}

/** A page: what it created, and what is in it. `html` strings parse to one element each. */
function page() {
  const created: FakeNode[] = [];
  const head = new FakeNode('head');
  const body = new FakeNode('body');
  const entries: { name: string }[] = [];
  const scope = {
    location: { href: 'https://demo.example/', origin: 'https://demo.example', pathname: '/' },
    document: {
      head,
      body,
      createElement(tag: string) {
        const node = new FakeNode(tag);
        created.push(node);
        return node;
      },
      importNode: (node: FakeNode) => node,
    },
    DOMParser: class {
      parseFromString(html: string) {
        return { body: { childNodes: [new FakeNode(html)] } };
      }
    },
    performance: { now: () => performance.now(), getEntriesByType: () => entries },
  };
  const images = () => created.filter(({ tag }) => tag === 'img');
  const links = () => created.filter(({ tag }) => tag === 'link');
  return { scope, head, body, entries, images, links };
}

const PLAN_URL = 'https://api.example/base/plan';
const RESOLVER =
  'https://n-3b7e19c25d4f8a60-qbz3kfm7xw2pdj4a.r.probe.example.com/r.gif?t=h5ry2nw7kd3mq6vb';
const CSS = 'cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css';
const CSS_URL = `https://api.example/base/${CSS}`;

function run(
  scope: object,
  probes: ProbeParameters,
  options: Partial<PlanProbeOptions> = {},
): { promise: Promise<void>; done: () => boolean } {
  let over = false;
  const promise = runPlanProbes({ scope, probes, planUrl: PLAN_URL, ...options }).then(() => {
    over = true;
  });
  return { promise, done: () => over };
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the resolver probe', () => {
  it.each(['load', 'error'])('is one image, exactly as given, until its %s', async (event) => {
    const { scope, images, head, body } = page();
    const { promise, done } = run(scope, { resolverProbeUrl: RESOLVER });
    await turn();
    expect(images().map(({ src }) => src)).toEqual([RESOLVER]);
    expect(done()).toBe(false);
    images()[0]?.fire(event);
    await promise;
    // Never part of the page.
    expect([...head.children, ...body.children]).toEqual([]);
  });

  it('holds the run back no longer than the limit', async () => {
    const { scope } = page();
    const started = Date.now();
    await run(scope, { resolverProbeUrl: RESOLVER }, { limitMs: 30 }).promise;
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it.each(['http://n-1.r.probe.example.com/r.gif', 'javascript:alert(1)', '/r.gif', ''])(
    'is not loaded from %s',
    async (url) => {
      const { scope, images } = page();
      await run(scope, { resolverProbeUrl: url }).promise;
      expect(images()).toEqual([]);
    },
  );
});

describe('the CSS probes', () => {
  it('link the stylesheet with its markup until the loads are over, then go', async () => {
    const { scope, head, body, links, entries } = page();
    const markup = vi.fn((url: string) => `markup for ${url}`);
    const { promise, done } = run(
      scope,
      { cssProbeStylesheetUrl: CSS },
      { cssProbeMarkup: markup },
    );
    await turn();
    expect(markup).toHaveBeenCalledExactlyOnceWith(CSS_URL);
    expect(links()).toMatchObject([{ rel: 'stylesheet', href: CSS_URL, parentNode: head }]);
    expect(body.children.map(({ tag }) => tag)).toEqual([`markup for ${CSS_URL}`]);
    links()[0]?.fire('load');
    // Loads below the stylesheet's path keep it there; others do not count.
    for (let i = 0; i < 3; i++) {
      entries.push({ name: `https://api.example/base/${CSS.replace('s.css', `h/${i}`)}` });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(done()).toBe(false);
    }
    await promise;
    expect([...head.children, ...body.children]).toEqual([]);
  });

  it('go at once when the stylesheet does not load', async () => {
    const { scope, head, body, links } = page();
    const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, { cssProbeMarkup: () => 'm' });
    await turn();
    links()[0]?.fire('error');
    await promise;
    expect([...head.children, ...body.children]).toEqual([]);
  });

  it('go when the time is over', async () => {
    const { scope, head, body } = page();
    const { promise } = run(
      scope,
      { cssProbeStylesheetUrl: CSS },
      { cssProbeMarkup: () => 'm', limitMs: 40 },
    );
    await turn();
    expect(head.children).toHaveLength(1);
    await promise;
    await turn();
    expect([...head.children, ...body.children]).toEqual([]);
  });

  // docs/specs/dedup.md, "Probe parameters": a plan cannot load a stylesheet from anywhere else.
  it.each([
    `/${CSS}`,
    `https://other.example/${CSS}`,
    `//other.example/${CSS}`,
    `../${CSS}`,
    'cp/../../s.css',
    './s.css',
    `${CSS}?x=1`,
    `${CSS}#x`,
    'javascript:alert(1)',
    '',
  ])('leave %j alone', async (path) => {
    const { scope, links } = page();
    const markup = vi.fn(() => 'm');
    await run(scope, { cssProbeStylesheetUrl: path }, { cssProbeMarkup: markup }).promise;
    expect(markup).not.toHaveBeenCalled();
    expect(links()).toEqual([]);
  });

  it.each([
    ['the page gives no markup', undefined],
    ['it has none of that version', () => null],
    ['it fails to give it', () => Promise.reject(new Error('no such chunk'))],
  ])('are not loaded when %s', async (_name, cssProbeMarkup) => {
    const { scope, links, body } = page();
    await run(scope, { cssProbeStylesheetUrl: CSS }, { cssProbeMarkup }).promise;
    expect(links()).toEqual([]);
    expect(body.children).toEqual([]);
  });
});

describe('a stopped run', () => {
  const both = { resolverProbeUrl: RESOLVER, cssProbeStylesheetUrl: CSS };

  it('starts no probe', async () => {
    const { scope, images, links } = page();
    const markup = vi.fn(() => 'm');
    await run(scope, both, { cssProbeMarkup: markup, signal: AbortSignal.abort() }).promise;
    expect(markup).not.toHaveBeenCalled();
    expect([...images(), ...links()]).toEqual([]);
  });

  it('waits for none, and takes the CSS probes off the page', async () => {
    const { scope, head, body } = page();
    const controller = new AbortController();
    const { promise } = run(scope, both, {
      cssProbeMarkup: () => 'm',
      signal: controller.signal,
      limitMs: 60_000,
    });
    await turn();
    expect([head.children.length, body.children.length]).toEqual([1, 1]);
    controller.abort();
    await promise;
    await turn();
    expect([...head.children, ...body.children]).toEqual([]);
  });
});

describe('the ICE servers', () => {
  const servers = [
    { urls: ['stun:stun-a.probe.example.com:3478'] },
    { urls: ['turn:stun-a.probe.example.com:3478?transport=udp'], username: 'u', credential: 'c' },
  ];
  const other: Collector = { ...iceCollector, id: 'env.navigator' };

  it('go to media.ice unchanged', async () => {
    const given: unknown[] = [];
    class RTCPeerConnection {
      constructor(configuration: unknown) {
        given.push(configuration);
        throw new Error('enough');
      }
    }
    const [first, ice] = withIceServers([other, iceCollector], { iceServers: servers });
    expect(first).toBe(other);
    await expect(ice?.collect(fakeContext({ RTCPeerConnection }))).rejects.toThrow('enough');
    expect(given).toEqual([{ iceServers: servers }]);
  });

  it('add no collector that the page did not pass', () => {
    expect(withIceServers([other], { iceServers: servers })).toEqual([other]);
  });

  it.each([undefined, {}, { iceServers: [] }])('leave the list alone in %j', (probes) => {
    expect(withIceServers([iceCollector], probes)).toEqual([iceCollector]);
  });
});

describe('collect()', () => {
  const navigator: Collector = {
    id: 'env.navigator',
    version: 1,
    tier: 'T1',
    stability: 'M',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 1000,
    collect: async () => ({}),
  };
  const planOf = (mode: string) => ({
    planVersion: 1,
    planId: 'p_0123456789abcdef',
    mode,
    reason: mode === 'none' ? 'rate-limited' : 'new-browser',
    collect: ['env.navigator'],
    issuedAt: '2026-12-02T00:00:00Z',
    expiresAt: '2026-12-02T00:05:00Z',
    probes: { resolverProbeUrl: RESOLVER, cssProbeStylesheetUrl: CSS },
  });
  const start = (mode: string, sid: string) => {
    const at = page();
    const requests: string[] = [];
    const fetch = async (url: string) => {
      requests.push(url);
      const body = url.endsWith('/plan') ? planOf(mode) : { status: 'stored', nonce: 'n_next' };
      return new Response(JSON.stringify(body));
    };
    const markup = vi.fn((_url: string) => 'm');
    const done = collect({
      endpoint: 'https://api.example/base',
      sid,
      nonce: 'n_3b7e19c25d4f8a60',
      collectors: [navigator],
      contexts: false,
      scope: at.scope,
      fetch,
      cssProbeMarkup: markup,
    });
    return { ...at, requests, markup, done };
  };

  it('sends the payload only once the probes have ended', async () => {
    const { requests, images, links, markup, done } = start('full', 's_probes_full');
    await vi.waitFor(() => expect(links()).toHaveLength(1));
    // Resolved against the URL of the plan request.
    expect(markup).toHaveBeenCalledWith(CSS_URL);
    links()[0]?.fire('error');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toEqual(['https://api.example/base/plan']);
    images()[0]?.fire('load');
    expect((await done).status).toBe('sent');
    expect(requests.at(-1)).toBe('https://api.example/base/collect');
  });

  it('runs no probe of a plan that asks for nothing', async () => {
    const { images, links, done } = start('none', 's_probes_none');
    expect((await done).status).toBe('skipped');
    expect([...images(), ...links()]).toEqual([]);
  });
});
