"""Writes /opt/nunchi/image.json at build time: what the image pins, for run provenance.

The font digest covers every installed font file (path, family, style and content), so a rebuild
that changed the font set is visible in every run's metadata.
"""

import hashlib
import json
import os
import subprocess
import sys


def run(*args: str) -> str:
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout


def font_digest() -> tuple[str, int]:
    lines = sorted(set(run("fc-list", "--format", "%{file}|%{family}|%{style}\n").splitlines()))
    digest = hashlib.sha256()
    for line in lines:
        path = line.split("|", 1)[0]
        with open(path, "rb") as handle:
            content = hashlib.sha256(handle.read()).hexdigest()
        digest.update(f"{line}|{content}\n".encode())
    return digest.hexdigest(), len(lines)


def packages() -> dict[str, str]:
    output = run("dpkg-query", "-W", "-f", "${Package}\t${Version}\n")
    wanted = (
        "fonts-",
        "fontconfig",
        "libfreetype",
        "libharfbuzz",
        "locales",
        "tzdata",
        "libc6",
        "mesa",
        "libgl1",
        "libgles",
        "libegl",
        "libglx",
        "libgstreamer",
        "libwpe",
        "libwoff",
    )
    pinned = {}
    for line in output.splitlines():
        name, version = line.split("\t")
        if name.startswith(wanted):
            pinned[name] = version
    return dict(sorted(pinned.items()))


def main() -> None:
    fonts, count = font_digest()
    root = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "/ms-playwright")
    browsers = sorted(name for name in os.listdir(root) if not name.startswith("."))
    info = {
        "image": "nunchi-repro-webkit",
        "base": "mcr.microsoft.com/playwright/python:v1.65.3-noble",
        "ubuntuSnapshot": sys.argv[1],
        "browsers": browsers,
        "fonts": {"count": count, "sha256": fonts},
        "packages": packages(),
    }
    json.dump(info, sys.stdout, indent=2, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
