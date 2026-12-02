/**
 * A subset of the Adblock Plus filter syntax used by EasyList, EasyPrivacy and similar lists,
 * enough to decide whether a script request would be blocked:
 *
 * - network rules with `||` domain anchors, `|` start and end anchors, `*` wildcards and the `^`
 *   separator; `@@` exceptions;
 * - the options `script`/`~script`, `third-party`/`3p`, `~third-party`/`1p`/`first-party` and
 *   `domain=`. Rules with any other resource-type option, `$document`, `$csp`, redirect and
 *   regular-expression rules are skipped, as are cosmetic rules.
 *
 * Radar ships no list. Pass the lists you want to compare against with `--blocklist <file>`.
 */

import { sameSite } from '@nunchi/extension/core';

interface Rule {
  text: string;
  exception: boolean;
  regex: RegExp;
  /** Host anchored with `||`, for the index. */
  anchorHost?: string;
  thirdParty?: boolean;
  include?: string[];
  exclude?: string[];
}

export interface BlockDecision {
  blocked: boolean;
  /** The rule that decided, as written in the list. */
  rule?: string;
}

const TYPE_OPTIONS = new Set([
  'image',
  'stylesheet',
  'xmlhttprequest',
  'xhr',
  'subdocument',
  'frame',
  'media',
  'font',
  'object',
  'ping',
  'websocket',
  'webrtc',
  'other',
  'popup',
  'document',
  'doc',
  'elemhide',
  'generichide',
  'genericblock',
  'csp',
  'redirect',
  'redirect-rule',
  'removeparam',
  'rewrite',
  'header',
]);

export class Blocklist {
  readonly name: string;
  readonly ruleCount: number;
  private readonly byHost = new Map<string, Rule[]>();
  private readonly generic: Rule[] = [];

  constructor(name: string, text: string) {
    this.name = name;
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      const rule = parseRule(line.trim());
      if (!rule) continue;
      count += 1;
      if (rule.anchorHost) {
        const bucket = this.byHost.get(rule.anchorHost) ?? [];
        bucket.push(rule);
        this.byHost.set(rule.anchorHost, bucket);
      } else {
        this.generic.push(rule);
      }
    }
    this.ruleCount = count;
  }

  /** Would a script loaded from `url` by `pageUrl` be blocked? */
  matchScript(url: string, pageUrl: string): BlockDecision {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { blocked: false };
    }
    const thirdParty = !sameSite(url, pageUrl);
    const pageHost = new URL(pageUrl).hostname.toLowerCase();
    const candidates = [...this.hostRules(parsed.hostname.toLowerCase()), ...this.generic];
    const applies = (rule: Rule) =>
      (rule.thirdParty === undefined || rule.thirdParty === thirdParty) &&
      domainApplies(rule, pageHost) &&
      rule.regex.test(url);
    const exception = candidates.find((rule) => rule.exception && applies(rule));
    if (exception) return { blocked: false, rule: exception.text };
    const block = candidates.find((rule) => !rule.exception && applies(rule));
    return block ? { blocked: true, rule: block.text } : { blocked: false };
  }

  private hostRules(host: string): Rule[] {
    const rules: Rule[] = [];
    const labels = host.split('.');
    for (let i = 0; i < labels.length; i++) {
      rules.push(...(this.byHost.get(labels.slice(i).join('.')) ?? []));
    }
    return rules;
  }
}

function domainApplies(rule: Rule, pageHost: string): boolean {
  const within = (domains: string[]) =>
    domains.some((d) => pageHost === d || pageHost.endsWith(`.${d}`));
  if (rule.exclude && within(rule.exclude)) return false;
  return rule.include ? within(rule.include) : true;
}

export function parseRule(line: string): Rule | undefined {
  if (line === '' || line.startsWith('!') || line.startsWith('[')) return undefined;
  if (/#[@?$%]?#|#\+js\(/.test(line)) return undefined;
  let text = line;
  const exception = text.startsWith('@@');
  if (exception) text = text.slice(2);
  if (text.startsWith('/') && text.lastIndexOf('/') > 0 && !text.includes('$')) return undefined;

  const rule: Partial<Rule> = { text: line, exception };
  const dollar = text.lastIndexOf('$');
  if (dollar !== -1) {
    for (const option of text.slice(dollar + 1).split(',')) {
      const name = option.trim().toLowerCase();
      if (name === 'script') continue;
      if (name === '~script') return undefined;
      if (name === 'third-party' || name === '3p') rule.thirdParty = true;
      else if (name === '~third-party' || name === '1p' || name === 'first-party') {
        rule.thirdParty = false;
      } else if (name.startsWith('domain=')) {
        const domains = name.slice(7).split('|');
        rule.include = domains.filter((d) => !d.startsWith('~'));
        rule.exclude = domains.filter((d) => d.startsWith('~')).map((d) => d.slice(1));
        if (rule.include.length === 0) delete rule.include;
      } else if (name === 'important' || name === 'match-case' || name === '') {
        // No effect on whether a script matches.
      } else if (TYPE_OPTIONS.has(name.replace(/^~/, '')) || name.includes('=')) {
        // Rules for other resource types (or with modifiers we do not model) never decide here,
        // except negated types, which still include scripts.
        if (!name.startsWith('~')) return undefined;
      } else {
        return undefined;
      }
    }
    text = text.slice(0, dollar);
  }
  if (text === '' || text === '*') return undefined;

  let pattern = text;
  let prefix = '^';
  if (pattern.startsWith('||')) {
    pattern = pattern.slice(2);
    prefix = '^[a-z][a-z0-9+.-]*://(?:[^/?#]*\\.)?';
    const host = /^([a-z0-9.-]+)/i.exec(pattern)?.[1]?.toLowerCase();
    if (host && !pattern.slice(host.length).startsWith('*')) rule.anchorHost = host;
  } else if (pattern.startsWith('|')) {
    pattern = pattern.slice(1);
  } else {
    prefix = '';
  }
  let suffix = '';
  if (pattern.endsWith('|')) {
    pattern = pattern.slice(0, -1);
    suffix = '$';
  }
  const body = pattern
    .split('')
    .map((char) => {
      if (char === '*') return '.*';
      if (char === '^') return '(?:[^a-z0-9_.%-]|$)';
      return char.replace(/[.+?${}()|[\]\\/]/g, '\\$&');
    })
    .join('');
  try {
    rule.regex = new RegExp(`${prefix}${body}${suffix}`, 'i');
  } catch {
    return undefined;
  }
  return rule as Rule;
}
