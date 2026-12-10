"""A raw value of an unexpected shape is a gap (``malformed``), never a failed report.

Raw objects come from the client and nothing upstream checks their shape. The cases below are
the ones review round 1 reproduced (adapters-1), plus a value beyond the range of a double and a
broken ``$js`` tag; then the ones of review round 2 (cross-payload-path-4), where the value
passed every check of its component and the hash over the components raised.
"""

from __future__ import annotations

import copy
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from adapter_inputs import complete
from conftest import load_golden

from nunchi_analysis.adapters import matching, vendor_models
from nunchi_analysis.adapters.base import (
    COMBINATION,
    AdapterResult,
    Component,
    ComponentAdapter,
    Fidelity,
    Missing,
    Requirement,
)
from nunchi_analysis.adapters.clientjs import ClientJS
from nunchi_analysis.adapters.evidence import RawEvidence, Reader
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.jsvalue import (
    TYPED_ARRAY_NAMES,
    UNDEFINED,
    JsError,
    TypedArray,
    decode_js,
)
from nunchi_analysis.adapters.registry import ADAPTERS
from nunchi_analysis.adapters.report import adapters_document, adapters_report, report_reason
from nunchi_analysis.adapters.thumbmark import (
    TIMEOUT_INSTANCE,
    ThumbmarkJS,
    stable_stringify,
    thumbmark_hash,
)

Chromium = tuple[RawEvidence, dict[str, Any]]


def _mutated(evidence: RawEvidence, signal_id: str, mutate: Callable[[Any], Any]) -> RawEvidence:
    raw = copy.deepcopy(evidence.signals[signal_id].raw)
    mutate(raw)
    return evidence.replace(raw={signal_id: raw})


def _fpjs_text(raw: dict[str, Any]) -> dict[str, Any]:
    return next(v for v in raw["variants"] if v["name"] == "fpjs-text")


MUTATIONS: dict[str, tuple[str, Callable[[Any], Any], str | None]] = {
    # name: (signal, mutation, the field the FingerprintJS gap names)
    "font removed": (
        "render.fonts",
        lambda raw: raw["probeSets"]["fpjs-52"]["fonts"].pop("Calibri"),
        "probeSets.fpjs-52",
    ),
    "vendor null": ("env.navigator", lambda raw: raw.update(vendor=None), "vendor"),
    "no reencodeStable": (
        "render.canvas2d",
        lambda raw: _fpjs_text(raw).pop("reencodeStable"),
        "variants[fpjs-text]",
    ),
    "beyond a double": (
        "env.hardware",
        lambda raw: raw.update(hardwareConcurrency=10**400),
        "hardwareConcurrency",
    ),
    "broken tag": (
        "env.screen",
        lambda raw: raw.update(colorDepth={"$js": "number", "v": "many"}),
        "colorDepth",
    ),
}


@pytest.mark.parametrize("case", MUTATIONS)
def test_a_malformed_field_is_a_gap_of_the_adapters_that_read_it(
    case: str, chromium: Chromium
) -> None:
    signal, mutate, field = MUTATIONS[case]
    evidence = _mutated(complete(chromium[0]), signal, mutate)
    entries = adapters_report(evidence)  # must not raise
    assert [e["id"] for e in entries] == [adapter.id for adapter in ADAPTERS]
    json.dumps(entries)
    adapters_document(evidence, suite="derive-v1", session_id="s_malformed")
    fpjs = FingerprintJS().compute(evidence)
    assert fpjs.value is None
    assert (signal, "malformed", field) in {(m.signal, m.reason, m.field) for m in fpjs.missing}
    for entry in entries:
        gaps = [m for m in entry["missing"] if m["detail"] == "malformed"]
        assert all(m["signal"] == signal and m["reason"] == "error" for m in gaps), entry["id"]
        if gaps:
            assert entry["value"] is None


def test_an_integer_beyond_2_53_rounds_to_a_double_as_in_w5(chromium: Chromium) -> None:
    evidence = _mutated(
        complete(chromium[0]),
        "env.hardware",
        lambda raw: raw.update(hardwareConcurrency=10**20 + 1),
    )
    entries = {e["id"]: e for e in adapters_report(evidence)}
    for model in ("fingerprint-pro-model-v1", "signifyd-model-v1", "sift-science-model-v1"):
        assert entries[model]["value"] is not None, model
    assert entries["fingerprintjs-v1"]["value"] is not None
    # In JavaScript the JSON number is already that double, so FingerprintJS keeps 1e20.
    assert entries["fingerprintjs-v1"]["components"]["hardwareConcurrency"] == float(10**20 + 1)


