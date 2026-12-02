/**
 * The network-rule part of the Adblock Plus filter syntax, as EasyList, EasyPrivacy and similar
 * lists use it (with the uBlock Origin extensions those lists rely on), enough to decide whether a
 * content blocker would block a script, or a frame, requested by a given page:
 *
 * - patterns with `||` domain anchors, `|` start and end anchors, `*` wildcards and the `^`
 *   separator, and regular-expression rules written `/.../`; `@@` exceptions;
 * - resource types as a union (`$script,image` applies to scripts and images), negated types
 *   (`$~image`) and `all`;
 * - party (`third-party`/`3p`, `~third-party`/`1p`/`first-party`, `strict1p`, `strict3p`), page
 *   domains (`domain=`/`from=`, with `~` exclusions and `name.*` entities), request domains (`to=`,
 *   `denyallow=`), `method=`, `match-case`;
 * - `important` (beats exceptions), `badfilter` (cancels the rule it repeats), `@@...$document`
 *   (no blocking on that page), and `redirect=`/`rewrite=`/`empty`/`mp4`, which block by
 *   answering with a stand-in resource.
 *
 * Rules that change a response instead of blocking it (`csp=`, `removeparam=`, `header=`,
 * `redirect-rule=`, ...), cosmetic rules and anything with an option Radar does not model are
 * ignored, and the ignored network rules are counted so the report can say so.
 *
 * Radar ships no list. Pass the lists you want to compare against with `--blocklist <file>`.
 */

import { sameSite } from '@nunchi/extension/core';
import { getPublicSuffix } from 'tldts';

/** The request types Radar asks about: scripts, and frames for code inline in a frame. */
export type RequestType = 'script' | 'subdocument';

export interface BlockDecision {
  blocked: boolean;
  /** The rule that decided, as written in the list. */
  rule?: string;
}

interface DomainList {
  include: string[];
  exclude: string[];
}

export interface Rule {
  text: string;
  exception: boolean;
  important: boolean;
  badfilter: boolean;
  regex: RegExp;
  /** Positive resource types; undefined means every type but `document` and `popup`. */
  types?: ReadonlySet<string>;
  excludedTypes?: ReadonlySet<string>;
  party?: 'first' | 'third' | 'strict-first' | 'strict-third';
  domains?: DomainList;
  to?: DomainList;
  denyallow?: string[];
  /** Host of a `||host^` rule, for the host index. */
  anchorHost?: string;
  /** A literal token every matching URL contains as a whole token, for the token index. */
  token?: string;
  /** Pattern and options without `badfilter`, to find the rules a `badfilter` cancels. */
  key: string;
}

const TYPES: Record<string, string> = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  'object-subrequest': 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'subdocument',
  frame: 'subdocument',
  ping: 'ping',
  beacon: 'ping',
  websocket: 'websocket',
  webrtc: 'webrtc',
  document: 'document',
  doc: 'document',
  font: 'font',
  media: 'media',
  other: 'other',
  popup: 'popup',
  popunder: 'popup',
};

/** Options that make a rule block with a stand-in resource: still a block for this purpose. */
const BLOCKING_REDIRECTS = new Set(['redirect', 'rewrite', 'empty', 'mp4']);
/** Options without effect on whether a request is blocked. */
const NEUTRAL = new Set(['', 'collapse', '~collapse', 'reason']);

export type ParseResult =
  | { kind: 'rule'; rule: Rule }
  /** A network rule Radar cannot evaluate, or one that never blocks a request. */
  | { kind: 'ignored'; reason: string }
  /** Comments, headers, cosmetic rules, empty lines. */
  | { kind: 'none' };

export class Blocklist {
  readonly name: string;
  /** Network rules evaluated. */
  readonly ruleCount: number;
  /** Network rules ignored: unsupported options, or rules that modify instead of block. */
  readonly ignoredCount: number;
  private readonly byHost = new Map<string, Rule[]>();
  private readonly byToken = new Map<string, Rule[]>();
  private readonly untokenized: Rule[] = [];
  private readonly pageExceptions: Rule[] = [];

