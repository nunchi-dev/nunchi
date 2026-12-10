"""Command line: ``python -m nunchi_analysis.adapters``.

- ``requires [--write]``: print (or write) the generated ``requires.json``.
- ``compute <dir>``: run every adapter and print the results (without components).
- ``report <dir>``: print the visitor report's ``adapters[]`` section.
- ``derived <dir> --suite NAME [--session-id ID]``: print ``derived/adapters.json`` exactly as it
  is sealed (canonical JSON and one line feed).

``<dir>`` is an evidence-bundle directory (``manifest.json``, or ``client/signals.jsonl`` before
the manifest is written; a bundle sealed before the first payload has only the manifest) or a
golden-vector directory (``payload.json`` and ``blobs/``).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from nunchi_analysis.adapters import RawEvidence, compute_all
from nunchi_analysis.adapters.evidence import is_bundle
from nunchi_analysis.adapters.registry import REQUIRES_PATH, render_requires
from nunchi_analysis.adapters.report import adapters_file, adapters_report


def load(directory: str) -> RawEvidence:
    """A bundle by the rule :meth:`RawEvidence.from_bundle` accepts one, else a golden vector."""
    root = Path(directory)
    if is_bundle(root):
        return RawEvidence.from_bundle(root)
    return RawEvidence.from_directory(root)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m nunchi_analysis.adapters")
    sub = parser.add_subparsers(dest="command", required=True)
    requires = sub.add_parser("requires", help="print or write requires.json")
    requires.add_argument("--write", action="store_true", help=f"write {REQUIRES_PATH.name}")
    for name, text in (("compute", "run every adapter"), ("report", "print adapters[]")):
        command = sub.add_parser(name, help=f"{text} on an evidence directory")
        command.add_argument("directory")
    derived = sub.add_parser("derived", help="print derived/adapters.json for a directory")
    derived.add_argument("directory")
    derived.add_argument("--suite", required=True, help="analysis suite, e.g. derive-v1")
    derived.add_argument("--session-id", help="sessionId when the directory has no manifest")
    args = parser.parse_args(argv)

    if args.command == "requires":
        text = render_requires()
        if args.write:
            REQUIRES_PATH.write_text(text, encoding="utf-8", newline="\n")
        else:
            sys.stdout.write(text)
        return 0
    evidence = load(args.directory)
    if args.command == "derived":
        data = adapters_file(evidence, suite=args.suite, session_id=args.session_id)
        sys.stdout.buffer.write(data)
        return 0
    if args.command == "report":
        document: object = adapters_report(evidence)
    else:
        document = [result.to_dict() for result in compute_all(evidence)]
        for result in document:
            result.pop("components")
    sys.stdout.write(json.dumps(document, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
