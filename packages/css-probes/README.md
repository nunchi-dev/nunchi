# @nunchi/css-probes _(placeholder)_

Generator for CSS-only probes (registry: `css.nojs-probes`, catalog C6). Each probe is a condition
(media or container query, `@supports`, `calc()`/trigonometric result range, font fallback size,
`env()` inset, extension-injected selector) whose truth is reported by a conditional resource load
to a session-scoped URL. The server decodes the URLs it receives back into bits.

Uses: clients without JavaScript, mail clients, and cross-checking values reported by the JS SDK.
Reference implementation to study: [Cascading Spy Sheets](https://github.com/cispa/cascading-spy-sheets)
(NDSS 2025).

Owned by track W4 (server probes).
