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
 * - `important` (beats exceptions; `@@...$important` beats it in turn), `badfilter` (cancels the
 *   rule it repeats, in any list), `@@...$document` (no blocking on that page), `@@...$genericblock`
 *   (no generic block rules on that page), the no-op `_`, and `redirect=`/`rewrite=`/`empty`/`mp4`,
 *   which block by answering with a stand-in resource;
 * - the element-hiding options (`generichide`, `elemhide`, `specifichide` and their short forms),
 *   which do not change what is blocked: `@@||site^$genericblock,generichide` is the
 *   `$genericblock` exception, while `@@||site^$elemhide` alone is no network rule;
 * - host names in Unicode, matched in their punycode form as URLs carry them. Party is decided by
 *   the registrable domain with the Public Suffix List's private section (two `cloudfront.net`
 *   hosts are different parties), as content blockers do.
 *
 * Several lists are one engine, the way a content blocker loads them: an exception or `badfilter`
 * of one list applies to the rules of every other.
 *
 * Rules that change a response instead of blocking it (`csp=`, `removeparam=`, `header=`,
 * `redirect-rule=`, ...), rules with only element-hiding options, hosts-file lines
 * (`0.0.0.0 host`) and anything with an option Radar does not model are ignored, and counted so the
 * report can say so. Cosmetic rules (`##`) are not network rules and are not counted.
 *
 * Radar ships no list. Pass the lists you want to compare against with `--blocklist <file>`.
 */

import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { getPublicSuffix, parse } from 'tldts';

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
  /** `@@...$genericblock`: generic block rules do not apply on pages this matches. */
  genericblock?: boolean;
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
  /**
   * The rule in a canonical spelling, without `badfilter`, to find the rules a `badfilter`
   * cancels: the pattern case-folded (unless `match-case`), option synonyms merged, values sorted.
   */
  key: string;
}

export interface BlocklistSource {
  name: string;
  text: string;
}

export interface BlocklistOptions {
  /** `false` checks every rule for every request (for tests of the index). */
  index?: boolean;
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
/** Options without effect on whether a request is blocked (`_`, `__`, ... are uBO's no-op). */
const NEUTRAL = new Set(['', 'collapse', '~collapse', 'reason']);
/**
 * Options that turn element hiding off on the pages a rule matches, by their canonical spelling.
 * Like resource types they say what the rule is for, but they name no request type: next to a type
 * the rule is that network rule, and with no type it blocks or allows no request.
 */
const ELEMENT_HIDING: Record<string, string> = {
  generichide: 'generichide',
  ghide: 'generichide',
  elemhide: 'elemhide',
  ehide: 'elemhide',
  specifichide: 'specifichide',
  shide: 'specifichide',
};
const isNeutral = (name: string) => NEUTRAL.has(name) || /^_+$/.test(name);
/** Party options, by their canonical spelling. */
const PARTY: Record<string, NonNullable<Rule['party']>> = {
  'third-party': 'third',
  '3p': 'third',
  '~first-party': 'third',
  '~1p': 'third',
  '~third-party': 'first',
  '~3p': 'first',
  'first-party': 'first',
  '1p': 'first',
  strict1p: 'strict-first',
  strict3p: 'strict-third',
};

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
  /**
   * Network rules ignored: unsupported options, rules that modify instead of block, and rules a
   * `badfilter` cancels.
   */
  readonly ignoredCount: number;
  /** The same counts for each list. */
  readonly sources: readonly { name: string; rules: number; ignored: number }[];
  private readonly byHost = new Map<string, Rule[]>();
  private readonly byToken = new Map<string, Rule[]>();
  private readonly untokenized: Rule[] = [];
  private readonly pageExceptions: Rule[] = [];
  private readonly genericBlockExceptions: Rule[] = [];