  /** `index: false` checks every rule for every request (for tests of the index). */
  constructor(name: string, text: string, options: { index?: boolean } = {}) {
    this.name = name;
    const index = options.index !== false;
    const rules: Rule[] = [];
    const cancelled = new Set<string>();
    let ignored = 0;
    for (const line of text.split(/\r?\n/)) {
      const parsed = parseLine(line.trim());
      if (parsed.kind === 'ignored') ignored += 1;
      if (parsed.kind !== 'rule') continue;
      if (parsed.rule.badfilter) cancelled.add(parsed.rule.key);
      else rules.push(parsed.rule);
    }
    let count = 0;
    for (const rule of rules) {
      if (cancelled.has(rule.key)) continue;
      count += 1;
      if (rule.exception && appliesToType(rule, 'document')) this.pageExceptions.push(rule);
      if (index && rule.anchorHost) push(this.byHost, rule.anchorHost, rule);
      else if (index && rule.token) push(this.byToken, rule.token, rule);
      else this.untokenized.push(rule);
    }
    this.ruleCount = count;
    this.ignoredCount = ignored + (rules.length - count);
  }

  /** Would a script loaded from `url` by `pageUrl` be blocked? */
  matchScript(url: string, pageUrl: string): BlockDecision {
    return this.match(url, pageUrl, 'script');
  }

  /** Would a request of `type` for `url`, made by the page at `pageUrl`, be blocked? */
  match(url: string, pageUrl: string, type: RequestType): BlockDecision {
    let request: URL;
    let page: URL;
    try {
      request = new URL(url);
      page = new URL(pageUrl);
    } catch {
      return { blocked: false };
    }
    const context: MatchContext = {
      url,
      type,
      host: request.hostname.toLowerCase(),
      pageHost: page.hostname.toLowerCase(),
      thirdParty: !sameSite(url, pageUrl),
    };
    // `@@...$document` turns blocking off on the whole page.
    const pageContext: MatchContext = {
      url: pageUrl,
      type: 'document',
      host: context.pageHost,
      pageHost: context.pageHost,
      thirdParty: false,
    };
    const pageException = this.pageExceptions.find((rule) => applies(rule, pageContext));
    if (pageException) return { blocked: false, rule: pageException.text };

    const candidates = this.candidates(context);
    const important = candidates.find((r) => !r.exception && r.important && applies(r, context));
    if (important) return { blocked: true, rule: important.text };
    const exception = candidates.find((r) => r.exception && applies(r, context));
    if (exception) return { blocked: false, rule: exception.text };
    const block = candidates.find((r) => !r.exception && applies(r, context));
    return block ? { blocked: true, rule: block.text } : { blocked: false };
  }

  private candidates(context: MatchContext): Rule[] {
    const rules: Rule[] = [];
    const labels = context.host.split('.');
    for (let i = 0; i < labels.length; i++) {
      rules.push(...(this.byHost.get(labels.slice(i).join('.')) ?? []));
    }
    for (const token of urlTokens(context.url)) rules.push(...(this.byToken.get(token) ?? []));
    rules.push(...this.untokenized);
    return rules;
  }
}

interface MatchContext {
  url: string;
  type: RequestType | 'document';
  host: string;
  pageHost: string;
  thirdParty: boolean;
}

function push(map: Map<string, Rule[]>, key: string, rule: Rule): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(rule);
  else map.set(key, [rule]);
}

function appliesToType(rule: Rule, type: string): boolean {
  if (rule.excludedTypes?.has(type)) return false;
  if (rule.types) return rule.types.has(type);
  return type !== 'document' && type !== 'popup';
}

function applies(rule: Rule, context: MatchContext): boolean {
  if (!appliesToType(rule, context.type)) return false;
  switch (rule.party) {
    case 'first':
      if (context.thirdParty) return false;
      break;
    case 'third':
      if (!context.thirdParty) return false;
      break;
    case 'strict-first':
      if (context.host !== context.pageHost) return false;
      break;
    case 'strict-third':
      if (context.host === context.pageHost) return false;
      break;
  }
  if (rule.domains && !inDomainList(context.pageHost, rule.domains)) return false;
  if (rule.to && !inDomainList(context.host, rule.to)) return false;
  if (rule.denyallow?.some((d) => hostMatches(context.host, d))) return false;
  return rule.regex.test(context.url);
}

