"""ADR 0007: the environment emulator stays offline.

Emulator code (the simulator, the linkage scoring, and any profile or sampler module that joins
them) imports no browser runner, replay harness, HTTP or TLS client and no packet encoder, and
starts no process: nothing in it can present an emulated environment to a site, send it anywhere or
turn values into wire bytes. These checks run in the repro CI job.
"""

import ast
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import REPO_ROOT

PACKAGE = REPO_ROOT / "repro" / "python" / "src" / "nunchi_repro"
# Modules that present, transmit or encode: the browser runner and probe fetcher, browser
# automation, network clients and servers, TLS, processes.
FORBIDDEN_MODULES = (
    "nunchi_repro.runner",
    "nunchi_repro.probes",
    "playwright",
    "selenium",
    "http",
    "urllib.request",
    "urllib3",
    "requests",
    "httpx",
    "aiohttp",
    "socket",
    "ssl",
    "asyncio",
    "subprocess",
    "multiprocessing",
    "ctypes",
)
# Process launchers outside those modules.
FORBIDDEN_CALLS = ("os.system", "os.popen", "os.startfile", "os.exec", "os.spawn", "os.posix_spawn")
# The Go test helpers that encode packets: never named, so never run either.
ENCODERS = ("syntest", "tlstest", "h2test")


def emulator_modules() -> dict[str, Path]:
    """Dotted name -> source of every emulator module, present and future."""
    paths = [PACKAGE / "simulate.py", PACKAGE / "linkage.py"]
    for path in sorted(PACKAGE.rglob("*.py")):
        parts = path.relative_to(PACKAGE).with_suffix("").parts
        if "emulator" in parts or "profile" in path.stem or "sampler" in path.stem:
            paths.append(path)
    return {
        "nunchi_repro." + ".".join(path.relative_to(PACKAGE).with_suffix("").parts): path
        for path in paths
    }


def _forbidden(name: str) -> bool:
    return any(name == prefix or name.startswith(prefix + ".") for prefix in FORBIDDEN_MODULES)


def _dotted(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return f"{_dotted(node.value)}.{node.attr}"
    return ""


def violations(source: str, module: str) -> list[str]:
    """Imports, dynamic imports, process launches and encoder names in ``source``."""
    found = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            found += [f"import {alias.name}" for alias in node.names if _forbidden(alias.name)]
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:  # relative to the module's package
                package = module.rsplit(".", node.level)[0]
                base = f"{package}.{base}" if base else package
            names = [base, *(f"{base}.{alias.name}" for alias in node.names)]
            found += [f"from {name}" for name in names if _forbidden(name)][:1]
        elif isinstance(node, ast.Call):
            called = _dotted(node.func)
            if any(called.startswith(launcher) for launcher in FORBIDDEN_CALLS):
                found.append(f"call {called}")
            first = node.args[0] if node.args else None
            target = first.value if isinstance(first, ast.Constant) else None
            dynamic = called in {"__import__", "importlib.import_module", "import_module"}
            if dynamic and isinstance(target, str) and _forbidden(target):
                found.append(f"dynamic import {target}")
    found += [f"names {encoder}" for encoder in ENCODERS if encoder in source]
    return found


@pytest.mark.parametrize("module", sorted(emulator_modules()))
def test_emulator_modules_import_and_run_nothing_that_transmits(module: str) -> None:
    source = emulator_modules()[module].read_text(encoding="utf-8")
    assert violations(source, module) == []


def test_the_check_catches_what_it_should() -> None:
    module = "nunchi_repro.emulator.profiles"
    for source in (
        "import urllib.request",
        "from http import client",
        "from ..runner import host",
        "from nunchi_repro import probes",
        "import os\nos.system('go test ./tlscap')",
        "import importlib\nimportlib.import_module('socket')",
        "def later():\n    import subprocess",
        "ENCODER = 'server/internal/h2cap/h2test'",
    ):
        assert violations(source, module), source
    assert violations("import json\nfrom ..canonical import sha256_hex", module) == []


def test_the_emulator_import_closure_holds_no_transport() -> None:
    # A fresh interpreter's sys.modules after importing every emulator module: indirect imports
    # count too.
    names = sorted(emulator_modules())
    code = f"import sys, {', '.join(names)}; print(*sorted(sys.modules))"
    loaded = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=True
    ).stdout.split()
    assert set(names) <= set(loaded)
    assert [name for name in loaded if _forbidden(name)] == []


def test_new_emulator_modules_are_found(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    package = tmp_path / "nunchi_repro"
    (package / "emulator").mkdir(parents=True)
    for name in ("simulate.py", "linkage.py", "emulator/coherent.py", "profiles.py", "cli.py"):
        (package / name).write_text("")
    monkeypatch.setattr(sys.modules[__name__], "PACKAGE", package)
    assert sorted(emulator_modules()) == [
        "nunchi_repro.emulator.coherent",
        "nunchi_repro.linkage",
        "nunchi_repro.profiles",
        "nunchi_repro.simulate",
    ]
