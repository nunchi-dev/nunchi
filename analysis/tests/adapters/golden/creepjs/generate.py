"""Record CreepJS's own results in the golden-vector image (stage 2 of docs/adapters/creepjs.md).

For each browser engine this script opens CreepJS's page from the pinned commit and records

- ``fingerprint.json``: ``window.Fingerprint``, the loose fingerprint ``fp`` that ``creep`` is
  built from, as CreepJS exposes it (``JSON.parse(JSON.stringify(fp))``);
- ``creep.json``: ``window.Creep``, the ``creep`` object, exposed the same way;
- ``state.json``: what ``creep`` depends on beyond ``fp`` (the ``LowerEntropy`` flags, Brave
  detection and the privacy-resistance verdict), and the FP ID;
- ``meta.json``: the pinned files and their hashes, browser versions, image and context options.

CreepJS keeps the state of ``state.json`` in module variables it never exposes, so the page runs a
copy of ``docs/creep.js`` with one statement added after ``window.Creep`` is set
(:data:`EXPOSE`), which reads those variables. Each engine is also run once with the bundle as
published, and the two FP IDs must be the same, so the added statement cannot have changed what
CreepJS computed.

Run it in the image of the other golden vectors (``../generate.py``), from the repository root::

    docker run --rm --ipc=host --cpuset-cpus=0-3 -v "$PWD:/work" -w /work
      mcr.microsoft.com/playwright/python:v1.65.3-noble
      bash -c "pip install -q --break-system-packages playwright==1.65.3
               && python analysis/tests/adapters/golden/creepjs/generate.py"

The page is served from memory under https://lab.nunchi.test/ and every other request is
aborted. The three files come from GitHub at the pinned commit, or from a local checkout of that
commit with ``--source``; either way their SHA-256 must match :data:`FILES`.
"""

from __future__ import annotations

import argparse
import datetime
import importlib.util
import json
import platform
import re
from pathlib import Path
from types import ModuleType
from typing import Any

from pin import COMMIT, FILES, load
from playwright.sync_api import Route, sync_playwright

HERE = Path(__file__).resolve().parent


