/**
 * Same-origin child frames. A script can create an `about:blank` iframe and use its pristine APIs
 * before the extension's content script reaches that frame. The observer instruments a child
 * window the first time the page reads `contentWindow` or `contentDocument`.
 */

import { getterOf, hookAccessor, protoOf, type Win } from '../hooks.ts';

export function instrumentFrames(win: Win, onWindow: (child: Win) => void): void {
  const defaultView = getterOf(protoOf(win, 'Document'), 'defaultView');
  for (const name of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
    const proto = protoOf(win, name);
    hookAccessor(proto, 'contentWindow', {
      get: (_self, value) => {
        if (value) onWindow(value as Win);
      },
    });
    hookAccessor(proto, 'contentDocument', {
      get: (_self, value) => {
        const view = value ? defaultView(value) : undefined;
        if (view) onWindow(view as Win);
      },
    });
  }
}
