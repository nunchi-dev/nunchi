/** URL helpers that do not need the Public Suffix List (kept apart so bundles can omit it). */

/** Lower-case host name of a URL without IPv6 brackets, or undefined when it does not parse. */
export function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return host === '' ? undefined : host.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return undefined;
  }
}
