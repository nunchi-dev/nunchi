"""Command line: ``python -m nunchi_analysis.adapters``.

- ``requires [--write]``: print (or write) the generated ``requires.json``.
- ``compute <bundle-dir>``: run every adapter on a directory holding ``payload.json`` and
  ``blobs/`` (and optionally ``server.json``) and print the results as JSON.
"""

from __future__ import annotations

import argparse
import json
import sys

from nunchi_analysis.adapters import RawEvidence, compute_all
from nunchi_analysis.adapters.registry import REQUIRES_PATH, render_requires


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m nunchi_analysis.adapters")
    sub = parser.add_subparsers(dest="command", required=True)
    requires = sub.add_parser("requires", help="print or write requires.json")
    requires.add_argument("--write", action="store_true", help=f"write {REQUIRES_PATH.name}")
    compute = sub.add_parser("compute", help="run every adapter on an evidence directory")
    compute.add_argument("directory")
    args = parser.parse_args(argv)

    if args.command == "requires":
        text = render_requires()
        if args.write:
            REQUIRES_PATH.write_text(text, encoding="utf-8", newline="\n")
        else:
            sys.stdout.write(text)
        return 0
    evidence = RawEvidence.from_directory(args.directory)
    results = [result.to_dict() for result in compute_all(evidence)]
    for result in results:
        result.pop("components")
    sys.stdout.write(json.dumps(results, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
