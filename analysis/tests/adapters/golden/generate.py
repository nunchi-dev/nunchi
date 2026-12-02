"""Generate golden vectors for the fidelity-A adapters (FingerprintJS, ThumbmarkJS, ClientJS).

For each browser engine this script opens one page that loads the pinned target libraries and the
reference raw collector (``collect.js``), then records

- ``payload.json``: the raw signals in collect-payload form (blob data moved to ``blobs/``);
- ``blobs/<sha256>.<ext>``: canvas PNGs, RGBA readbacks and audio PCM;
- ``expected.json``: what each library itself returned in the same page;
- ``meta.json``: library versions and integrity, browser versions, image and context options.

It runs inside the pinned Playwright image so that no developer machine leaks into the fixtures
(fonts, GPU, screen) and anyone can regenerate them. From the repository root, as one command::

    docker run --rm --ipc=host --cpuset-cpus=0-3 -v "$PWD:/work" -w /work
      mcr.microsoft.com/playwright/python:v1.65.3-noble
      bash -c "pip install -q --break-system-packages playwright==1.65.3
               && python analysis/tests/adapters/golden/generate.py"

The image ships the browsers but not the Python package, hence the pinned ``pip install``;
``--cpuset-cpus`` keeps Chromium's ``navigator.hardwareConcurrency`` independent of the host.

The page is served from memory under https://lab.nunchi.test/ and every other request is
aborted, so the libraries' telemetry (FingerprintJS monitoring, ThumbmarkJS logging) never runs.
Only the npm registry is contacted, to download the pinned tarballs, whose SRI integrity hashes
are checked before use.
"""

from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import io
import json
import platform
import tarfile
import urllib.request
from pathlib import Path
from typing import Any

from playwright.sync_api import Route, sync_playwright

HERE = Path(__file__).resolve().parent
FIXTURES = HERE.parent / "fixtures" / "golden"
FILTERS = (
    HERE.parents[2]
    / "src"
    / "nunchi_analysis"
    / "adapters"
    / "data"
    / "fingerprintjs_5_3_0_filters.json"
)
ORIGIN = "https://lab.nunchi.test"
IMAGE = "mcr.microsoft.com/playwright/python:v1.65.3-noble"
# docker image inspect --format "{{index .RepoDigests 0}}" on the machine that produced the fixtures
IMAGE_DIGEST = "sha256:480ed4660a817474a498c4d4f8cd58871a6d4354e57aa048d8ed53c3f2cc17f6"

LIBRARIES: dict[str, dict[str, str]] = {
    "fingerprintjs": {
        "package": "@fingerprintjs/fingerprintjs",
        "version": "5.3.0",
        "license": "MIT",
        "tarball": "https://registry.npmjs.org/@fingerprintjs/fingerprintjs/-/fingerprintjs-5.3.0.tgz",
        "integrity": (
            "sha512-goxeuSCF/LR8E/lcsCh/YTjhlFW7AOhj4A9RQ5GHpBOKwkX/OG3z8"
            "mY5ADR1xGVRB5bSEJB66WNh5eBwehx2nQ=="
        ),
        "file": "package/dist/fp.umd.min.js",
    },
    "thumbmarkjs": {
        "package": "@thumbmarkjs/thumbmarkjs",
        "version": "1.13.0",
        "license": "MIT",
        "tarball": "https://registry.npmjs.org/@thumbmarkjs/thumbmarkjs/-/thumbmarkjs-1.13.0.tgz",
        "integrity": (
            "sha512-gToD1GTg/dIvWN+It9HUBfZF70Wm43r3Uyt0kjcK80NZ4CpgR7d5I"
            "ge/SPnhNlIIMJVaE0tXNv4atpdvm5KYmg=="
        ),
        "file": "package/dist/thumbmark.umd.js",
    },
    "clientjs": {
        "package": "clientjs",
        "version": "0.2.1",
        "license": "Apache-2.0",
        "tarball": "https://registry.npmjs.org/clientjs/-/clientjs-0.2.1.tgz",
        "integrity": (
            "sha512-HN7yzgq8xMDjkNpSnpH3foMxaX5q9CUMcLAIsNwNnbJnuEhR8CDRx"
            "m22mEo+uQdiOUkCl5ZjdoN9lGBbL4jutQ=="
        ),
        "file": "package/dist/client.base.min.js",
    },
}

