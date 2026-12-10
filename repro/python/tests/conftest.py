from __future__ import annotations

import base64
import hashlib
import json
import signal
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from nunchi_repro.assemble import assemble
from nunchi_repro.bundle import Bundle

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVER = {"version": "test", "buildHash": "test"}
SDK = {"version": "0.0.0", "buildHash": "dev"}
ENV_DIGEST = "6906988284995e81d93522ddd65bbe65bdd5d5fb6adcc2fdfb755466667bf8cf"

# RFC 8032 section 7.1, TEST 1: an Ed25519 key pair, and the keyId of its public key
# (docs/specs/evidence-bundle.md, "Merkle root") as the Go verifier's tests have it.
RFC8032_SEED = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
RFC8032_PUBLIC = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
RFC8032_KEY_ID = "21fe31dfa154a261"
OTHER_SEED = bytes(range(32))


def public_key(seed: bytes) -> bytes:
    return Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()


def signature(root: str, seed: bytes = RFC8032_SEED, **members: Any) -> dict[str, Any]:
    """A manifest signature over the Merkle root by the key of ``seed``, ``members`` replaced.

    The keyId is the spec's rule written out (the first 16 hex characters of the SHA-256 of the
    raw public key), not nunchi_repro.bundle.key_id, which the tests check against it.
    """
    private = Ed25519PrivateKey.from_private_bytes(seed)
    value = base64.b64encode(private.sign(bytes.fromhex(root))).decode("ascii")
    keyid = hashlib.sha256(public_key(seed)).hexdigest()[:16]
    return {"alg": "ed25519", "keyId": keyid, "value": value} | members


def sign_bundle(root: Path, seed: bytes = RFC8032_SEED, **members: Any) -> None:
    """Signs the bundle at ``root`` as the capture server seals one. The signature is not part of
    the metadata leaf, so the files and the Merkle root stay as they are."""
    path = root / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["signature"] = signature(manifest["merkleRoot"], seed, **members)
    path.write_text(json.dumps(manifest), encoding="utf-8")


def navigator_result(ctx: str = "window", **raw: Any) -> dict[str, Any]:
    values = {
        "userAgent": "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/143.0.0.0",
        "platform": "Linux x86_64",
        "languages": ["en-US"],
        "webdriver": True,
    } | raw
    return {
        "id": "env.navigator",
        "v": 1,
        "ctx": ctx,
        "ok": True,
        "err": None,
        "ms": 0.4,
        "raw": values,
        "runs": 1,
    }


def make_payload(
    signals: list[dict[str, Any]],
    *,
    mode: str = "full",
    sid: str = "lab_0123456789abcdef",
    payload_id: str | None = None,
    blobs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "payloadVersion": 1,
        "sid": sid,
        "nonce": "n_0123456789abcdef",
        "payloadId": payload_id or str(uuid.uuid4()),
        "attempt": 1,
        "mode": mode,
        "envDigest": ENV_DIGEST,
        "sdk": SDK,
        "registryVersion": "0.2.0",
        "consentLevel": "T1",
        "startedAt": "2026-12-02T09:15:00.000Z",
        "signals": signals,
    }
    if blobs is not None:
        payload["blobs"] = blobs
    return payload


def inline_blob(data: bytes, media_type: str = "application/octet-stream") -> dict:
    """An inline blob; its ref is its SHA-256 content address (collect-payload spec)."""
    digest = hashlib.sha256(data).hexdigest()
    return {
        "ref": digest,
        "mediaType": media_type,
        "sha256": digest,
        "bytes": len(data),
        "encoding": "base64",
        "data": base64.b64encode(data).decode("ascii"),
    }


@pytest.fixture
def write_bundle(tmp_path: Path) -> Callable[..., Bundle]:
    counter = 0

    def write(payloads: list[dict[str, Any]], *, extra: dict[str, bytes] | None = None) -> Bundle:
        nonlocal counter
        counter += 1
        received = [f"2026-12-02T09:15:0{i}.000Z" for i in range(len(payloads))]
        writer = assemble(payloads, received_at=received, origin="lab", server=SERVER)
        for path, data in (extra or {}).items():
            role = "derived-cache" if path.startswith("derived/") else "network-raw"
            writer.add_file(path, data, media_type="application/json", role=role)
        return writer.write(tmp_path / f"bundle-{counter}")

    return write


@contextmanager
def deadline(seconds: int) -> Iterator[None]:
    """Fails instead of hanging: opening a FIFO for reading waits for a writer. Without SIGALRM
    (Windows, which has no FIFOs in a bundle directory) it only runs the block."""
    if not hasattr(signal, "SIGALRM"):
        yield
        return

    def expire(signum: int, frame: object) -> None:
        raise TimeoutError(f"still blocked after {seconds} s")

    previous = signal.signal(signal.SIGALRM, expire)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
