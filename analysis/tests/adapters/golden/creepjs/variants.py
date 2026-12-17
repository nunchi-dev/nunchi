"""Record what the pinned CreepJS source makes of variants of the reference runs' ``fp``.

The reference runs (``generate.py``) cover the paths one ordinary browser takes through CreepJS's
``creep`` literal. This script covers the others: it lifts that literal and the helpers it calls
out of the pinned ``docs/creep.js``, runs them in Node with each variant (a change to one
engine's ``fp`` and to the verdicts CreepJS keeps in module variables), and writes what they
give to ``fixtures/golden-creepjs/variants.json``: the members ``creep`` keeps and its FP ID.
``test_creepjs_assemble.py`` checks the Python port against it.

Usage::

    python analysis/tests/adapters/golden/creepjs/variants.py --source path/to/creepjs/docs

Node 18 or later must be on ``PATH``. ``--source`` is optional, as for ``generate.py``.
"""

from __future__ import annotations

import argparse
import copy
import json
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from pin import COMMIT, FILES, load

HERE = Path(__file__).resolve().parent
FIXTURES = HERE.parents[1] / "fixtures" / "golden-creepjs"


# (start anchor, end anchor): each piece runs from its start up to and including its end
PIECES = (
    ("const caniuse = (fn", "\n    };\n"),
    ("const hashify = (x", "\n    };\n"),
    ("const getBraveUnprotectedParameters = (parameters)", "\n    };\n"),
    ("const hardenEntropy = (workerScope, prop)", "forceRenew: 1737085481442,\n        };\n"),
)

ALL_FLAGS = {
    "AUDIO": False,
    "CANVAS": False,
    "FONTS": False,
    "SCREEN": False,
    "TIME_ZONE": False,
    "WEBGL": False,
    "IFRAME_SCREEN": False,
}

# Each variant: a name, the engine whose fp it starts from, changes to fp, and the verdicts.
# A change is ["set", path, value] or ["delete", path]; a path is a list of member names.
VARIANTS: list[dict[str, Any]] = [
    {"name": "plain", "changes": []},
    {"name": "navigator lied", "changes": [["set", ["navigator", "lied"], True]]},
    {"name": "no userAgentData", "changes": [["delete", ["navigator", "userAgentData"]]]},
    {"name": "no navigator", "changes": [["delete", ["navigator"]]]},
    {"name": "screen lied", "changes": [["set", ["screen", "lied"], True]]},
    {"name": "resistance firefox", "changes": [["set", ["resistance", "privacy"], "Firefox"]]},
    {
        "name": "resistance tor browser",
        "changes": [["set", ["resistance", "privacy"], "Tor Browser"]],
    },
    {"name": "resistance brave", "changes": [["set", ["resistance", "privacy"], "Brave"]]},
    {
        "name": "locale distrusted",
        "changes": [["set", ["workerScope", "localeEntropyIsTrusty"], False]],
    },
    {
        "name": "intl locale distrusted",
        "changes": [["set", ["workerScope", "localeIntlEntropyIsTrusty"], False]],
    },
    {"name": "no worker scope", "changes": [["delete", ["workerScope"]]]},
    {"name": "worker scope lied", "changes": [["set", ["workerScope", "lied"], True]]},
    {
        "name": "worker gpu low",
        "changes": [["set", ["workerScope", "gpu", "confidence"], "low"]],
    },
    {"name": "webgl gpu low", "changes": [["set", ["canvasWebgl", "gpu", "confidence"], "low"]]},
    {"name": "webgl lied", "changes": [["set", ["canvasWebgl", "lied"], True]]},
    {"name": "canvas lied", "changes": [["set", ["canvas2d", "lied"], True]]},
    {"name": "text metrics lied", "changes": [["set", ["canvas2d", "liedTextMetrics"], True]]},
    {
        "name": "canvas and text metrics lied",
        "changes": [
            ["set", ["canvas2d", "lied"], True],
            ["set", ["canvas2d", "liedTextMetrics"], True],
        ],
    },
    {"name": "no canvas", "changes": [["delete", ["canvas2d"]]]},
    {"name": "no media queries", "changes": [["delete", ["cssMedia", "mediaCSS"]]]},
    {"name": "no css media", "changes": [["delete", ["cssMedia"]]]},
    {"name": "no css", "changes": [["delete", ["css"]]]},
    {"name": "timezone lied", "changes": [["set", ["timezone", "lied"], True]]},
    {"name": "audio lied", "changes": [["set", ["offlineAudioContext", "lied"], True]]},
    {"name": "fonts lied", "changes": [["set", ["fonts", "lied"], True]]},
    {"name": "no fonts", "changes": [["delete", ["fonts"]]]},
    {"name": "no resistance", "changes": [["delete", ["resistance"]]]},
    {"name": "brave", "changes": [], "brave": True},
    {
        "name": "brave webgl gpu low",
        "brave": True,
        "changes": [["set", ["canvasWebgl", "gpu", "confidence"], "low"]],
    },
]
for _flag in ALL_FLAGS:
    VARIANTS.append({"name": f"lowered {_flag}", "changes": [], "lower": [_flag]})
