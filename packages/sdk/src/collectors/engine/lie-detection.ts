import { attempt, documentOf, removeQuietly } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/**
 * API members anti-detect tools and extensions commonly patch: [owner path, member, kind].
 * `get` members are accessors on a prototype; `call` members are methods.
 */
const MEMBERS: ReadonlyArray<readonly [string, string, 'get' | 'call']> = [
  ['Navigator.prototype', 'userAgent', 'get'],
  ['Navigator.prototype', 'appVersion', 'get'],
  ['Navigator.prototype', 'platform', 'get'],
  ['Navigator.prototype', 'vendor', 'get'],
  ['Navigator.prototype', 'language', 'get'],
  ['Navigator.prototype', 'languages', 'get'],
  ['Navigator.prototype', 'hardwareConcurrency', 'get'],
  ['Navigator.prototype', 'deviceMemory', 'get'],
  ['Navigator.prototype', 'maxTouchPoints', 'get'],
  ['Navigator.prototype', 'webdriver', 'get'],
  ['Navigator.prototype', 'plugins', 'get'],
  ['Navigator.prototype', 'userAgentData', 'get'],
  ['Screen.prototype', 'width', 'get'],
  ['Screen.prototype', 'height', 'get'],
  ['Screen.prototype', 'availWidth', 'get'],
  ['Screen.prototype', 'availHeight', 'get'],
  ['Screen.prototype', 'colorDepth', 'get'],
  ['HTMLCanvasElement.prototype', 'toDataURL', 'call'],
  ['HTMLCanvasElement.prototype', 'toBlob', 'call'],
  ['HTMLCanvasElement.prototype', 'getContext', 'call'],
  ['CanvasRenderingContext2D.prototype', 'getImageData', 'call'],
  ['CanvasRenderingContext2D.prototype', 'measureText', 'call'],
  ['CanvasRenderingContext2D.prototype', 'fillText', 'call'],
  ['WebGLRenderingContext.prototype', 'getParameter', 'call'],
  ['WebGLRenderingContext.prototype', 'readPixels', 'call'],
  ['WebGL2RenderingContext.prototype', 'getParameter', 'call'],
  ['AudioBuffer.prototype', 'getChannelData', 'call'],
  ['AnalyserNode.prototype', 'getFloatFrequencyData', 'call'],
  ['Element.prototype', 'getBoundingClientRect', 'call'],
  ['Element.prototype', 'getClientRects', 'call'],
  ['Date.prototype', 'getTimezoneOffset', 'call'],
  ['Intl.DateTimeFormat.prototype', 'resolvedOptions', 'call'],
  ['Function.prototype', 'toString', 'call'],
  ['Permissions.prototype', 'query', 'call'],
  ['MediaDevices.prototype', 'enumerateDevices', 'call'],
];

/** Getter values compared with a fresh same-origin `about:blank` iframe. */
const COMPARED: ReadonlyArray<readonly [string, string]> = [
  ['navigator', 'userAgent'],
  ['navigator', 'platform'],
  ['navigator', 'language'],
  ['navigator', 'hardwareConcurrency'],
  ['navigator', 'deviceMemory'],
  ['navigator', 'webdriver'],
  ['screen', 'width'],
  ['screen', 'height'],
  ['screen', 'colorDepth'],
];

const EXTENSION_URL = /(chrome|moz|safari-web|ms-browser)-extension:\/\//;

export interface MemberCheck {
  readonly member: string;
  /** False when the member is absent in this engine. */
  readonly present: boolean;
  /** `Function.prototype.toString` output looks native for this name. */
  readonly native: boolean | null;
  readonly name: string | null;
  readonly length: number | null;
  /** Native accessors and methods have no own `prototype` property. */
  readonly hasPrototype: boolean | null;
  /** An own property on the instance shadows the prototype accessor (navigator, screen). */
  readonly shadowedOnInstance: boolean | null;
  /** Calling with a foreign receiver: natives throw a TypeError ("Illegal invocation"). */
  readonly foreignReceiver: SignalError | 'no-error' | 'promise' | null;
  /** The foreign-receiver error stack names an extension URL. */
  readonly stackNamesExtension: boolean;
}

/** Raw tamper indicators (registry: engine.lie-detection, catalog J8). */
export interface LieDetectionRaw {
  readonly members: MemberCheck[];
  /** `Function.prototype.toString` applied to itself is native. */
  readonly toStringNative: boolean | null;
  /** Values that differ from a fresh about:blank iframe of the same origin. */
  readonly cleanFrameMismatches: string[] | null;
  readonly cleanFrameError: SignalError | null;
}