function inDomainList(host: string, list: DomainList): boolean {
  if (list.exclude.some((d) => hostMatches(host, d))) return false;
  return list.include.length === 0 || list.include.some((d) => hostMatches(host, d));
}

/** `host` is `domain` or below it; `name.*` stands for `name` under any public suffix. */
function hostMatches(host: string, domain: string): boolean {
  if (domain.endsWith('.*')) {
    const suffix = getPublicSuffix(host);
    if (!suffix) return false;
    return hostMatches(host, `${domain.slice(0, -2)}.${suffix}`);
  }
  return host === domain || host.endsWith(`.${domain}`);
}

/** Tokens of a URL as the token index sees them. */
function urlTokens(url: string): Set<string> {
  return new Set(url.toLowerCase().match(/[a-z0-9%]+/g) ?? []);
}

/**
 * The longest literal token of a pattern that every matching URL contains as a whole token: a run
 * of letters, digits and `%` with a delimiter (not `*`) or an anchor on both sides.
 */
function patternToken(
  pattern: string,
  anchoredStart: boolean,
  anchoredEnd: boolean,
): string | undefined {
  let best: string | undefined;
  for (const match of pattern.toLowerCase().matchAll(/[a-z0-9%]+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = start === 0 ? (anchoredStart ? '|' : '*') : pattern[start - 1];
    const after = end === pattern.length ? (anchoredEnd ? '|' : '*') : pattern[end];
    if (before === '*' || after === '*') continue;
    if (!best || match[0].length > best.length) best = match[0];
  }
  return best;
}

function domainList(value: string): DomainList | undefined {
  const entries = value.split('|').map((d) => d.trim().toLowerCase());
  // Regular-expression domain entries are not modelled.
  if (entries.some((d) => d === '' || d.includes('/'))) return undefined;
  return {
    include: entries.filter((d) => !d.startsWith('~')),
    exclude: entries.filter((d) => d.startsWith('~')).map((d) => d.slice(1)),
  };
}

/** Splits `pattern$options`. A `$` starts the options only when an option name follows it. */
function splitOptions(text: string): { pattern: string; options: string[] } {
  const dollar = text.lastIndexOf('$');
  if (dollar === -1) return { pattern: text, options: [] };
  const options = text.slice(dollar + 1).split(',');
  const first = (options[0] ?? '').split('=')[0] ?? '';
  if (!/^~?[a-z0-9_-]*$/i.test(first)) return { pattern: text, options: [] };
  return { pattern: text.slice(0, dollar), options };
}

export function parseLine(line: string): ParseResult {
  if (line === '' || line.startsWith('!') || line.startsWith('[')) return { kind: 'none' };
  // Cosmetic and scriptlet rules.
  if (/#[@?$%]?#|#\+js\(|\$\$|#@?\$\?#/.test(line)) return { kind: 'none' };
  let text = line;
  const exception = text.startsWith('@@');
  if (exception) text = text.slice(2);
  const { pattern: rawPattern, options } = splitOptions(text);

  const rule: Omit<Rule, 'regex' | 'key'> = {
    text: line,
    exception,
    important: false,
    badfilter: false,
  };
  const types = new Set<string>();
  const excludedTypes = new Set<string>();
  let matchCase = false;
  let allTypes = false;
  const kept: string[] = [];
  for (const option of options) {
    const raw = option.trim();
    const [nameRaw = '', ...rest] = raw.split('=');
    const name = nameRaw.toLowerCase();
    const value = rest.join('=');
    const negated = name.startsWith('~');
    const bare = negated ? name.slice(1) : name;
    if (name !== 'badfilter') kept.push(raw.toLowerCase());
    if (NEUTRAL.has(name)) continue;
    const type = TYPES[bare];
    if (type) {
      (negated ? excludedTypes : types).add(type);
      continue;
    }
    switch (name) {
      case 'all':
        allTypes = true;
        break;
      case 'third-party':
      case '3p':
      case '~first-party':
      case '~1p':
        rule.party = 'third';
        break;
      case '~third-party':
      case '~3p':
      case 'first-party':
      case '1p':
        rule.party = 'first';
        break;
      case 'strict1p':
        rule.party = 'strict-first';
        break;
      case 'strict3p':
        rule.party = 'strict-third';
        break;
      case 'domain':
      case 'from': {
        const list = domainList(value);
        if (!list) return { kind: 'ignored', reason: `unsupported ${name}= value` };
        rule.domains = list;
        break;
      }
      case 'to': {
        const list = domainList(value);
        if (!list) return { kind: 'ignored', reason: 'unsupported to= value' };
        rule.to = list;
        break;
      }
      case 'denyallow': {
        const list = domainList(value);
        if (!list || list.exclude.length > 0) {
          return { kind: 'ignored', reason: 'unsupported denyallow= value' };
        }
        rule.denyallow = list.include;
        break;
      }
      case 'method': {
        const list = domainList(value);
        // Scripts and frames are fetched with GET.
        if (!list || !inMethodList('get', list)) {
          return { kind: 'ignored', reason: 'applies to other request methods' };
        }
        break;
      }
      case 'match-case':
        matchCase = true;
        break;
      case 'important':
        rule.important = true;
        break;
      case 'badfilter':
        rule.badfilter = true;
        break;
      default:
        // An exception with a redirect option only cancels the redirect, not blocking.
        if (BLOCKING_REDIRECTS.has(name) && !exception) break;
        return { kind: 'ignored', reason: `option ${name}` };
    }
  }
  if (allTypes) {
    // `all` adds every type, including documents and popups.
    for (const type of new Set(Object.values(TYPES))) types.add(type);
  }
  if (types.size > 0) rule.types = types;
  if (excludedTypes.size > 0) rule.excludedTypes = excludedTypes;

  let pattern = rawPattern;
  if (pattern === '*') pattern = '';
  if (pattern === '' && !rule.domains && !rule.to) {
    // A rule matching every URL without a page or request domain is not something lists use.
    return { kind: 'ignored', reason: 'matches every URL' };
  }

  const flags = matchCase ? '' : 'i';
  let regex: RegExp;
  const key = `${exception ? '@@' : ''}${rawPattern}$${kept.sort().join(',')}`;
  if (pattern.length > 1 && pattern.startsWith('/') && pattern.endsWith('/')) {
    try {
      regex = new RegExp(pattern.slice(1, -1), flags);
    } catch {
      return { kind: 'ignored', reason: 'invalid regular expression' };
    }
    return { kind: 'rule', rule: { ...rule, regex, key } };
  }

  let prefix = '^';
  let anchoredStart = true;
  if (pattern.startsWith('||')) {
    pattern = pattern.slice(2);
    prefix = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#]*\\.)?';
    // Indexed by host only when the host name is complete: `||host^`, `||host/`, `||host:`.
    const host = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?=[\^/:|]|$)/i.exec(pattern)?.[1]?.toLowerCase();
    const next = host ? pattern.charAt(host.length) : '';
    if (host && next !== '') rule.anchorHost = host;
  } else if (pattern.startsWith('|')) {
    pattern = pattern.slice(1);
  } else {
    prefix = '';
    anchoredStart = false;
  }
  let suffix = '';
  let anchoredEnd = false;
  if (pattern.endsWith('|')) {
    pattern = pattern.slice(0, -1);
    suffix = '$';
    anchoredEnd = true;
  }
  const body = [...pattern]
    .map((char) => {
      if (char === '*') return '.*';
      if (char === '^') return '(?:[^a-z0-9_.%-]|$)';
      return char.replace(/[.+?${}()|[\]\\/]/g, '\\$&');
    })
    .join('');
  try {
    regex = new RegExp(`${prefix}${body}${suffix}`, flags);
  } catch {
    return { kind: 'ignored', reason: 'invalid pattern' };
  }
  const result: Rule = { ...rule, regex, key };
  if (!result.anchorHost) {
    const token = patternToken(pattern, anchoredStart, anchoredEnd);
    if (token) result.token = token;
  }
  return { kind: 'rule', rule: result };
}

function inMethodList(method: string, list: DomainList): boolean {
  if (list.exclude.includes(method)) return false;
  return list.include.length === 0 || list.include.includes(method);
}

/** The rule a line holds, if it is a network rule Radar evaluates. */
export function parseRule(line: string): Rule | undefined {
  const parsed = parseLine(line.trim());
  return parsed.kind === 'rule' ? parsed.rule : undefined;
}