def _shared() -> ModuleType:
    """The lab environment of the other golden vectors (``../generate.py``)."""
    spec = importlib.util.spec_from_file_location("golden_generate", HERE.parent / "generate.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_lab = _shared()
CONTEXT_OPTIONS: dict[str, Any] = _lab.CONTEXT_OPTIONS
IMAGE: str = _lab.IMAGE
IMAGE_DIGEST: str = _lab.IMAGE_DIGEST
LAUNCH_ARGS: dict[str, list[str]] = _lab.LAUNCH_ARGS
ORIGIN: str = _lab.ORIGIN
playwright_version = _lab.playwright_version

FIXTURES = HERE.parents[1] / "fixtures" / "golden-creepjs"
ANCHOR = "window.Creep = JSON.parse(JSON.stringify(creep));"
EXPOSE = (
    "window.__nunchiCreepState = JSON.parse(JSON.stringify({"
    " lowerEntropy: LowerEntropy, isBrave, braveMode, braveFingerprintingBlocking,"
    " privacyResistFingerprinting, creepHash }));"
)
# Firefox randomizes what a canvas gives back from its baseline fingerprinting protection on, so
# two runs of the same build differ. The lab turns that off, as for any lab setting, so that a run
# repeats; CreepJS's own checks still see a browser that does not randomize.
FIREFOX_PREFS: dict[str, Any] = {
    "privacy.baselineFingerprintingProtection": False,
    "privacy.fingerprintingProtection": False,
    "privacy.fingerprintingProtection.overrides": (
        "-CanvasRandomization,-CanvasImageExtractionPrompt,-CanvasExtractionFromThirdPartiesIsBlocked"
    ),
}
PREFS: dict[str, dict[str, Any]] = {"chromium": {}, "firefox": FIREFOX_PREFS, "webkit": {}}

FP_ID = re.compile(r"FP ID:\s*([0-9a-f]{64})")


def exposing(bundle: bytes) -> bytes:
    text = bundle.decode("utf-8")
    if text.count(ANCHOR) != 1:
        raise SystemExit("creep.js: the statement after which the state is read is not unique")
    return text.replace(ANCHOR, ANCHOR + " " + EXPOSE).encode("utf-8")


def serve(files: dict[str, bytes]):
    def handler(route: Route) -> None:
        url = route.request.url
        if not url.startswith(ORIGIN + "/"):
            route.abort()
            return
        name = url[len(ORIGIN) + 1 :].split("?")[0] or "index.html"
        if name not in files:
            route.fulfill(status=404, body="not found")
            return
        route.fulfill(status=200, body=files[name], content_type=FILES[name][1])

    return handler


def fp_id(page) -> str:
    """The FP ID the page shows. CreepJS replaces ``#creep-fingerprint`` with an element without
    that id when it shows the hash, so this reads the page's whole text."""
    page.wait_for_function(
        "() => /FP ID:\\s*[0-9a-f]{64}/.test(document.body.innerText)", timeout=120_000
    )
    match = FP_ID.search(page.evaluate("() => document.body.innerText"))
    assert match is not None
    return match.group(1)


def run(
    playwright,
    engine: str,
    files: dict[str, bytes],
    expose: bool,
    prefs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    options: dict[str, Any] = {"headless": True, "args": LAUNCH_ARGS[engine]}
    prefs = PREFS[engine] if prefs is None else prefs
    if prefs:
        options["firefox_user_prefs"] = prefs
    browser = getattr(playwright, engine).launch(**options)
    try:
        context = browser.new_context(**CONTEXT_OPTIONS)
        served = dict(files)
        if expose:
            served["creep.js"] = exposing(files["creep.js"])
        context.route("**/*", serve(served))
        page = context.new_page()
        page.goto(ORIGIN + "/")
        result: dict[str, Any] = {"fpId": fp_id(page), "browserVersion": browser.version}
        if expose:
            page.wait_for_function("() => !!window.__nunchiCreepState")
            result.update(
                page.evaluate(
                    "() => ({ fingerprint: window.Fingerprint, creep: window.Creep,"
                    " state: window.__nunchiCreepState, userAgent: navigator.userAgent })"
                )
            )
        return result
    finally:
        browser.close()


def write(target: Path, name: str, document: Any, *, sort_keys: bool = False) -> None:
    text = json.dumps(document, indent=1, ensure_ascii=False, sort_keys=sort_keys)
    (target / name).write_text(text + "\n", encoding="utf-8", newline="\n")


# The sections whose verdicts a browser's own noise could set, and where each keeps them in fp.
NOISE_VERDICTS = {
    "canvas2d": ("lied", "liedTextMetrics"),
    "canvasWebgl": ("lied",),
    "offlineAudioContext": ("lied", "noise"),
    "fonts": ("lied",),
}


def verdicts_under_noise(recorded: dict[str, Any]) -> dict[str, Any]:
    """What CreepJS decided in one run: its ``LowerEntropy`` flags, and the verdicts of the
    sections a browser's noise could reach (a section that failed reads ``null``)."""
    fp = recorded["fingerprint"]
    sections = {}
    for name, keys in NOISE_VERDICTS.items():
        section = fp.get(name)
        sections[name] = (
            {key: section.get(key) for key in keys} if isinstance(section, dict) else None
        )
    return {
        "fpId": recorded["fpId"],
        "lowerEntropy": recorded["state"]["lowerEntropy"],
        "sections": sections,
    }


def firefox_defaults(playwright, files: dict[str, bytes], out: Path) -> None:
    """Run Firefox twice as a visitor has it, its fingerprinting protection on, and record what
    CreepJS decided each time (``firefox-defaults.json``). Firefox seeds its canvas noise per
    session, so the FP IDs of the two runs may differ; that is recorded, not checked."""
    runs = [verdicts_under_noise(run(playwright, "firefox", files, True, {})) for _ in range(2)]
    document = {
        "generator": "analysis/tests/adapters/golden/creepjs/generate.py --firefox-defaults",
        "browserPrefs": {},
        "runs": runs,
        "sameFpId": runs[0]["fpId"] == runs[1]["fpId"],
        "origin": "lab",
    }
    write(out, "firefox-defaults.json", document)
    print(f"firefox defaults: FP IDs {runs[0]['fpId']} / {runs[1]['fpId']}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--engines", nargs="+", default=["chromium", "firefox", "webkit"])
    parser.add_argument("--out", type=Path, default=FIXTURES)
    parser.add_argument("--source", type=Path, help="docs/ of a checkout of the pinned commit")
    parser.add_argument(
        "--firefox-defaults",
        action="store_true",
        help="only record CreepJS's verdicts in Firefox with its fingerprinting protection on",
    )
    args = parser.parse_args()

    files = load(args.source)
    with sync_playwright() as playwright:
        if args.firefox_defaults:
            args.out.mkdir(parents=True, exist_ok=True)
            firefox_defaults(playwright, files, args.out)
            return
        for engine in args.engines:
            published = run(playwright, engine, files, expose=False)
            recorded = run(playwright, engine, files, expose=True)
            state = recorded["state"]
            if not (published["fpId"] == recorded["fpId"] == state["creepHash"]):
                raise SystemExit(
                    f"{engine}: FP IDs differ: published {published['fpId']}, with the state read"
                    f" {recorded['fpId']}, creepHash {state['creepHash']}"
                )
            target = args.out / engine
            target.mkdir(parents=True, exist_ok=True)
            write(target, "fingerprint.json", recorded["fingerprint"])
            write(target, "creep.json", recorded["creep"])
            write(target, "state.json", {**state, "fpId": recorded["fpId"]})
            meta = {
                "generator": "analysis/tests/adapters/golden/creepjs/generate.py",
                "generatedAt": datetime.datetime.now(datetime.UTC)
                .replace(microsecond=0)
                .isoformat(),
                "image": IMAGE,
                "imageDigest": IMAGE_DIGEST,
                "playwright": playwright_version(),
                "engine": engine,
                "browserVersion": recorded["browserVersion"],
                "userAgent": recorded["userAgent"],
                "launchArgs": LAUNCH_ARGS[engine],
                "browserPrefs": PREFS[engine],
                "contextOptions": CONTEXT_OPTIONS,
                "host": {"system": platform.system(), "machine": platform.machine()},
                "creepjs": {
                    "repository": "https://github.com/abrahamjuliot/creepjs",
                    "commit": COMMIT,
                    "license": "MIT",
                    "files": {name: digest for name, (digest, _) in FILES.items()},
                    "exposeStatement": EXPOSE,
                },
                "origin": "lab",
            }
            write(target, "meta.json", meta, sort_keys=True)
            print(f"{engine} {recorded['browserVersion']}: FP ID {recorded['fpId']}")


if __name__ == "__main__":
    main()
