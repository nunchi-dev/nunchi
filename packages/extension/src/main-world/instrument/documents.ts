/**
 * `document.open()`, and a `document.write()` or `document.writeln()` that the parser did not run,
 * reopen the document, which erases every listener on it and its window: the observer's pagehide
 * flush too. A frame that is reopened and then removed or navigated in one task would take what
 * was recorded with it (review finding extension-docs-2). So the flush is armed again after the
 * call, and what is queued goes out before it, within limits: scripts a write adds run within it,
 * and can remove the frame. A write of a script that the parser is running reopens nothing, and
 * pages make many of those. One of a script element added meanwhile does, and looks the same, so
 * both have a limit of their own, and use up nothing of the other calls'. Radar's build sends
 * nothing before them: Radar learns a document's origin from its first batch, which must not go
 * out before Radar listens to the frame's process (review finding radar-r11-1).
 *
 * The document can belong to another same-origin realm than the method: its own observer is reached
 * through the mark on its window (see install.ts).
 */

import { getterOf, hookMethod, observerMark, protoOf, type Win } from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';

export function instrumentDocuments(win: Win, rec: Recorder): void {
  const documentProto = protoOf(win, 'Document');
  const viewOf = getterOf(documentProto, 'defaultView');
  const readyStateOf = getterOf(documentProto, 'readyState');
  const currentScriptOf = getterOf(documentProto, 'currentScript');
  const arm = (document: unknown) => {
    const mark = observerMark(viewOf(document));
    if (mark) P.apply(mark, undefined, []);
    else rec.armPagehide();
  };
  // Each browser defines them on one of the two.
  const owners = [documentProto, protoOf(win, 'HTMLDocument')];
  const methods = ['open', 'write', 'writeln'];
  for (let i = 0; i < owners.length; i++) {
    for (let j = 0; j < methods.length; j++) {
      const method = methods[j] as string;
      hookMethod(owners[i], method, arm, (document) => {
        const parsed =
          method !== 'open' && readyStateOf(document) === 'loading' && !!currentScriptOf(document);
        if (!parsed || !rec.everyScript) rec.beforeOpen(parsed);
      });
    }
  }
}