  /** One list. */
  constructor(name: string, text: string, options?: BlocklistOptions);
  /** Several lists as one engine: exceptions and `badfilter` rules apply across them. */
  constructor(sources: readonly BlocklistSource[], options?: BlocklistOptions);
  constructor(
    first: string | readonly BlocklistSource[],
    second?: string | BlocklistOptions,
    third?: BlocklistOptions,
  ) {
    const sources = typeof first === 'string' ? [{ name: first, text: String(second) }] : first;
    const options = (typeof first === 'string' ? third : (second as BlocklistOptions)) ?? {};
    this.name = sources.map((s) => s.name).join(', ');
    const index = options.index !== false;
    const rules: { rule: Rule; source: number }[] = [];
    const cancelled = new Set<string>();
    const counts = sources.map((s) => ({ name: s.name, rules: 0, ignored: 0 }));
    for (const [source, { text }] of sources.entries()) {
      for (const line of text.split(/\r?\n/)) {
        const parsed = parseLine(line.trim());
        if (parsed.kind === 'ignored') (counts[source] as { ignored: number }).ignored += 1;
        if (parsed.kind !== 'rule') continue;
        if (parsed.rule.badfilter) cancelled.add(parsed.rule.key);
        else rules.push({ rule: parsed.rule, source });
      }
    }
    for (const { rule, source } of rules) {
      const count = counts[source] as { rules: number; ignored: number };
      if (cancelled.has(rule.key)) {
        count.ignored += 1;
        continue;
      }
      count.rules += 1;
      if (rule.genericblock) {
        this.genericBlockExceptions.push(rule);
        continue;
      }
      if (rule.exception && appliesToType(rule, 'document')) this.pageExceptions.push(rule);
      if (index && rule.anchorHost) push(this.byHost, rule.anchorHost, rule);
      else if (index && rule.token) push(this.byToken, rule.token, rule);
      else this.untokenized.push(rule);
    }
    this.sources = counts;
    this.ruleCount = counts.reduce((n, c) => n + c.rules, 0);
    this.ignoredCount = counts.reduce((n, c) => n + c.ignored, 0);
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
      thirdParty: partySite(request.hostname) !== partySite(page.hostname),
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
    // `@@...$genericblock` leaves only the block rules made for particular sites on that page.
    const genericOff = this.genericBlockExceptions.find((rule) => applies(rule, pageContext));
    const blocks = (rule: Rule) =>
      !rule.exception && (!genericOff || isSpecific(rule)) && applies(rule, context);

    // Precedence: important exception, important block, exception, block.
    const candidates = this.candidates(context);
    const importantException = candidates.find(
      (r) => r.exception && r.important && applies(r, context),
    );
    if (importantException) return { blocked: false, rule: importantException.text };
    const important = candidates.find((r) => r.important && blocks(r));
    if (important) return { blocked: true, rule: important.text };
    const exception = candidates.find((r) => r.exception && applies(r, context));
    if (exception) return { blocked: false, rule: exception.text };
    const block = candidates.find(blocks);
    if (block) return { blocked: true, rule: block.text };
    // Say so when the genericblock exception is what kept a generic rule from blocking.
    if (genericOff && candidates.some((r) => !r.exception && applies(r, context))) {
      return { blocked: false, rule: genericOff.text };
    }
    return { blocked: false };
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

/**
 * The party a host belongs to: its registrable domain under the Public Suffix List with the private
 * section (blog.github.io and other.github.io are two parties), the host itself when it has none.
 */
function partySite(host: string): string {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '');
  const parsed = parse(name, { allowPrivateDomains: true });
  return parsed.isIp || !parsed.domain ? name : parsed.domain;
}

function push(map: Map<string, Rule[]>, key: string, rule: Rule): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(rule);
  else map.set(key, [rule]);
}

/** A rule made for particular sites: it names at least one page domain to apply on. */
function isSpecific(rule: Rule): boolean {
  return (rule.domains?.include.length ?? 0) > 0;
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
  const entries: string[] = [];
  for (const raw of value.split('|')) {
    const entry = raw.trim().toLowerCase();
    // Regular-expression domain entries are not modelled.
    if (entry === '' || entry.includes('/')) return undefined;
    const negated = entry.startsWith('~');
    const name = negated ? entry.slice(1) : entry;
    // `name.*` is an entity: `name` under any public suffix.
    const entity = name.endsWith('.*');
    const host = asciiHost(entity ? name.slice(0, -2) : name);
    if (!host) return undefined;
    entries.push(`${negated ? '~' : ''}${host}${entity ? '.*' : ''}`);
  }
  return {
    include: entries.filter((d) => !d.startsWith('~')),
    exclude: entries.filter((d) => d.startsWith('~')).map((d) => d.slice(1)),
  };
}

/**
 * A host name as URLs carry it: lower case, internationalised names in punycode
 * (`пример.рф` is `xn--e1afmkfd.xn--p1ai`). Undefined for a name that has no such form.
 */
function asciiHost(host: string): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the ASCII range, not control characters.
  if (/^[\x00-\x7f]*$/.test(host)) return host.toLowerCase();
  const ascii = domainToASCII(host);
  return ascii === '' ? undefined : ascii;
}