function resolve(scope: object, path: string): unknown {
  let target: unknown = scope;
  for (const part of path.split('.')) target = readProp(target, part);
  return target;
}

function looksNative(source: string, name: string): boolean {
  const bare = name.replace(/^get /, '');
  return new RegExp(
    `^function\\s+(get\\s+)?${bare.replace(/[$]/g, '\\$')}\\s*\\(\\)\\s*\\{\\s*\\[native code\\]\\s*\\}$`,
  ).test(source);
}

function check(
  scope: object,
  ownerPath: string,
  member: string,
  kind: 'get' | 'call',
): MemberCheck {
  const label = `${ownerPath}.${member}`;
  const owner = resolve(scope, ownerPath);
  const descriptor = attempt(() =>
    owner ? Object.getOwnPropertyDescriptor(owner, member) : undefined,
  );
  const fn = descriptor.ok
    ? kind === 'get'
      ? descriptor.value?.get
      : descriptor.value?.value
    : undefined;
  if (typeof fn !== 'function') {
    return {
      member: label,
      present: false,
      native: null,
      name: null,
      length: null,
      hasPrototype: null,
      shadowedOnInstance: null,
      foreignReceiver: null,
      stackNamesExtension: false,
    };
  }
  const source = attempt(() => Function.prototype.toString.call(fn));
  const instance = ownerPath.startsWith('Navigator')
    ? readProp(scope, 'navigator')
    : ownerPath.startsWith('Screen')
      ? readProp(scope, 'screen')
      : undefined;
  let foreignReceiver: MemberCheck['foreignReceiver'] = null;
  let stackNamesExtension = false;
  try {
    const result = (fn as (this: unknown) => unknown).call(Object.create(null));
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<unknown>).then(undefined, () => undefined);
      foreignReceiver = 'promise';
    } else {
      foreignReceiver = 'no-error';
    }
  } catch (error) {
    const err = error as { name?: unknown; message?: unknown; stack?: unknown };
    foreignReceiver = { name: String(err?.name ?? 'Error'), message: String(err?.message ?? '') };
    stackNamesExtension = typeof err?.stack === 'string' && EXTENSION_URL.test(err.stack);
  }
  const name = attempt(() => (fn as { name: string }).name);
  const length = attempt(() => (fn as { length: number }).length);
  return {
    member: label,
    present: true,
    native: source.ok ? looksNative(source.value, member) : null,
    name: name.ok ? name.value : null,
    length: length.ok ? length.value : null,
    hasPrototype: Object.hasOwn(fn, 'prototype'),
    shadowedOnInstance:
      instance !== undefined && kind === 'get' ? Object.hasOwn(instance as object, member) : null,
    foreignReceiver,
    stackNamesExtension,
  };
}

function cleanFrameMismatches(scope: object): string[] {
  const document = documentOf(scope);
  const parent = document?.body ?? document?.documentElement;
  if (!document || !parent) throw new Error('no document for a clean frame');
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'display:none';
  parent.appendChild(frame);
  try {
    const clean = frame.contentWindow;
    if (!clean) throw new Error('clean frame has no window');
    const mismatches: string[] = [];
    for (const [object, key] of COMPARED) {
      const outer = readProp(readProp(scope, object), key);
      const inner = readProp(readProp(clean, object), key);
      if (!Object.is(outer, inner)) mismatches.push(`${object}.${key}`);
    }
    const outerLanguages = readProp(readProp(scope, 'navigator'), 'languages');
    const innerLanguages = readProp(readProp(clean, 'navigator'), 'languages');
    if (JSON.stringify(outerLanguages) !== JSON.stringify(innerLanguages)) {
      mismatches.push('navigator.languages');
    }
    return mismatches;
  } finally {
    removeQuietly(frame);
  }
}

export const lieDetectionCollector: Collector<LieDetectionRaw> = {
  id: 'engine.lie-detection',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'iframe'],
  timeoutMs: 1000,
  params: {
    members: MEMBERS.map(([owner, member, kind]) => `${kind}:${owner}.${member}`),
    compared: COMPARED.map(([object, key]) => `${object}.${key}`).concat('navigator.languages'),
  },
  async collect({ env }) {
    const scope = env.global;
    const members = MEMBERS.map(([owner, member, kind]) => check(scope, owner, member, kind));
    const selfSource = attempt(() => Function.prototype.toString.call(Function.prototype.toString));
    const clean = attempt(() => cleanFrameMismatches(scope));
    return {
      members,
      toStringNative: selfSource.ok ? looksNative(selfSource.value, 'toString') : null,
      cleanFrameMismatches: clean.ok ? clean.value : null,
      cleanFrameError: clean.ok ? null : clean.error,
    };
  },
};
