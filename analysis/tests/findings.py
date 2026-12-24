"""The findings a rule catalog can report as hits, read from its source."""

from __future__ import annotations

import ast
from pathlib import Path

from nunchi_analysis.rules import catalog_v2

RULES_DIR = Path(catalog_v2.__file__).parent


def hit_findings(module: str) -> list[str]:
    """Every finding of ``hit(...)`` in ``rules/<module>``, in source order without repeats. A
    finding that is not a string literal comes from a module-level tuple: ``_<NAME>_FINDINGS``
    holds findings (``vm-rdp-emulator``'s kinds), ``_<NAME>_LISTS`` pairs whose second item is
    one (``anonymizer-ip``)."""
    tree = ast.parse((RULES_DIR / module).read_text(encoding="utf-8"))
    tables: dict[str, list[str]] = {}
    for node in tree.body:
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Tuple):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if not isinstance(target, ast.Name):
                    continue
                items = node.value.elts
                if target.id.endswith("_LISTS"):
                    items = [
                        i.elts[1] for i in items if isinstance(i, ast.Tuple) and len(i.elts) == 2
                    ]
                elif not target.id.endswith("_FINDINGS"):
                    continue
                tables[target.id] = [
                    item.value
                    for item in items
                    if isinstance(item, ast.Constant) and isinstance(item.value, str)
                ]
    found: list[str] = []
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and getattr(node.func, "id", None) == "hit"):
            continue
        first = node.args[0]
        if isinstance(first, ast.Constant) and isinstance(first.value, str):
            names = [first.value]
        else:
            names = [name for table in tables.values() for name in table]
            assert names, f"{module}: hit() with a computed finding and no _FINDINGS table"
        found.extend(name for name in names if name not in found)
    return found