/** A hosts-file line (`0.0.0.0 tracker.example`): an address, white space, host names. */
function isHostsEntry(line: string): boolean {
  const [address = '', name] = line.split(/\s+/);
  return name !== undefined && isIP(address.replace(/%.*$/, '')) !== 0;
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
  // Content blockers other than uBlock Origin read no hosts files, and these lists hold none.
  if (isHostsEntry(line)) return { kind: 'ignored', reason: 'hosts-file entry' };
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
  let elementHiding = false;
  /** Options for the key that the rule's fields do not hold, in canonical spelling. */
  const other: string[] = [];
  for (const option of options) {
    const raw = option.trim();
    const [nameRaw = '', ...rest] = raw.split('=');
    const name = nameRaw.toLowerCase();
    const value = rest.join('=');
    const negated = name.startsWith('~');
    const bare = negated ? name.slice(1) : name;
    if (isNeutral(name)) continue;
    const hiding = ELEMENT_HIDING[bare];
    if (hiding) {
      if (!negated) elementHiding = true;
      other.push(`${negated ? '~' : ''}${hiding}`);
      continue;
    }
    const type = TYPES[bare];
    if (type) {
      (negated ? excludedTypes : types).add(type);
      continue;
    }
    const party = PARTY[name];
    if (party) {
      rule.party = party;
      continue;
    }
    switch (name) {
      case 'all':
        allTypes = true;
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
        other.push(`method=${listKey(list)}`);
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
      case 'genericblock':
        if (!exception) return { kind: 'ignored', reason: 'genericblock on a block rule' };
        // Matched against the page, like `$document`.
        rule.genericblock = true;
        types.add('document');
        break;
      default:
        // An exception with a redirect option only cancels the redirect, not blocking.
        if (BLOCKING_REDIRECTS.has(name) && !exception) {
          other.push(raw.toLowerCase());
          break;
        }
        return { kind: 'ignored', reason: `option ${name}` };
    }
  }
  if (allTypes) {
    // `all` adds every type, including documents and popups.
    for (const type of new Set(Object.values(TYPES))) types.add(type);
  }
  if (elementHiding && types.size === 0) {
    // `@@||site^$elemhide`: element hiding only, no request type.
    return { kind: 'ignored', reason: 'element-hiding options only' };
  }
  if (types.size > 0) rule.types = types;
  if (excludedTypes.size > 0) rule.excludedTypes = excludedTypes;

  let pattern = rawPattern;
  if (pattern === '*') pattern = '';
  // A host in Unicode matches URLs in its punycode form.
  const named = pattern.startsWith('||') ? /^[^^/:|*?#]+/.exec(pattern.slice(2))?.[0] : undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the ASCII range, not control characters.
  if (named && !/^[\x00-\x7f]*$/.test(named)) {
    const ascii = asciiHost(named);
    if (!ascii) return { kind: 'ignored', reason: 'invalid host name' };
    pattern = `||${ascii}${pattern.slice(2 + named.length)}`;
  }
  const restricted =
    rule.types !== undefined ||
    rule.excludedTypes !== undefined ||
    rule.party !== undefined ||
    rule.domains !== undefined ||
    rule.to !== undefined ||
    rule.denyallow !== undefined;
  if (pattern === '' && !restricted) {
    // A rule that matches every URL of every type on every page is not something lists use.
    return { kind: 'ignored', reason: 'matches every URL' };
  }

  const flags = matchCase ? '' : 'i';
  let regex: RegExp;
  const key = ruleKey(rule, pattern, matchCase, other);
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
      // Letters of either case are not separators, with or without `match-case`.
      if (char === '^') return '(?:[^a-zA-Z0-9_.%-]|$)';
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

function listKey(list: DomainList): string {
  return [...list.include, ...list.exclude.map((d) => `~${d}`)].sort().join('|');
}

/**
 * The rule in one spelling, so that `badfilter` finds it whatever the case of the pattern (unless
 * `match-case`), the order of the options, their synonyms (`3p`, `xhr`, `from=`) or `*` padding.
 */
function ruleKey(
  rule: Omit<Rule, 'regex' | 'key'>,
  pattern: string,
  matchCase: boolean,
  other: readonly string[],
): string {
  const regex = pattern.length > 1 && pattern.startsWith('/') && pattern.endsWith('/');
  let canonical = regex ? pattern : pattern.replace(/^\*+/, '').replace(/\*+$/, '');
  if (!regex && !matchCase) canonical = canonical.toLowerCase();
  const options = [
    ...[...(rule.types ?? [])].map((t) => `type=${t}`),
    ...[...(rule.excludedTypes ?? [])].map((t) => `type=~${t}`),
    rule.party ? `party=${rule.party}` : '',
    rule.domains ? `domain=${listKey(rule.domains)}` : '',
    rule.to ? `to=${listKey(rule.to)}` : '',
    rule.denyallow ? `denyallow=${[...rule.denyallow].sort().join('|')}` : '',
    matchCase ? 'match-case' : '',
    rule.important ? 'important' : '',
    rule.genericblock ? 'genericblock' : '',
    ...other,
  ].filter((o) => o !== '');
  return `${rule.exception ? '@@' : ''}${canonical}$${options.sort().join(',')}`;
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
