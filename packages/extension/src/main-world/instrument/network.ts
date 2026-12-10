/**
 * Network requests made from page scripts: `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`,
 * `sendBeacon` and URL properties of elements. The extension records requests to local targets
 * and requests from scripts that made fingerprinting calls; Radar records every request.
 */

import { classifyUrl, isLocalTarget } from '../../core/address.ts';
import {
  arg,
  bare,
  getterOf,
  hookAccessor,
  hookConstructor,
  hookMethod,
  methodOf,
  protoOf,
  type Win,
} from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';
import { SafeWeakMap, sliceOf, upperOf } from '../safe.ts';

/** Element URLs shorter than this are not checked for uploads from fingerprinting scripts. */
const ELEMENT_UPLOAD_MIN_URL = 200;

const ELEMENT_URL_PROPERTIES = [
  ['HTMLImageElement', 'src'],
  ['HTMLScriptElement', 'src'],
  ['HTMLIFrameElement', 'src'],
  ['HTMLLinkElement', 'href'],
  ['HTMLMediaElement', 'src'],
] as const;

export function instrumentNetwork(win: Win, rec: Recorder): void {
  const urlProto = protoOf(win, 'URL');
  const urlHref = getterOf(urlProto, 'href');
  const requestProto = protoOf(win, 'Request');
  const requestUrl = getterOf(requestProto, 'url');
  const requestMethod = getterOf(requestProto, 'method');
  const blobProto = protoOf(win, 'Blob');
  const blobSize = getterOf(blobProto, 'size');
  const arrayBufferProto = protoOf(win, 'ArrayBuffer');
  const arrayBufferLength = getterOf(arrayBufferProto, 'byteLength');
  const typedArrayProto = P.getPrototypeOf(protoOf(win, 'Uint8Array') ?? {}) ?? undefined;
  const typedArrayLength = getterOf(typedArrayProto, 'byteLength');
  const dataViewProto = protoOf(win, 'DataView');
  const dataViewLength = getterOf(dataViewProto, 'byteLength');
  const searchParamsProto = protoOf(win, 'URLSearchParams');
  const searchParamsString = methodOf(searchParamsProto, 'toString');
  const baseUri = getterOf(protoOf(win, 'Node'), 'baseURI');
  const document = win.document;

  // What an object is, is told by which getter reads it, not by its prototype, which the page can
  // change (review finding extension-docs-r5-4).
  const urlString = (value: unknown): string | undefined => {
    if (typeof value === 'string') return value;
    const href = urlHref(value);
    return typeof href === 'string' ? href : undefined;
  };

  const bodyBytes = (body: unknown): number | undefined => {
    if (typeof body === 'string') return body.length;
    if (typeof body !== 'object' || body === null) return undefined;
    const size =
      blobSize(body) ?? arrayBufferLength(body) ?? typedArrayLength(body) ?? dataViewLength(body);
    if (typeof size === 'number') return size;
    const text = searchParamsString(body);
    return typeof text === 'string' ? text.length : undefined;
  };

  const note = (
    api: string,
    rawUrl: unknown,
    method: string | undefined,
    size: number | undefined,
    element = false,
  ) => {
    const url = urlString(rawUrl);
    if (url === undefined) return;
    const base = baseUri(document);
    const classified = classifyUrl(url, typeof base === 'string' ? base : win.location.href);
    if (!classified) return;
    const data: Record<string, unknown> = bare({
      url: sliceOf(classified.url, 0, 2048),
      target: classified.target,
    });
    if (method) data.method = sliceOf(upperOf(method), 0, 16);
    if (typeof size === 'number') data.bodyBytes = size;
    if (isLocalTarget(classified.target) || rec.emitAllRequests) {
      rec.record('net.request', api, data);
      return;
    }
    if (rec.fingerprintScripts.size === 0) return;
    if (element && classified.url.length < ELEMENT_UPLOAD_MIN_URL) return;
    rec.recordIf('net.request', api, data, (script) =>
      script === undefined ? false : rec.fingerprintScripts.has(script.url),
    );
  };

  const fetchOwner = P.getOwnPropertyDescriptor(win, 'fetch') ? win : protoOf(win, 'Window');
  hookMethod(fetchOwner, 'fetch', (_self, args) => {
    // Not destructured: that goes through the array iterator, which the page can replace.
    const input = arg(args, 0);
    const init = arg(args, 1);
    let url: unknown = input;
    let method: unknown;
    const requested = requestUrl(input);
    if (requested !== undefined) {
      url = requested;
      method = requestMethod(input);
    }
    let body: unknown;
    if (typeof init === 'object' && init !== null) {
      const options = init as { method?: unknown; body?: unknown };
      if (typeof options.method === 'string') method = options.method;
      body = options.body;
    }
    note('fetch', url, typeof method === 'string' ? method : 'GET', bodyBytes(body));
  });

  const xhrProto = protoOf(win, 'XMLHttpRequest');
  const opened = new SafeWeakMap<object, { method: string | undefined; url: unknown }>();
  hookMethod(xhrProto, 'open', (self, args, _result, threw) => {
    if (threw || typeof self !== 'object' || self === null) return;
    const method = arg(args, 0);
    opened.set(self, {
      method: typeof method === 'string' ? method : undefined,
      url: urlString(arg(args, 1)),
    });
  });
  hookMethod(xhrProto, 'send', (self, args, _result, threw) => {
    if (threw || typeof self !== 'object' || self === null) return;
    const request = opened.get(self);
    if (request) note('XMLHttpRequest.send', request.url, request.method, bodyBytes(arg(args, 0)));
  });

  // Indexed loops: child frames are instrumented while page scripts run (see safe.ts).
  const sockets = ['WebSocket', 'EventSource'];
  for (let i = 0; i < sockets.length; i++) {
    const name = sockets[i] as string;
    hookConstructor(win, name, (_instance, args) => note(name, arg(args, 0), undefined, undefined));
  }

  hookMethod(protoOf(win, 'Navigator'), 'sendBeacon', (_self, args) => {
    note('Navigator.sendBeacon', arg(args, 0), 'POST', bodyBytes(arg(args, 1)));
  });

  for (let i = 0; i < ELEMENT_URL_PROPERTIES.length; i++) {
    const name = (ELEMENT_URL_PROPERTIES[i] as readonly [string, string])[0];
    const property = (ELEMENT_URL_PROPERTIES[i] as readonly [string, string])[1];
    hookAccessor(protoOf(win, name), property, {
      set: (_self, value) => note(`${name}.${property}`, value, 'GET', undefined, true),
    });
  }
}