def test_null_plugin_entries_follow_each_library(chromium: Chromium) -> None:
    # The W9 contract writes a falsy navigator.plugins entry as null.
    plugin = {"name": "PDF Viewer", "filename": "internal-pdf-viewer", "description": "Portable "
              "Document Format", "mimeTypes": [{"type": "application/pdf", "suffixes": "pdf",
              "description": "Portable Document Format"}]}  # fmt: skip
    clean = _mutated(chromium[0], "env.navigator", lambda raw: raw.update(plugins=[plugin]))
    nulls = _mutated(chromium[0], "env.navigator", lambda raw: raw.update(plugins=[plugin, None]))
    # FingerprintJS skips falsy entries.
    fpjs_clean, fpjs_nulls = FingerprintJS().compute(clean), FingerprintJS().compute(nulls)
    assert fpjs_nulls.value == fpjs_clean.value is not None
    # ThumbmarkJS throws inside the component and keeps its timeoutInstance.
    thumbmark = ThumbmarkJS().compute(nulls)
    assert thumbmark.value is not None
    assert thumbmark.components["plugins"] == TIMEOUT_INSTANCE
    # ClientJS reads navigator.plugins[i].name unguarded: it computes no fingerprint.
    clientjs = ClientJS().compute(nulls)
    assert clientjs.value is None
    assert {(m.signal, m.reason, m.field) for m in clientjs.missing} == {
        ("env.navigator", "malformed", "plugins")
    }


# Raw values a component keeps while it reads other fields: ThumbmarkJS parses userAgent after
# reading the Brave probe, FingerprintJS searches appVersion (Firefox) after two probes, and
# reads its font preferences around the engine checks. A value of another shape was blamed on
# the probe read last; it is now checked where it is read (strings) or read after the checks.
KEPT = {
    "userAgent": ("chromium", "env.navigator", ("userAgent",)),
    "fontPreferences": ("chromium", "render.fonts", ("preferences", "fpjs")),
}
OTHER_SHAPES = {
    "null": None,
    "number": 5,
    "undefined": {"$js": "undefined"},
    "typed-array": {"$js": "Float32Array", "v": [1]},
}


@pytest.mark.parametrize("shape", OTHER_SHAPES)
@pytest.mark.parametrize("kept", KEPT)
def test_a_malformed_value_kept_across_reads_is_named_where_it_is_held(
    kept: str, shape: str
) -> None:
    engine, signal, path = KEPT[kept]

    def put(raw: dict[str, Any]) -> None:
        node = raw
        for key in path[:-1]:
            node = node[key]
        node[path[-1]] = copy.deepcopy(OTHER_SHAPES[shape])

    evidence = _mutated(complete(load_golden(engine)[0]), signal, put)
    blamed = {
        (gap.signal, gap.field)
        for adapter in ADAPTERS
        for gap in adapter.compute(evidence).missing
        if gap.reason == "malformed"
    }
    assert blamed == {(signal, ".".join(path))}


SCHEMA = Path(__file__).parents[3] / "schemas" / "visitor-report.schema.json"


def _schema_tags() -> tuple[set[str], set[str]]:
    """The ``$js`` names of the report schema's ``jsTagged``: typed arrays, and all of them."""
    branches = json.loads(SCHEMA.read_text(encoding="utf-8"))["$defs"]["jsTagged"]["anyOf"]
    names = [branch["properties"]["$js"] for branch in branches]
    typed = next(set(name["enum"]) for name in names if "enum" in name)
    return typed, typed | {name["const"] for name in names if "const" in name}