# Fixed lab environment: the same for every engine as far as the engine honours it.
CONTEXT_OPTIONS: dict[str, Any] = {
    "locale": "en-US",
    "timezone_id": "UTC",
    "viewport": {"width": 1280, "height": 720},
    "screen": {"width": 1920, "height": 1080},
    "device_scale_factor": 1,
    "color_scheme": "light",
    "reduced_motion": "no-preference",
}
LAUNCH_ARGS = {
    "chromium": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    "firefox": [],
    "webkit": [],
}
EXTENSIONS = {
    "image/png": ".png",
    "application/vnd.nunchi.rgba8": ".bin",
    "application/vnd.nunchi.pcm-f32le": ".f32",
}

RUN_LIBRARIES = """
async () => {
  const sha256 = async (text) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  };
  const out = {};

  const agent = await FingerprintJS.load({ monitoring: false });
  const fp = await agent.get();
  const components = {};
  for (const key of Object.keys(fp.components)) {
    const component = fp.components[key];
    if ('error' in component) {
      const e = component.error;
      components[key] = { error: { name: String(e && e.name), message: String(e && e.message) } };
      continue;
    }
    const json = JSON.stringify(component.value);
    if (json === undefined) components[key] = { undefined: true };
    else if (json.length <= 4096) components[key] = { json };
    else components[key] = { jsonSha256: await sha256(json), jsonLength: json.length };
  }
  out.fingerprintjs = { version: fp.version, visitorId: fp.visitorId, components };

  const tm = await new ThumbmarkJS.Thumbmark({ logging: false }).get();
  out.thumbmarkjs = {
    version: tm.version,
    thumbmark: tm.thumbmark,
    components: tm.components,
    stringified: ThumbmarkJS.stableStringify(tm.components),
    error: tm.error || null,
  };

  const client = new ClientJS();
  out.clientjs = {
    fingerprint: client.getFingerprint(),
    parts: {
      userAgent: client.getUserAgent(),
      screenPrint: client.getScreenPrint(),
      plugins: client.getPlugins(),
      fonts: client.getFonts(),
      localStorage: client.isLocalStorage(),
      sessionStorage: client.isSessionStorage(),
      timeZone: client.getTimeZone(),
      language: client.getLanguage(),
      systemLanguage: client.getSystemLanguage(),
      cookies: client.isCookie(),
      canvasPrintSha256: await sha256(client.getCanvasPrint()),
    },
  };
  return out;
}
"""


def fetch_library(spec: dict[str, str]) -> bytes:
    with urllib.request.urlopen(spec["tarball"], timeout=60) as response:
        tarball = response.read()
    algorithm, _, expected = spec["integrity"].partition("-")
    actual = base64.b64encode(hashlib.new(algorithm, tarball).digest()).decode()
    if actual != expected:
        raise SystemExit(f"{spec['package']}: integrity mismatch")
    with tarfile.open(fileobj=io.BytesIO(tarball), mode="r:gz") as archive:
        member = archive.extractfile(spec["file"])
        if member is None:
            raise SystemExit(f"{spec['package']}: {spec['file']} missing")
        return member.read()


def serve(files: dict[str, tuple[bytes, str]]):
    def handler(route: Route) -> None:
        url = route.request.url
        if not url.startswith(ORIGIN + "/"):
            route.abort()
            return
        path = url[len(ORIGIN) :].split("?")[0]
        if path not in files:
            route.fulfill(status=404, body="not found")
            return
        body, content_type = files[path]
        route.fulfill(status=200, body=body, content_type=content_type)

    return handler


