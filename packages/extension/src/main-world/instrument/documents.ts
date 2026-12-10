/**
 * `document.open()`, and `document.write()` or `document.writeln()` on a document that finished
 * parsing, erase every listener on the document and its window: the observer's pagehide flush too.
 * A frame that is reopened and then removed or navigated in one task would take what was recorded
 * before with it (review finding extension-docs-2, fourth round). So what is queued goes out before
 * the call, and the flush is armed again after it.
 *
 * The document can belong to another same-origin realm than the method: its own observer is asked
 * through the mark on its window (see install.ts).
 */

import { getterOf, hookMethod, observerReport, protoOf, type Win } from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';

export function instrumentDocuments(win: Win, rec: Recorder): void {
  const documentProto = protoOf(win, 'Document');
  const viewOf = getterOf(documentProto, 'defaultView');
  const settle = (document: unknown) => {
    const report = observerReport(viewOf(document));
    if (report) P.apply(report, undefined, [0]);
    else rec.settle();
  };
  // Each browser defines them on one of the two.
  const owners = [documentProto, protoOf(win, 'HTMLDocument')];
  const methods = ['open', 'write', 'writeln'];
  for (let i = 0; i < owners.length; i++) {
    for (let j = 0; j < methods.length; j++) {
      hookMethod(
        owners[i],
        methods[j] as string,
        (self) => settle(self),
        (self) => settle(self),
      );
    }
  }
}
