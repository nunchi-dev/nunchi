"""Pinned third-party scripts that the runner executes on its local test page.

Service fingerprint adapters of fidelity class A (plan §5.8) are verified against golden vectors:
the output of the real library, run in a pinned browser image. A probe spec (``repro/probes/``)
pins the npm package version and its registry ``integrity``; the tarball is downloaded once,
verified, and only the named file is served to the page. Probes run on the runner's loopback page
only; nothing here touches third-party sites (ADR 0004).
"""

from __future__ import annotations

import base64
import hashlib
import io
import tarfile
import urllib.request
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

__all__ = ["ProbeError", "ScriptProbe", "verify_integrity"]

REGISTRY_PREFIX = "https://registry.npmjs.org/"
FORMATS = frozenset({"esm", "classic"})


class ProbeError(ValueError):
    """Raised for malformed probe specs or artifacts that fail verification."""


def verify_integrity(data: bytes, integrity: str) -> None:
    """Checks Subresource-Integrity style ``sha512-<base64>`` (or sha384/sha256) metadata."""
    algorithm, sep, expected = integrity.partition("-")
    if not sep or algorithm not in {"sha256", "sha384", "sha512"}:
        raise ProbeError(f"unsupported integrity {integrity!r}")
    actual = base64.b64encode(hashlib.new(algorithm, data).digest()).decode("ascii")
    if actual != expected:
        raise ProbeError(f"integrity mismatch: expected {integrity}, got {algorithm}-{actual}")


@dataclass(frozen=True)
class ScriptProbe:
    name: str
    package: str
    version: str
    license: str
    tarball: str
    integrity: str
    file: str
    format: str
    run: str
    global_name: str | None = None

    @classmethod
    def load(cls, path: str | Path) -> ScriptProbe:
        data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
        return cls.from_dict(data)

    @classmethod
    def from_dict(cls, data: Any) -> ScriptProbe:
        if not isinstance(data, dict):
            raise ProbeError("a probe spec must be a mapping")
        required = (
            "name",
            "package",
            "version",
            "license",
            "tarball",
            "integrity",
            "file",
            "format",
            "run",
        )
        missing = [key for key in required if not data.get(key)]
        if missing:
            raise ProbeError(f"probe spec misses {', '.join(missing)}")
        probe = cls(
            name=str(data["name"]),
            package=str(data["package"]),
            version=str(data["version"]),
            license=str(data["license"]),
            tarball=str(data["tarball"]),
            integrity=str(data["integrity"]),
            file=str(data["file"]),
            format=str(data["format"]),
            run=str(data["run"]),
            global_name=data.get("globalName"),
        )
        if not probe.tarball.startswith(REGISTRY_PREFIX):
            raise ProbeError(f"{probe.name}: tarballs come from the npm registry only")
        if probe.format not in FORMATS:
            raise ProbeError(f"{probe.name}: format must be one of {sorted(FORMATS)}")
        if probe.format == "classic" and not probe.global_name:
            raise ProbeError(f"{probe.name}: classic scripts need globalName")
        relative = PurePosixPath(probe.file)
        if relative.is_absolute() or ".." in relative.parts:
            raise ProbeError(f"{probe.name}: file must be a relative path inside the package")
        return probe

    @property
    def served_path(self) -> str:
        """Path under the runner's ``/vendor/`` root."""
        return f"{self.name}/{self.version}/{PurePosixPath(self.file).name}"

    def fetch(self, cache: Path, opener: Any = urllib.request.urlopen) -> Path:
        """Returns the verified tarball from ``cache``, downloading it on first use."""
        cache.mkdir(parents=True, exist_ok=True)
        target = cache / f"{self.name}-{self.version}.tgz"
        if target.is_file():
            data = target.read_bytes()
        else:
            with opener(self.tarball) as response:
                data = response.read()
        verify_integrity(data, self.integrity)
        if not target.is_file():
            target.write_bytes(data)
        return target

    def extract(self, tarball: Path, vendor_root: Path) -> Path:
        """Writes the probe's file below ``vendor_root`` and returns its path."""
        member_name = f"package/{self.file}"
        with tarfile.open(fileobj=io.BytesIO(tarball.read_bytes()), mode="r:gz") as archive:
            try:
                member = archive.getmember(member_name)
            except KeyError as error:
                raise ProbeError(f"{self.name}: {member_name} not in the package") from error
            if not member.isfile():
                raise ProbeError(f"{self.name}: {member_name} is not a regular file")
            source = archive.extractfile(member)
            if source is None:
                raise ProbeError(f"{self.name}: cannot read {member_name}")
            content = source.read()
        target = vendor_root / self.served_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        return target

    def job(self) -> dict[str, Any]:
        """The probe as the in-container driver receives it."""
        return {
            "kind": "script",
            "name": self.name,
            "url": f"/vendor/{self.served_path}",
            "format": self.format,
            "globalName": self.global_name,
            "body": self.run,
            "package": {
                "name": self.package,
                "version": self.version,
                "license": self.license,
                "integrity": self.integrity,
            },
        }
