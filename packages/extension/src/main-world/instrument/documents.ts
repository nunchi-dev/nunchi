/**
 * `document.open()`, and `document.write()` or `document.writeln()` on a document that finished
 * parsing, erase every listener on the document and its window: the observer's pagehide flush too.
 * A frame that is reopened and then removed or navigated in one task would take what was recorded
 * with it (review finding extension-docs-2). So the flush is armed again after the call.
 * `document.open()` also sends what is queued before it, within limits; a write never does, since
 * pages call it many times over while they parse.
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
      hookMethod(owners[i], method, arm, method === 'open' ? () => rec.beforeOpen() : undefined);
    }
  }
}