def write_fixture(
    target: Path, collected: dict[str, Any], expected: dict[str, Any], meta: dict
) -> None:
    blob_dir = target / "blobs"
    blob_dir.mkdir(parents=True, exist_ok=True)
    for old in blob_dir.iterdir():
        old.unlink()
    for blob in collected["blobs"]:
        data = base64.b64decode(blob.pop("data"))
        if hashlib.sha256(data).hexdigest() != blob["sha256"]:
            raise SystemExit(f"blob {blob['ref']} hash mismatch")
        blob["encoding"] = "upload"
        (blob_dir / (blob["sha256"] + EXTENSIONS[blob["mediaType"]])).write_bytes(data)
    payload = {
        "payloadVersion": 1,
        "signals": collected["signals"],
        "skipped": collected["skipped"],
        "blobs": collected["blobs"],
        "page": collected["page"],
    }
    (target / "payload.json").write_text(one_item_per_line(payload), encoding="utf-8", newline="\n")
    for name, document in (("expected.json", expected), ("meta.json", meta)):
        text = json.dumps(document, indent=1, ensure_ascii=False, sort_keys=name == "meta.json")
        (target / name).write_text(text + "\n", encoding="utf-8", newline="\n")


def one_item_per_line(document: dict[str, Any]) -> str:
    """JSON with each element of a top-level array on its own line (one signal per line)."""

    def compact(value: Any) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    members = []
    for key, value in document.items():
        if isinstance(value, list) and value:
            items = ",\n".join(f"  {compact(item)}" for item in value)
            members.append(f" {json.dumps(key)}: [\n{items}\n ]")
        else:
            members.append(f" {json.dumps(key)}: {compact(value)}")
    return "{\n" + ",\n".join(members) + "\n}\n"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--engines", nargs="+", default=["chromium", "firefox", "webkit"])
    parser.add_argument("--out", type=Path, default=FIXTURES)
    args = parser.parse_args()

    libraries = {name: fetch_library(spec) for name, spec in LIBRARIES.items()}
    filters = json.loads(FILTERS.read_text(encoding="utf-8"))["filters"]
    files = {
        "/": ((HERE / "harness.html").read_bytes(), "text/html; charset=utf-8"),
        "/collect.js": ((HERE / "collect.js").read_bytes(), "text/javascript"),
        **{f"/lib/{name}.js": (body, "text/javascript") for name, body in libraries.items()},
    }
    with sync_playwright() as playwright:
        for engine in args.engines:
            browser_type = getattr(playwright, engine)
            browser = browser_type.launch(headless=True, args=LAUNCH_ARGS[engine])
            context = browser.new_context(**CONTEXT_OPTIONS)
            context.route("**/*", serve(files))
            page = context.new_page()
            page.goto(ORIGIN + "/")
            page.wait_for_function("() => !!window.__nunchiCollect")
            collected = page.evaluate(
                "(filters) => window.__nunchiCollect({ fpjsFilters: filters })", filters
            )
            expected = page.evaluate(RUN_LIBRARIES)
            meta = {
                "generator": "analysis/tests/adapters/golden/generate.py",
                "generatedAt": datetime.datetime.now(datetime.UTC)
                .replace(microsecond=0)
                .isoformat(),
                "image": IMAGE,
                "imageDigest": IMAGE_DIGEST,
                "playwright": playwright_version(),
                "engine": engine,
                "browserVersion": browser.version,
                "userAgent": page.evaluate("() => navigator.userAgent"),
                "launchArgs": LAUNCH_ARGS[engine],
                "contextOptions": CONTEXT_OPTIONS,
                "host": {"system": platform.system(), "machine": platform.machine()},
                "libraries": {
                    name: {
                        k: spec[k] for k in ("package", "version", "license", "integrity", "file")
                    }
                    for name, spec in LIBRARIES.items()
                },
                "origin": "lab",
            }
            write_fixture(args.out / engine, collected, expected, meta)
            browser.close()
            values = {name: expected[name] for name in LIBRARIES}
            print(
                f"{engine} {browser.version}: fingerprintjs={values['fingerprintjs']['visitorId']} "
                f"thumbmarkjs={values['thumbmarkjs']['thumbmark']} "
                f"clientjs={values['clientjs']['fingerprint']}"
            )


def playwright_version() -> str:
    from importlib.metadata import version

    return version("playwright")


if __name__ == "__main__":
    main()
