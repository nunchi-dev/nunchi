/**
 * Stack trace parsing for script attribution. Handles V8 (Chrome, Edge) and SpiderMonkey
 * (Firefox) formats, including code created by `eval` and `new Function`, which is attributed to
 * the script that created it, and script elements Firefox reads as injected, which are attributed
 * to their document.
 */

import type { ScriptRef } from './events.ts';

export interface StackFrame {
  fn?: string;
  url: string;
  line?: number;
  col?: number;
}

const V8_FRAME = /^\s*at (?:async )?(?:(.*?) \((.*)\)|(.*))$/;
const LOCATION = /^(.*?):(\d+)(?::(\d+))?$/;
const V8_EVAL_ORIGIN = /eval at [^(]*\((.*?)\)(?:, |$)/;
// Firefox names a script element's text `<url> line N > injectedScript`. Firefox 159 gives the
// document's URL even when a script file inserted the element (N is then that file's line), so
// such code goes to its document; whatever URL the name gives, the code goes to it.
const SM_EVAL = /^(.*?) line (\d+) > (?:eval|Function|injectedScript)/;

export function parseStack(stack: string): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const rawLine of stack.split('\n')) {
    const line = rawLine.trimEnd();
    if (line === '') continue;
    const frame = line.trimStart().startsWith('at ')
      ? parseV8Line(line)
      : parseSpiderMonkeyLine(line);
    if (frame) frames.push(frame);
  }
  return frames;
}

function parseV8Line(line: string): StackFrame | undefined {
  const match = V8_FRAME.exec(line);
  if (!match) return undefined;
  const fn = match[1];
  let location = match[2] ?? match[3] ?? '';
  // `eval at outer (https://a/b.js:1:2), <anonymous>:3:4`: attribute to the outer script.
  if (location.includes('eval at ')) {
    let inner = location;
    let origin = V8_EVAL_ORIGIN.exec(inner);
    while (origin?.[1]?.includes('eval at ')) {
      inner = origin[1];
      origin = V8_EVAL_ORIGIN.exec(inner);
    }
    if (!origin?.[1]) return undefined;
    location = origin[1];
  }
  return toFrame(fn, location);
}

function parseSpiderMonkeyLine(line: string): StackFrame | undefined {
  const at = line.indexOf('@');
  if (at === -1) return undefined;
  const fn = line.slice(0, at);
  const location = line.slice(at + 1);
  const evalMatch = SM_EVAL.exec(location);
  if (evalMatch) {
    const url = evalMatch[1] ?? '';
    // Nested evals: `a.js line 1 > eval line 2 > eval:1:1` → the outermost script is a.js.
    return url === '' ? undefined : { ...(fn ? { fn } : {}), url, line: Number(evalMatch[2]) };
  }
  return toFrame(fn === '' ? undefined : fn, location);
}

function toFrame(fn: string | undefined, location: string): StackFrame | undefined {
  const match = LOCATION.exec(location.trim());
  if (!match) return undefined;
  const url = match[1] ?? '';
  if (url === '' || url === '<anonymous>' || url === 'native') return undefined;
  const frame: StackFrame = { url, line: Number(match[2]) };
  if (match[3] !== undefined) frame.col = Number(match[3]);
  if (fn !== undefined && fn !== '') frame.fn = fn;
  return frame;
}

const EXTENSION_SCHEMES = ['chrome-extension://', 'moz-extension://', 'safari-web-extension://'];

/**
 * The first frame that belongs to the page: skips the observer's own frames (by URL) and frames
 * from any browser extension.
 */
export function firstPageFrame(
  frames: readonly StackFrame[],
  selfUrls: readonly string[],
): StackFrame | undefined {
  return frames.find(
    (frame) =>
      !selfUrls.includes(frame.url) && !EXTENSION_SCHEMES.some((s) => frame.url.startsWith(s)),
  );
}

export function pageFrames(
  frames: readonly StackFrame[],
  selfUrls: readonly string[],
): StackFrame[] {
  return frames.filter(
    (frame) =>
      !selfUrls.includes(frame.url) && !EXTENSION_SCHEMES.some((s) => frame.url.startsWith(s)),
  );
}

export function toScriptRef(frame: StackFrame): ScriptRef {
  const ref: ScriptRef = { url: frame.url };
  if (frame.line !== undefined) ref.line = frame.line;
  if (frame.col !== undefined) ref.col = frame.col;
  return ref;
}

export function formatFrame(frame: StackFrame): string {
  const position = [frame.url, frame.line, frame.col].filter((p) => p !== undefined).join(':');
  return frame.fn ? `${frame.fn} (${position})` : position;
}
