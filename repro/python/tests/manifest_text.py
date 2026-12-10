"""Writes repro/fixtures/manifest-text.vectors.json: edits of one sealed manifest that both bundle
verifiers, ``nunchi verify`` (nunchi_repro.bundle) and ``nunchi-replay verify``
(server/internal/replay), must judge alike.

The Merkle root binds the manifest through the canonical JSON of its decoded fields
(docs/specs/evidence-bundle.md), not through its bytes. A reader must therefore refuse text that
does not decode without loss (invalid UTF-8, an unpaired surrogate escape) and anything after the
manifest's JSON value: a decoder that replaced the one or ignored the other would give a different
text the sealed root, and its signature. For the same reason it must refuse an object that names
a member twice and member names in another letter case, which decoders resolve differently, and
a manifest that lists no files, whose root would bind no file.

A re-sealed case recomputes merkleRoot after its edit, so that the edit is the manifest's only
defect. A member that the schema does not list, or one in another letter case, must be refused
even though the root binds it: encoding/json would read a case variant into the listed member.
So must a value of another type, a null, a left-out required member and the other values that
nunchi-replay refuses, while missingBlobs (nunchi-dev/nunchi#46) is read by both.

Run ``uv run python tests/manifest_text.py`` in repro/python to regenerate the file.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from nunchi_repro.bundle import BundleWriter, manifest_root
from nunchi_repro.canonical import canonical_bytes, canonical_json

VECTORS = Path(__file__).resolve().parents[2] / "fixtures" / "manifest-text.vectors.json"

SIGNALS = (
    b'{"ctx":"window","id":"env.navigator","ok":true,"raw":{"platform":"Linux x86_64"},"v":1}\n'
)


SEGMENT_ID = "0192f4a1-0000-7000-8000-000000000001"


def sealed_bundle() -> BundleWriter:
    writer = BundleWriter(
        session_id="lab_0123456789abcdef",
        created_at="2026-12-02T09:15:00.000Z",
        consent_level="T1",
        registry_version="0.2.0",
        sdk={"version": "0.0.0", "buildHash": "dev"},
        server={"version": "test", "buildHash": "test"},
        origin="lab",
        env={"userAgent": "ua \ufffd \U0001f600"},
    )
    writer.add_file(
        "client/signals.jsonl", SIGNALS, media_type="application/x-ndjson", role="client-raw"
    )
    writer.add_collector("env.navigator", 1)
    writer.add_segment(SEGMENT_ID, "full", "2026-12-02T09:15:00.000Z")
    return writer


SEALED = sealed_bundle().manifest()
# The sealed file list, and the same list with an occurrences member on its entry.
FILE_LIST = canonical_json(SEALED["files"])
FILE_LIST_SEEN_TWICE = canonical_json([SEALED["files"][0] | {"occurrences": 2}])
SIGNATURE = '"signature":{"alg":"ed25519","keyId":"0123456789abcdef","value":"AAAA"}'
SEGMENT = canonical_json(SEALED["segments"][0])
ENV = canonical_json(SEALED["env"])


def missing_blobs(**members: object) -> str:
    """A missingBlobs member of one entry, with members replaced or added."""
    entry = {"bytes": 4, "mediaType": "image/png", "reason": "rejected", "sha256": "ab" * 32}
    return '"missingBlobs":[' + canonical_json(entry | members) + "],"


# Each edit applies to the first occurrence of "find" in the sealed manifest: "replace" is text,
# "replaceBytes" hexadecimal bytes. "append" and "prepend" are text. With "omitFiles" only the
# manifest is written. A case with "reseal" is re-sealed: build() gives it the merkleRoot of the
# edited manifest, which replaces the sealed root after the edit.
CASES: list[dict[str, Any]] = [
    {"name": "as sealed"},
    {"name": "U+FFFD written as the escape \\ufffd", "find": "\ufffd", "replace": "\\ufffd"},
    {
        "name": "U+1F600 written as the surrogate pair escape \\ud83d\\ude00",
        "find": "\U0001f600",
        "replace": "\\ud83d\\ude00",
    },
    {"name": "whitespace after the manifest", "append": " \t\r\n"},
    {"name": "U+FFFD as the lone surrogate escape \\ud800", "find": "\ufffd", "replace": "\\ud800"},
    {"name": "U+FFFD as the lone surrogate escape \\udc00", "find": "\ufffd", "replace": "\\udc00"},
    {
        "name": "U+FFFD as the reversed pair \\udc00\\ud800",
        "find": "\ufffd",
        "replace": "\\udc00\\ud800",
    },
    {
        "name": "a lone surrogate escape in a member name",
        "find": '"userAgent"',
        "replace": '"userAgent\\ud800"',
    },
    {
        "name": "U+FFFD as the UTF-8 encoding of the surrogate U+D800",
        "find": "\ufffd",
        "replaceBytes": "eda080",
    },
    {"name": "U+FFFD as the byte FF", "find": "\ufffd", "replaceBytes": "ff"},
    {"name": "a second JSON value after the manifest", "append": '{"origin":"visitor"}'},
    {"name": "a byte order mark before the manifest", "prepend": "\ufeff"},
    # I-JSON forbids repeated member names, and decoders resolve them differently: json.loads keeps
    # the last copy, encoding/json merges the copies into a struct. The root covers the last copy.
    {
        "name": "a repeated files member",
        "find": '{"bundleVersion"',
        "replace": '{"files":' + FILE_LIST_SEEN_TWICE + ',"bundleVersion"',
    },
    {
        "name": "a repeated member in a file entry",
        "find": '"role":"client-raw"',
        "replace": '"role":"client-raw","role":"client-raw"',
    },
    {
        "name": "a repeated member name, once written as an escape",
        "find": '"origin":"lab"',
        "replace": '"origin":"lab","\\u006frigin":"lab"',
    },
    # The signature is outside the metadata leaf, so these edits keep the root. Without a key it is
    # not checked, but its member names are: encoding/json matches them in any letter case.
    {"name": "a signature", "find": '"sessionId"', "replace": SIGNATURE + ',"sessionId"'},
    {
        "name": "a signature with member names in other letter case",
        "find": '"sessionId"',
        "replace": '"signature":{"ALG":"ed25519","KeyId":"0123456789abcdef","VALUE":"AAAA"},'
        '"sessionId"',
    },
    {
        "name": "a repeated signature member",
        "find": '"sessionId"',
        "replace": SIGNATURE + ',"signature":{"alg":"ed25519"},"sessionId"',
    },
    # With no file leaf the stated root, and a signature copied with it, would bind no metadata.
    {
        "name": "an empty file list, and no files on disk",
        "find": '"files":' + FILE_LIST,
        "replace": '"files":[]',
        "omitFiles": True,
    },
    # Re-sealed: the edit is the only defect. Every object of the manifest lists its members.
    {
        "name": "a member value edited, re-sealed",
        "find": '"createdAt":"2026-12-02T09:15:00.000Z"',
        "replace": '"createdAt":"2026-12-02T09:15:01.000Z"',
        "reseal": True,
    },
    {
        "name": "an unknown member in the manifest, re-sealed",
        "find": '"origin":"lab"',
        "replace": '"note":"x","origin":"lab"',
        "reseal": True,
    },
    {
        "name": "a manifest member in other letter case, re-sealed",
        "find": '"origin":"lab"',
        "replace": '"Origin":"visitor","origin":"lab"',
        "reseal": True,
    },
    {
        "name": "an unknown member in a file entry, re-sealed",
        "find": '"role":"client-raw"',
        "replace": '"note":"x","role":"client-raw"',
        "reseal": True,
    },
    {
        "name": "a file entry member in other letter case, re-sealed",
        "find": '"role":"client-raw"',
        "replace": '"Role":"client-raw","role":"client-raw"',
        "reseal": True,
    },
    {
        "name": "an unknown member in a segment, re-sealed",
        "find": '"mode":"full"',
        "replace": '"mode":"full","note":"x"',
        "reseal": True,
    },
    {
        "name": "an unknown member in a collector, re-sealed",
        "find": '"collectors":[{',
        "replace": '"collectors":[{"note":"x",',
        "reseal": True,
    },
    {
        "name": "an unknown member in sdk, re-sealed",
        "find": '"sdk":{',
        "replace": '"sdk":{"note":"x",',
        "reseal": True,
    },
    {
        "name": "an unknown member in server, re-sealed",
        "find": '"server":{',
        "replace": '"server":{"note":"x",',
        "reseal": True,
    },
    # Re-sealed: values that nunchi-replay's contract structs and checks refuse.
    {
        "name": "missingBlobs, re-sealed",
        "find": '"merkleRoot"',
        "replace": missing_blobs() + '"merkleRoot"',
        "reseal": True,
    },
    {
        "name": "a missingBlobs reason outside the contract, re-sealed",
        "find": '"merkleRoot"',
        "replace": missing_blobs(reason="lost") + '"merkleRoot"',
        "reseal": True,
    },
    {
        "name": "a missingBlobs member in other letter case, re-sealed",
        "find": '"merkleRoot"',
        "replace": missing_blobs(Reason="rejected") + '"merkleRoot"',
        "reseal": True,
    },
    {
        "name": "bundleVersion 2, re-sealed",
        "find": '{"bundleVersion":1,',
        "replace": '{"bundleVersion":2,',
        "reseal": True,
    },
    {
        "name": "bundleVersion written as 1.0, re-sealed",
        "find": '{"bundleVersion":1,',
        "replace": '{"bundleVersion":1.0,',
        "reseal": True,
    },
    {
        "name": "an sdk member that is a number, re-sealed",
        "find": '"sdk":{"buildHash":"dev","version":"0.0.0"}',
        "replace": '"sdk":{"buildHash":"dev","version":0}',
        "reseal": True,
    },
    {
        "name": "an algorithms value that is a number, re-sealed",
        "find": '{"bundleVersion":1,',
        "replace": '{"algorithms":{"ja3":1},"bundleVersion":1,',
        "reseal": True,
    },
    {
        "name": "a collector version that is a string, re-sealed",
        "find": '"id":"env.navigator","version":1}',
        "replace": '"id":"env.navigator","version":"1"}',
        "reseal": True,
    },
    {
        "name": "a segment attempt with a fraction, re-sealed",
        "find": '"segments":[{"mode":"full"',
        "replace": '"segments":[{"attempt":1.5,"mode":"full"',
        "reseal": True,
    },
    {
        "name": "a segment planId that is a number, re-sealed",
        "find": '"segments":[{"mode":"full"',
        "replace": '"segments":[{"mode":"full","planId":7',
        "reseal": True,
    },
    {
        "name": "file occurrences that is a string, re-sealed",
        "find": '"role":"client-raw"',
        "replace": '"occurrences":"2","role":"client-raw"',
        "reseal": True,
    },
    {
        "name": "grantedPermissions that is a string, re-sealed",
        "find": '{"bundleVersion":1,',
        "replace": '{"bundleVersion":1,"grantedPermissions":"camera",',
        "reseal": True,
    },
    {
        "name": "origin that is a number, re-sealed",
        "find": '"origin":"lab"',
        "replace": '"origin":1',
        "reseal": True,
    },
    {
        "name": "retainUntil that is a number, re-sealed",
        "find": '"origin":"lab"',
        "replace": '"origin":"lab","retainUntil":0',
        "reseal": True,
    },
    {
        "name": "a file size past 64 bits, re-sealed",
        "find": '"bytes":88,',
        "replace": '"bytes":9223372036854775808,',
        "reseal": True,
    },
    {
        "name": "a member that is null, re-sealed",
        "find": '"origin":"lab"',
        "replace": '"origin":null',
        "reseal": True,
    },
    {
        "name": "a signature that is null",
        "find": '"sessionId"',
        "replace": '"signature":null,"sessionId"',
    },
    {
        "name": "env that is null, re-sealed",
        "find": '"env":' + ENV,
        "replace": '"env":null',
        "reseal": True,
    },
    {
        "name": "a required member left out, re-sealed",
        "find": '"consentLevel":"T1",',
        "replace": "",
        "reseal": True,
    },
    {
        "name": "sdk left out, re-sealed",
        "find": '"sdk":{"buildHash":"dev","version":"0.0.0"},',
        "replace": "",
        "reseal": True,
    },
    {
        "name": "an sdk without buildHash, re-sealed",
        "find": '"sdk":{"buildHash":"dev","version":"0.0.0"}',
        "replace": '"sdk":{"version":"0.0.0"}',
        "reseal": True,
    },
    {
        "name": "a signature without its value",
        "find": '"sessionId"',
        "replace": '"signature":{"alg":"ed25519","keyId":"0123456789abcdef"},"sessionId"',
    },
    {
        "name": "a required file entry member left out, re-sealed",
        "find": '"mediaType":"application/x-ndjson",',
        "replace": "",
        "reseal": True,
    },
    {
        "name": "a segment mode outside the contract, re-sealed",
        "find": '"segments":[{"mode":"full"',
        "replace": '"segments":[{"mode":"partial"',
        "reseal": True,
    },
    {
        "name": "a visitor bundle without retainUntil, re-sealed",
        "find": '"origin":"lab"',
        "replace": '"origin":"visitor"',
        "reseal": True,
    },
    {
        "name": "a payload id in two segments, re-sealed",
        "find": '"segments":[' + SEGMENT + "]",
        "replace": '"segments":[' + SEGMENT + "," + SEGMENT + "]",
        "reseal": True,
    },
]

# Cases that keep the decoded fields, and so the sealed root, without loss, and a value edited
# under a new root.
ACCEPTED = {
    "as sealed",
    "U+FFFD written as the escape \\ufffd",
    "U+1F600 written as the surrogate pair escape \\ud83d\\ude00",
    "whitespace after the manifest",
    "a signature",
    "a member value edited, re-sealed",
    "missingBlobs, re-sealed",
}


def build() -> dict[str, Any]:
    manifest = canonical_bytes(sealed_bundle().manifest()) + b"\n"
    return {
        "description": (
            "Edits of one sealed manifest that nunchi verify (repro/python) and nunchi-replay "
            "verify (server/internal/replay) must judge alike; written by "
            "repro/python/tests/manifest_text.py. Write files and the edited manifest into a "
            "directory; accept says whether it must open and verify. An edit applies to the first "
            "occurrence of find in manifest: replace is text, replaceBytes hexadecimal bytes; "
            "append and prepend are text. With omitFiles, write only the manifest. With "
            "merkleRoot, the case is re-sealed: after the edit, the manifest's merkleRoot value "
            "is replaced with this one."
        ),
        "files": {"client/signals.jsonl": SIGNALS.decode("utf-8")},
        "manifest": manifest.decode("utf-8"),
        "cases": [{**sealed(manifest, case), "accept": case["name"] in ACCEPTED} for case in CASES],
    }


def sealed(manifest: bytes, case: dict[str, Any]) -> dict[str, Any]:
    """The case as written: a re-sealed one carries the merkleRoot of its edited manifest."""
    case = dict(case)
    if case.pop("reseal", False):
        case["merkleRoot"] = manifest_root(json.loads(edited(manifest, case)))
    return case


def edited(manifest: bytes, case: dict[str, Any]) -> bytes:
    """The manifest bytes after the case's edit, and its new root when it is re-sealed."""
    root = json.loads(manifest)["merkleRoot"]
    if "find" in case:
        find = case["find"].encode("utf-8")
        if find not in manifest:
            raise ValueError(f"{case['name']}: {case['find']!r} is not in the manifest")
        if "replaceBytes" in case:
            replacement = bytes.fromhex(case["replaceBytes"])
        else:
            replacement = case["replace"].encode("utf-8")
        manifest = manifest.replace(find, replacement, 1)
    if "merkleRoot" in case:
        stated = f'"merkleRoot":"{root}"'.encode()
        if stated not in manifest:
            raise ValueError(f"{case['name']}: the edit removed the stated root")
        manifest = manifest.replace(stated, f'"merkleRoot":"{case["merkleRoot"]}"'.encode(), 1)
    manifest = case.get("prepend", "").encode("utf-8") + manifest
    return manifest + case.get("append", "").encode("utf-8")


def text() -> str:
    return json.dumps(build(), indent=2) + "\n"


if __name__ == "__main__":
    VECTORS.write_text(text(), encoding="utf-8", newline="\n")
    sys.stdout.write(f"wrote {VECTORS}\n")