def _tags(value: Any) -> set[Any]:
    if isinstance(value, dict):
        own = {value["$js"]} if "$js" in value else set()
        return own.union(*(_tags(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(_tags(item) for item in value))
    return set()


def test_the_typed_arrays_decoded_are_those_the_report_schema_names() -> None:
    assert _schema_tags()[0] == TYPED_ARRAY_NAMES
    for name in TYPED_ARRAY_NAMES:
        assert decode_js({"$js": name, "v": [1, "NaN"]}).kind == name


@pytest.mark.parametrize(
    "tag",
    [
        {"$js": "Array", "v": [1]},
        {"$js": "BigInt64Array", "v": []},
        {"$js": "BigUint64Array", "v": [1]},
        {"$js": "NotATypedArray", "v": [1]},
        {"$js": "float32array", "v": [1]},
    ],
    ids=lambda tag: tag["$js"],
)
def test_a_typed_array_name_the_contract_does_not_define_is_malformed(
    tag: dict[str, Any], chromium: Chromium
) -> None:
    # adapters-r3-1: any tag ending in "Array" decoded to a typed array, which FingerprintJS and
    # ThumbmarkJS hashed like a Float32Array and the report wrote back under a tag its schema
    # refuses. Now the field is malformed, and the report holds the schema's tags only.
    with pytest.raises(ValueError, match="not a tag of a raw value"):
        decode_js(tag)
    with pytest.raises(ValueError, match="not a typed array of the contract"):
        TypedArray(tag["$js"], [])
    evidence = _mutated(
        complete(chromium[0]), "env.navigator", lambda raw: raw.update(language=tag)
    )
    entries = adapters_report(evidence)
    readers = [entry["id"] for entry in entries if entry["missing"]]
    assert {"fingerprintjs-v1", "thumbmarkjs-v1"} <= set(readers)
    for entry in entries:
        assert all(
            (m["signal"], m["detail"], m.get("field")) == ("env.navigator", "malformed", "language")
            for m in entry["missing"]
        ), entry["id"]
    assert _tags(entries) <= _schema_tags()[1]


def test_an_error_before_any_read_is_not_blamed_on_the_evidence() -> None:
    with pytest.raises(KeyError):
        Reader(RawEvidence()).malformed(KeyError("not from raw evidence"))


def test_the_report_maps_malformed_to_error() -> None:
    assert report_reason("malformed") == "error"
    result = ClientJS().compute(RawEvidence())
    assert isinstance(result, AdapterResult)


ERROR_TAG = {"$js": "error", "name": "TypeError"}
# (signal, field, the ThumbmarkJS component that copies the field into its output)
REVIEWED = [
    ("env.navigator", "platform", "system"),
    ("env.screen", "colorDepth", "screen"),
    ("env.intl", "timeZone", "locales"),
    ("engine.math", "nanSignByte", "hardware"),
    ("env.hardware", "maxTouchPoints", "screen"),
]


def _entries(evidence: RawEvidence) -> dict[str, dict[str, Any]]:
    document = adapters_document(evidence, suite="derive-v1", session_id="s_malformed")
    assert [e["id"] for e in document["adapters"]] == [adapter.id for adapter in ADAPTERS]
    return {entry["id"]: entry for entry in document["adapters"]}


@pytest.fixture(scope="module")
def unchanged() -> tuple[RawEvidence, dict[str, dict[str, Any]]]:
    """The complete Chromium vector, on which every adapter has a value, and its entries."""
    evidence = complete(load_golden("chromium")[0])
    entries = _entries(evidence)
    assert all(entry["value"] is not None for entry in entries.values())
    return evidence, entries


Unchanged = tuple[RawEvidence, dict[str, dict[str, Any]]]


@pytest.mark.parametrize(("signal", "field", "component"), REVIEWED)
def test_an_error_tag_in_a_raw_field_is_a_gap_of_the_adapters_that_read_it(
    signal: str, field: str, component: str, unchanged: Unchanged
) -> None:
    # cross-payload-path-4: the tag was decoded to a JsError, which canonical JSON can hold and
    # ThumbmarkJS's stringify cannot, so the hash over the components raised and the session had
    # no document. Raw records have no error tag: the field is malformed where it is read.
    evidence = _mutated(unchanged[0], signal, lambda raw: raw.update({field: ERROR_TAG}))
    entries = _entries(evidence)  # raised TypeError
    gap = {"signal": signal, "reason": "error", "detail": "malformed", "field": field}
    assert entries["thumbmarkjs-v1"]["value"] is None
    assert entries["thumbmarkjs-v1"]["missing"] == [{**gap, "component": component}]
    for adapter_id, entry in entries.items():
        if entry != unchanged[1][adapter_id]:  # the adapter reads the field
            assert entry["value"] is None, adapter_id
            for item in entry["missing"]:
                assert {**item, "component": None} == {**gap, "component": None}, adapter_id


@pytest.mark.parametrize(
    ("signal", "field"),
    [
        ("env.navigator", "language"),
        ("env.navigator", "platform"),
        ("env.screen", "colorDepth"),
        ("engine.math", "nanSignByte"),
    ],
)
def test_an_object_keyed_by_a_long_run_of_digits_is_hashed_like_any_object(
    signal: str, field: str, unchanged: Unchanged
) -> None:
    # adapters-w9-4: FingerprintJS writes the keys of an object in JavaScript's order, array
    # indexes first, and asked int() whether a key was one. int() refuses more than 4300 digits:
    # a ValueError in the hash over the components, with no tag involved.
    evidence = _mutated(unchanged[0], signal, lambda raw: raw.update({field: {"9" * 5000: 1}}))
    entry = _entries(evidence)["fingerprintjs-v1"]  # raised ValueError
    assert entry["value"] is not None and entry["missing"] == []
    assert entry["value"] != unchanged[1]["fingerprintjs-v1"]["value"]  # the object was hashed


class _Stub(ComponentAdapter):
    """Two components hashed the ThumbmarkJS way; the second holds a value that canonical JSON
    accepts and ``stableStringify`` has no form for."""

    id = "stub-v1"
    target = ThumbmarkJS.target
    fidelity = Fidelity.EXACT
    components = (
        Component(
            "depth",
            (Requirement("env.screen", ("colorDepth",)),),
            lambda r: r.get("env.screen", "colorDepth"),
        ),
        Component(
            "platform",
            (Requirement("env.navigator", ("platform",)),),
            lambda r: {"thrown": JsError("TypeError", r.get("env.navigator", "platform"))},
        ),
    )

    def combine(self, components: Any) -> str:
        return thumbmark_hash(stable_stringify(components))

    def check(self, value: Any) -> None:
        stable_stringify(value)


class _Unchecked(_Stub):
    def check(self, value: Any) -> None:
        return None


def test_a_value_the_library_cannot_serialize_is_a_gap_of_its_component(
    chromium: Chromium,
) -> None:
    # check() runs the library's serializer while the component's reader is in scope, so the gap
    # names the component and the field it read.
    result = _Stub().compute(chromium[0])
    assert result.value is None
    assert result.missing == (Missing("env.navigator", "malformed", "platform", "platform"),)
    assert result.components == {"depth": chromium[0].signals["env.screen"].raw["colorDepth"]}


def test_a_failure_in_the_hash_over_the_components_is_a_gap_of_every_signal(
    chromium: Chromium,
) -> None:
    # Without check() the same value reaches combine(), which cannot tell where it came from.
    result = _Unchecked().compute(chromium[0])
    assert result.value is None
    assert result.missing == (
        Missing("env.navigator", "malformed", None, COMBINATION),
        Missing("env.screen", "malformed", None, COMBINATION),
    )
    # A part that is missing already says why there is no value: the hash is not tried.
    evidence = _mutated(chromium[0], "env.screen", lambda raw: raw.pop("colorDepth"))
    assert _Unchecked().compute(evidence).missing == (
        Missing("env.screen", "field-missing", "colorDepth", "depth"),
    )


def test_an_error_in_the_last_step_of_an_adapter_that_reads_nothing_is_raised() -> None:
    # Like an error before any read: it cannot come from raw evidence.
    class Constant(_Unchecked):
        components = (Component("thrown", (), lambda r: JsError("TypeError")),)

    assert Constant.requires == ()
    with pytest.raises(TypeError):
        Constant().compute(RawEvidence())


def test_each_library_checks_values_with_its_own_serializer() -> None:
    digits = {"9" * 5000: 1}
    ThumbmarkJS().check({"a": [TypedArray("Float32Array", [1.5])], **digits})
    with pytest.raises(TypeError):
        ThumbmarkJS().check({"a": [JsError("TypeError")]})
    FingerprintJS().check(JsError("TypeError"))  # a source that threw is written as "error"
    FingerprintJS().check(digits)
    ClientJS().check("24")
    with pytest.raises(TypeError):
        ClientJS().check(24)  # the key is joined from strings


def test_a_failure_in_the_last_step_costs_only_that_adapter_its_value(
    unchanged: Unchanged, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The last step is not expected to fail on parts that passed their checks. Should it, the
    # adapter reports every signal it declares as malformed, and the document is still written.
    def refuse(*args: Any, **kwargs: Any) -> str:
        raise TypeError("no form for this value")

    monkeypatch.setattr(vendor_models, "digest_bytes", refuse)
    monkeypatch.setattr(matching, "digest_bytes", refuse)
    monkeypatch.setattr(ThumbmarkJS, "combine", refuse)
    entries = _entries(unchanged[0])
    failed = [a for a in ADAPTERS if a.fidelity is not Fidelity.EXACT or a.id == "thumbmarkjs-v1"]
    assert len(failed) == 7
    for adapter in failed:
        entry = entries[adapter.id]
        assert entry["value"] is None, adapter.id
        assert entry["missing"] == [
            {
                "signal": signal,
                "reason": "error",
                "detail": "malformed",
                "component": COMBINATION,
            }
            for signal in dict.fromkeys(r.signal for r in adapter.requires)
        ], adapter.id
    for adapter_id in ("fingerprintjs-v1", "clientjs-v1"):
        assert entries[adapter_id]["value"] is not None
        assert entries[adapter_id]["missing"] == []


# -- follow-ups of review round 2 (main session, 2026-12-03) -------------------------------------


def _clientjs_variant(raw: dict[str, Any]) -> dict[str, Any]:
    return next(v for v in raw["variants"] if v["name"] == "clientjs")


def test_a_variant_that_threw_is_a_failed_gap_of_that_variant(chromium: Chromium) -> None:
    # W2's SDK records a drawing that threw as the error and no hash. That is the browser failing,
    # as for a collector that failed, not a blob named "None".
    error = {"name": "SecurityError", "message": "The operation is insecure."}
    evidence = _mutated(
        complete(chromium[0]),
        "render.canvas2d",
        lambda raw: _clientjs_variant(raw).update(pngSha256=None, error=error),
    )
    result = ClientJS().compute(evidence)
    assert result.value is None
    assert result.missing == (
        Missing("render.canvas2d", "failed:SecurityError", "variants[clientjs]", "canvasPrint"),
    )
    assert report_reason("failed:SecurityError") == "error"


def test_a_variant_that_threw_without_a_name_is_failed_error(chromium: Chromium) -> None:
    # As for a collector whose error has no name (adapters-w9-6): one reason for both.
    evidence = _mutated(
        complete(chromium[0]),
        "render.canvas2d",
        lambda raw: _clientjs_variant(raw).update(pngSha256=None, error={"name": ""}),
    )
    assert ClientJS().compute(evidence).missing == (
        Missing("render.canvas2d", "failed:Error", "variants[clientjs]", "canvasPrint"),
    )


@pytest.mark.parametrize(
    "digest",
    [None, 5, {"$js": "undefined"}, "", "x", "0" * 63, "0" * 65, "g" * 64, chr(0xD800)],
    ids=["null", "number", "undef", "empty", "text", "short", "long", "not-hex", "surrogate"],
)
def test_a_hash_that_is_no_sha256_is_malformed_where_it_was_read(
    chromium: Chromium, digest: Any
) -> None:
    # A value that is not 64 hex digits names no blob (adapters-w9-6). A string used to be a
    # blob-missing gap named by that string, which could be empty or of any length.
    evidence = _mutated(
        complete(chromium[0]),
        "render.canvas2d",
        lambda raw: _clientjs_variant(raw).update(pngSha256=digest),
    )
    result = ClientJS().compute(evidence)
    assert result.value is None
    assert result.missing == (
        Missing("render.canvas2d", "malformed", "variants[clientjs].pngSha256", "canvasPrint"),
    )


def test_a_hash_in_capitals_names_the_same_blob(chromium: Chromium) -> None:
    evidence = complete(chromium[0])

    def capitals(raw: dict[str, Any]) -> None:
        variant = _clientjs_variant(raw)
        variant["pngSha256"] = variant["pngSha256"].upper()

    changed = _mutated(evidence, "render.canvas2d", capitals)
    assert ClientJS().compute(changed) == ClientJS().compute(evidence)
    assert ClientJS().compute(changed).value is not None


@pytest.mark.parametrize("state", [None, 5, True, {"name": "SecurityError"}, ["absent"]], ids=repr)
@pytest.mark.parametrize("api", ["sessionStorage", "localStorage", "indexedDB", "openDatabase"])
def test_an_api_state_that_is_no_string_is_malformed(
    chromium: Chromium, api: str, state: Any
) -> None:
    # A state is "present", "absent" or the name of the error the property access threw; an
    # error object is no longer made from the text of anything else.
    evidence = _mutated(
        complete(chromium[0]), "env.storage", lambda raw: raw["apis"].update({api: state})
    )
    result = FingerprintJS().compute(evidence)
    assert result.value is None
    assert result.missing == (Missing("env.storage", "malformed", f"apis.{api}", api),)


def test_an_api_whose_access_threw_is_read_as_the_library_does(chromium: Chromium) -> None:
    evidence = _mutated(
        complete(chromium[0]),
        "env.storage",
        lambda raw: raw["apis"].update(localStorage="SecurityError", openDatabase="SecurityError"),
    )
    result = FingerprintJS().compute(evidence)
    assert result.value is not None
    assert result.components["localStorage"] is True  # catch { return true }
    assert result.components["openDatabase"] == JsError("SecurityError")


# -- #49 (53e6920): $digest is reserved ---------------------------------------------------------

DIGEST = {"$digest": "zz", "bytes": 1}


def _digest_objects(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, dict):
        own = [value] if "$digest" in value else []
        return own + [found for item in value.values() for found in _digest_objects(item)]
    if isinstance(value, list):
        return [found for item in value for found in _digest_objects(item)]
    return []


@pytest.mark.parametrize(
    "value",
    [DIGEST, {"a": [DIGEST]}, ["en-US", {"b": DIGEST}]],
    ids=["top-level", "nested-object", "nested-list"],
)
def test_a_raw_value_holding_a_digest_object_is_malformed(value: Any, chromium: Chromium) -> None:
    # The member name $digest is reserved for the digest form, as $js is for tags. A raw value
    # holding such an object, at any depth, is malformed for its field like an unknown tag, so no
    # component passes for a digest: {"$digest": "zz", "bytes": 1} is 26 bytes, would be inlined,
    # and would break the report's componentDigest branch (32 hex, bytes 257 or more).
    with pytest.raises(ValueError, match="reserved for the digest form"):
        decode_js(value)
    evidence = _mutated(
        complete(chromium[0]), "env.navigator", lambda raw: raw.update(language=value)
    )
    entries = adapters_report(evidence)
    readers = [entry["id"] for entry in entries if entry["missing"]]
    assert {"fingerprintjs-v1", "thumbmarkjs-v1"} <= set(readers)
    for entry in entries:
        assert all(
            (m["signal"], m["detail"], m.get("field")) == ("env.navigator", "malformed", "language")
            for m in entry["missing"]
        ), entry["id"]
        for component in entry["components"].values():
            found = _digest_objects(component)
            assert found in ([], [component]), entry["id"]  # only the report's own digest form
            if found:
                assert set(component) == {"$digest", "bytes"}, entry["id"]
                assert len(component["$digest"]) == 32 and component["bytes"] > 256, entry["id"]


# -- review round 4 ------------------------------------------------------------------------------

NO_2D_CONTEXT = {"name": "Error", "message": "2d context is not available"}


def _fpjs_canvas(evidence: RawEvidence, text: dict[str, Any], geometry: dict[str, Any]) -> Any:
    def change(raw: dict[str, Any]) -> None:
        for variant in raw["variants"]:
            variant.update({"fpjs-text": text, "fpjs-geometry": geometry}.get(variant["name"], {}))

    return _mutated(evidence, "render.canvas2d", change)


def test_fingerprintjs_canvas_without_a_2d_context_is_unsupported(chromium: Chromium) -> None:
    # adapters-r4-2: W2's fpjsCanvas records no 2D context as this error, before the winding test.
    # FingerprintJS's isSupported is false there: winding false and both images 'unsupported'.
    evidence = complete(chromium[0])
    failed = {"pngSha256": None, "winding": None, "error": NO_2D_CONTEXT}
    result = FingerprintJS().compute(
        _fpjs_canvas(evidence, {**failed, "reencodeStable": None}, failed)
    )
    assert result.missing == ()
    unsupported = {"winding": False, "geometry": "unsupported", "text": "unsupported"}
    assert result.components["canvas"] == unsupported
    no_canvas = evidence.replace(skip={"render.canvas2d": "unsupported"})
    assert result.value == FingerprintJS().compute(no_canvas).value


def test_fingerprintjs_canvas_that_threw_is_a_failed_gap(chromium: Chromium) -> None:
    # A drawing that threw keeps its error and reencodeStable null; it used to read as 'unstable',
    # an exact ID FingerprintJS never gives.
    error = {"name": "SecurityError", "message": "The operation is insecure."}
    text = {"pngSha256": None, "winding": True, "reencodeStable": None, "error": error}
    geometry = {"pngSha256": None, "error": error}
    result = FingerprintJS().compute(_fpjs_canvas(complete(chromium[0]), text, geometry))
    assert result.value is None
    assert result.missing == (
        Missing("render.canvas2d", "failed:SecurityError", "variants[fpjs-text]", "canvas"),
    )


def test_fingerprintjs_canvas_on_firefox_needs_the_winding_test_only() -> None:
    # FingerprintJS draws no image on Firefox 120+ and Safari 17+: a drawing that threw after the
    # winding test leaves the value as it is, one that threw before it is a gap.
    evidence, expected = load_golden("firefox")
    error = {"name": "SecurityError", "message": "The operation is insecure."}
    after = {"pngSha256": None, "reencodeStable": None, "error": error}
    geometry = {"pngSha256": None, "error": error}
    kept = FingerprintJS().compute(_fpjs_canvas(evidence, after, geometry))
    assert (kept.value, kept.missing) == (expected["fingerprintjs"]["visitorId"], ())
    before = FingerprintJS().compute(_fpjs_canvas(evidence, {**after, "winding": None}, geometry))
    assert before.value is None
    assert {m.reason for m in before.missing} == {"failed:SecurityError"}


@pytest.mark.parametrize("value", [None, {"$js": "undefined"}, 5], ids=["null", "undef", "number"])
def test_app_version_reads_through_string(value: Any) -> None:
    # adapters-r4-4: FingerprintJS's /android/i.test(navigator.appVersion) tests String(value):
    # "null", "undefined" or "5", none of which matches.
    evidence, expected = load_golden("firefox")
    changed = _mutated(evidence, "env.navigator", lambda raw: raw.update(appVersion=value))
    result = FingerprintJS().compute(changed)
    assert (result.value, result.missing) == (expected["fingerprintjs"]["visitorId"], ())


# -- review round 6 (adapters-r6-2): env.navigator's strings as read ----------------------------

UNDEF = {"$js": "undefined"}


@pytest.mark.parametrize("engine", ["chromium", "firefox"])
@pytest.mark.parametrize(
    ("language", "system", "first"),
    [
        (UNDEF, UNDEF, []),
        ("", UNDEF, []),
        (None, UNDEF, []),
        (UNDEF, None, [[None]]),  # null !== undefined, so FingerprintJS pushes it
        ("", "", [[""]]),
        (UNDEF, "ko", [["ko"]]),
    ],
)
def test_fingerprintjs_languages_pushes_what_is_not_undefined(
    language: Any, system: Any, first: list[Any], engine: str
) -> None:
    # FingerprintJS 5.3.0: n.language || n.userLanguage || n.browserLanguage || n.systemLanguage,
    # pushed when !== undefined; then navigator.languages, except on Chromium 86+.
    evidence = _mutated(
        load_golden(engine)[0],
        "env.navigator",
        lambda raw: raw.update(language=language, systemLanguage=system),
    )
    result = FingerprintJS().compute(evidence)
    assert result.missing == ()
    rest = [] if engine == "chromium" else [["en-US"]]
    assert result.components["languages"] == first + rest


@pytest.mark.parametrize(
    ("value", "js", "text"), [(None, None, "null"), (UNDEF, UNDEFINED, "undefined")]
)
def test_navigator_null_and_undefined_read_as_each_library_does(
    value: Any, js: Any, text: str
) -> None:
    names = ("oscpu", "cpuClass", "platform", "vendor", "language", "systemLanguage", "product")
    evidence = _mutated(
        load_golden("webkit")[0],
        "env.navigator",
        lambda raw: raw.update(dict.fromkeys(names, value)),
    )
    client = ClientJS().compute(evidence).components
    assert (client["language"], client["systemLanguage"]) == (text, text)  # '' + value
    thumbmark = ThumbmarkJS().compute(evidence).components
    assert thumbmark["locales"]["languages"] is js
    assert (thumbmark["system"]["platform"], thumbmark["system"]["product"]) == (js, js)
    fpjs = FingerprintJS().compute(
        _mutated(
            load_golden("firefox")[0],
            "env.navigator",
            lambda raw: raw.update(oscpu=value, cpuClass=value, platform=value),
        )
    )
    assert fpjs.missing == ()
    assert [fpjs.components[name] for name in ("osCpu", "cpuClass", "platform")] == [js, js, js]