VARIANTS.append({"name": "nothing lowered", "changes": [], "lower": [], "exact": True})
VARIANTS.append({"name": "all lowered", "changes": [], "lower": list(ALL_FLAGS), "exact": True})


def applies(fp: Any, changes: list[list[Any]]) -> bool:
    """Whether every change reaches into members ``fp`` has (an engine may lack a section)."""
    for change in changes:
        parent = fp
        for key in change[1][:-1]:
            if not isinstance(parent, dict) or key not in parent:
                return False
            parent = parent[key]
        if not isinstance(parent, dict):
            return False
    return True


def apply(fp: Any, changes: list[list[Any]]) -> Any:
    """``fp`` with ``changes`` made, as a new value."""
    fp = copy.deepcopy(fp)
    for change in changes:
        op, path = change[0], change[1]
        parent = fp
        for key in path[:-1]:
            parent = parent[key]
        if op == "set":
            parent[path[-1]] = change[2]
        elif op == "delete":
            parent.pop(path[-1], None)
        else:
            raise ValueError(op)
    return fp


def verdicts(variant: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
    """The verdicts a variant runs with: the engine's own unless the variant says otherwise."""
    lower = dict(state["lowerEntropy"])
    if "lower" in variant:
        lower = {**ALL_FLAGS} if variant.get("exact") else lower
        for flag in variant["lower"]:
            lower[flag] = True
    return {
        "lowerEntropy": lower,
        "braveFingerprintingBlocking": bool(
            variant.get("brave", state["braveFingerprintingBlocking"])
        ),
    }


HARNESS = """
const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const build = (fp, LowerEntropy, braveFingerprintingBlocking) => {
%s
    return { creep, hashify };
};
(async () => {
    const out = [];
    for (const job of input) {
        const { creep, hashify } = build(job.fp, job.lowerEntropy, job.braveFingerprintingBlocking);
        const members = Object.keys(JSON.parse(JSON.stringify(creep)));
        out.push({ members, fpId: await hashify(creep) });
    }
    process.stdout.write(JSON.stringify(out));
})();
"""


def harness(source: str) -> str:
    pieces = []
    for start, end in PIECES:
        if source.count(start) != 1:
            raise SystemExit(f"anchor not found once: {start!r}")
        begin = source.index(start)
        pieces.append(source[begin : source.index(end, begin) + len(end)])
    return HARNESS % "\n".join(pieces)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", type=Path, help="docs/ of a checkout of the pinned commit")
    parser.add_argument("--out", type=Path, default=FIXTURES / "variants.json")
    args = parser.parse_args()

    source = load(args.source)["creep.js"].decode("utf-8")
    code = harness(source)
    jobs, records = [], []
    for engine in ("chromium", "firefox", "webkit"):
        fp = json.loads((FIXTURES / engine / "fingerprint.json").read_text("utf-8"))
        state = json.loads((FIXTURES / engine / "state.json").read_text("utf-8"))
        for variant in VARIANTS:
            if not applies(fp, variant["changes"]):
                continue
            given = verdicts(variant, state)
            jobs.append({"fp": apply(fp, variant["changes"]), **given})
            records.append(
                {"engine": engine, "name": variant["name"], "changes": variant["changes"], **given}
            )
    with tempfile.TemporaryDirectory() as scratch:
        script = Path(scratch) / "harness.cjs"
        script.write_text(code, "utf-8")
        run = subprocess.run(
            ["node", str(script)],
            input=json.dumps(jobs),
            capture_output=True,
            text=True,
            check=True,
        )
    results = json.loads(run.stdout)
    document = {
        "creepjs": {"commit": COMMIT, "file": "docs/creep.js", "sha256": FILES["creep.js"][0]},
        "pieces": [start for start, _ in PIECES],
        "node": subprocess.run(
            ["node", "--version"], capture_output=True, text=True, check=True
        ).stdout.strip(),
        "variants": [{**record, **result} for record, result in zip(records, results, strict=True)],
    }
    args.out.write_text(json.dumps(document, indent=1, ensure_ascii=False) + "\n", "utf-8")
    print(f"{len(records)} variants written to {args.out}")


if __name__ == "__main__":
    main()
