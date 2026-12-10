"""Measurement-set models of commercial fingerprinting vendors (fidelity B).

A model is an exact hash over the measurements public research attributes to a vendor:

- Fingerprint Pro, Signifyd and Akamai: the "Fingerprinter modeling" membership table of the
  Mozilla study (Ritter et al., CCS 2026, appendix at fingerprinting.study);
- Human Security and Sift Science: Figure 3 of Luo, Ritter, Savage and Voelker, "Understanding
  Server-side Commercial Fingerprinting" (WWW 2026).

Each published measurement maps to the Nunchi raw field it is a function of. Where the vendor's
exact procedure is not public (Signifyd's canvas scenes and font variants, Human's audio graph),
the measurement maps to the whole raw record of the corresponding signal, which carries at least
the same information. Measurements a web page cannot observe are listed as omitted.

Real vendors match fuzzily on server-side state, so an exact hash over their measurement set
over-counts uniqueness: every result says "upper-bound model, not a real vendor ID". These models
never reproduce, decrypt or predict a vendor's identifier (that would be fidelity D).
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import Any, ClassVar

from nunchi_analysis.adapters.base import (
    Adapter,
    AdapterResult,
    Fidelity,
    Missing,
    Requirement,
    Target,
    earlier_versions,
    merge_requirements,
)
from nunchi_analysis.adapters.evidence import (
    MALFORMED_ERRORS,
    MissingInput,
    RawEvidence,
    Reader,
    failed_reason,
    webgl_image_context,
    webgl_params_context,
)
from nunchi_analysis.adapters.jsvalue import UNDEFINED
from nunchi_analysis.adapters.normalize import canonical_object, digest_bytes, header_values

__all__ = [
    "UPPER_BOUND_NOTE",
    "VENDOR_MODELS",
    "AkamaiModel",
    "FingerprintProModel",
    "HumanSecurityModel",
    "Measurement",
    "MeasurementSetModel",
    "Omitted",
    "SiftScienceModel",
    "SignifydModel",
]

UPPER_BOUND_NOTE = "upper-bound model, not a real vendor ID"

NAV, HW, SCREEN, INTL, STORAGE = (
    "env.navigator",
    "env.hardware",
    "env.screen",
    "env.intl",
    "env.storage",
)
PAY, MQ, COLORS, SYSFONTS = (
    "env.auth-payment",
    "css.media-queries",
    "css.system-colors",
    "css.system-fonts",
)
CANVAS, RECTS, FONTS, MATHML = (
    "render.canvas2d",
    "render.domrect-svg",
    "render.fonts",
    "render.mathml",
)
WEBGL, WEBGL_IMAGE, WEBGPU = "render.webgl-params", "render.webgl-image", "render.webgpu"
AUDIO, AUDIO_VARIANTS, VOICES = (
    "audio.offline.compressor",
    "audio.offline.variants",
    "audio.speech-voices",
)
CODECS, SDP, MATH = "media.video-codecs", "media.sdp", "engine.math"
ADBLOCK, HEADERS = "ext.adblock", "net.http.headers"

CCS26 = "Ritter et al., CCS 2026, fingerprinting.study appendix, 'Fingerprinter modeling' table"
WWW26 = "Luo, Ritter, Savage, Voelker, WWW 2026, Figure 3 (browser attributes exfiltrated)"


@dataclass(frozen=True, slots=True)
class Measurement:
    """One model input: the published measurement(s) it ``covers`` and how to read it."""

    name: str
    requires: tuple[Requirement, ...]
    read: Callable[[Reader], Any] = field(repr=False)
    note: str = ""
    covers: tuple[str, ...] = ()

    @property
    def published(self) -> tuple[str, ...]:
        return self.covers or (self.name,)


@dataclass(frozen=True, slots=True)
class Omitted:
    """Published measurements the model leaves out, and why."""

    names: tuple[str, ...]
    reason: str


def raw_field(
    name: str, signal: str, *path: str, note: str = "", covers: tuple[str, ...] = ()
) -> Measurement:
    """A measurement equal to one raw field (or the whole raw record when ``path`` is empty)."""
    label = ".".join(path) if path else "*"
    return Measurement(
        name, (Requirement(signal, (label,)),), lambda r: r.get(signal, *path), note, covers
    )


def fields(
    name: str, signal: str, *names: str, note: str = "", covers: tuple[str, ...] = ()
) -> Measurement:
    """A measurement made of several raw fields of one signal, in the given order."""
    return Measurement(
        name, (Requirement(signal, names),), lambda r: list(r.fields(signal, *names)), note, covers
    )


def media(name: str, *features: tuple[str, tuple[str, ...]], note: str = "") -> Measurement:
    """Media-query outcomes, as the list of matching ``(feature: value)`` queries."""
    queries = [f"({feature}: {value})" for feature, values in features for value in values]

    def read(r: Reader) -> Any:
        return [q for q in queries if r.get(MQ, "matches", q)]

    return Measurement(name, (Requirement(MQ, tuple(f"matches.{q}" for q in queries)),), read, note)


def header(name: str, header_name: str) -> Measurement:
    """An HTTP request header value from the server-side capture (all values, wire order)."""

    def read(r: Reader) -> Any:
        return header_values(r.get(HEADERS, "headers"), header_name)

    return Measurement(name, (Requirement(HEADERS, ("headers",)),), read)


def variant_hash(name: str, variant: str, key: str = "pngSha256") -> Measurement:
    """The content hash of one canvas variant (the image identifies the rendering)."""
    return Measurement(
        name,
        (Requirement(CANVAS, (f"variants[{variant}].{key}",)),),
        lambda r: r.variant(CANVAS, variant)[key],
    )


_FONT_MEMBERS = ("keyword", "family", "size", "weight", "style")


def _system_fonts(r: Reader) -> Any:
    """The computed font of every ``font`` keyword, as css.system-fonts records it in ``keywords``.

    The rest of the record is Nunchi's own: the rendered sizes, the generic families, and what
    tells whether two records may be compared (the probe box, whether the page is framed). It
    differs between pages in one browser, so it must not enter the value. A vendor's script reads
    a font size that page zoom changed too, so no such condition applies to ``size``."""
    keywords = r.get(SYSFONTS, "keywords")
    if not isinstance(keywords, list):
        raise MissingInput([r.missing(SYSFONTS, "malformed", "keywords")])
    return [{member: entry[member] for member in _FONT_MEMBERS} for entry in keywords]


SYSTEM_FONTS = Measurement(
    "CSS System Fonts",
    (Requirement(SYSFONTS, tuple(f"keywords[].{member}" for member in _FONT_MEMBERS)),),
    _system_fonts,
)

_WEBGPU_DEFAULT = "adapters[default]"
_ADAPTER_MEMBERS = ("info", "isFallbackAdapter", "features", "limits")


def _webgpu_default(r: Reader) -> Mapping[str, Any] | None:
    """The entry of render.webgpu's default adapter request, or ``None`` without an adapter.

    W2's collector keeps ``isFallbackAdapter``, ``features`` and ``limits`` per request of
    ``params.adapterRequests``, in ``adapters`` (registry R8), and the vendors' scripts call
    ``requestAdapter()`` with no options: the ``default`` entry (adapters-r4-1). Without an
    adapter (``requestAdapter`` resolved to null) W2 writes ``info``, ``isFallbackAdapter``,
    ``features`` and ``limits`` all null and ``error`` null, a state of the browser that reads
    as ``undefined`` like a missing feature. ``info`` alone is null also for an adapter without a
    readable ``GPUAdapter.info`` (Chrome before 127, or an extension that hides it), whose
    features and limits are recorded and read (adapters-r5-1). A request that threw or timed
    out is ``failed:<ErrorName>``."""
    entry = r.variant(WEBGPU, "default", list_field="adapters", key="request")
    error, info = entry.get("error"), entry.get("info")
    if error is not None:
        if not isinstance(error, Mapping) or not isinstance(error.get("name"), str):
            raise MissingInput([r.missing(WEBGPU, "malformed", f"{_WEBGPU_DEFAULT}.error")])
        raise MissingInput([r.missing(WEBGPU, failed_reason(error["name"]), _WEBGPU_DEFAULT)])
    if all(name in entry and entry[name] is None for name in _ADAPTER_MEMBERS):
        return None
    if info is not None and not isinstance(info, Mapping):
        raise MissingInput([r.missing(WEBGPU, "malformed", f"{_WEBGPU_DEFAULT}.info")])
    return entry


def webgpu_field(name: str, *path: str, note: str = "") -> Measurement:
    """A member of the default adapter's entry (:func:`_webgpu_default`)."""
    where = ".".join((_WEBGPU_DEFAULT, *path))

    def read(r: Reader) -> Any:
        node: Any = _webgpu_default(r)
        if node is None:
            return UNDEFINED
        for key in path:
            if not isinstance(node, Mapping):
                raise MissingInput([r.missing(WEBGPU, "malformed", where)])
            if key not in node:
                raise MissingInput([r.missing(WEBGPU, "field-missing", where)])
            node = node[key]
        return node

    return Measurement(name, (Requirement(WEBGPU, (where,)),), read, note)


def webgpu_limit(label: str, limit: str) -> Measurement:
    return webgpu_field(f"WebGPU {label}", "limits", limit)


def _fpjs_fonts(r: Reader) -> Any:
    from nunchi_analysis.adapters.fingerprintjs import fonts

    return fonts(r)


def _fpjs_math(r: Reader) -> Any:
    from nunchi_analysis.adapters.fingerprintjs import MATH_KEYS

    return {key: r.get(MATH, "results", f"fpjs.{key}") for key in MATH_KEYS}


def _webgl_images(r: Reader) -> Any:
    """The WebGL image variants, or ``undefined`` when the browser created no WebGL context: what
    a browser without the interface gives (``skipped: unsupported``), since neither has an image
    for the vendor to read."""
    if webgl_image_context(r) is None:
        return UNDEFINED
    return r.get(WEBGL_IMAGE, "variants")


def without_webgl_context(measurement: Measurement) -> Measurement:
    """``measurement``, read as ``undefined`` when it reads render.webgl-params and the browser
    created no WebGL context (``contextType: null``).

    The vendor's script finds no context either: a known state of the browser, recorded like a
    feature it lacks, not a gap (adapters-w9-5). The measurement also declares ``contextType``,
    and a record without it, or with an unknown value, is ``malformed``
    (:func:`~nunchi_analysis.adapters.evidence.webgl_params_context`)."""
    if not any(requirement.signal == WEBGL for requirement in measurement.requires):
        return measurement
    read = measurement.read

    def read_with_context(r: Reader) -> Any:
        if webgl_params_context(r) is None:
            return UNDEFINED
        return read(r)

    requires = tuple(
        replace(q, fields=("contextType", *q.fields)) if q.signal == WEBGL else q
        for q in measurement.requires
    )
    return replace(measurement, requires=requires, read=read_with_context)


def _precisions(shader: str) -> Callable[[Reader], Any]:
    def read(r: Reader) -> Any:
        values = r.get(WEBGL, "shaderPrecisions")
        return {k: v for k, v in values.items() if k.startswith(f"{shader}.")}

    return read


def _sdp_codecs(r: Reader) -> Any:
    offers = r.get(SDP, "offers")
    sdp = next((o["sdp"] for o in offers if o.get("name") == "datachannel-av"), None)
    if sdp is None:
        raise MissingInput([r.missing(SDP, "variant-missing", "offers[datachannel-av]")])
    return re.findall(r"a=rtpmap:([^\r\n]+)", sdp)


def _mime_types(r: Reader) -> Any:
    plugins = r.get(NAV, "plugins") or []
    return [mime for plugin in plugins for mime in plugin.get("mimeTypes", ())]


# WebGPU limits as labelled in the CCS 2026 appendix, mapped to GPUSupportedLimits names.
WEBGPU_LIMITS = (
    ("Max Bind Groups", "maxBindGroups"),
    ("Max Bind Groups+VBO", "maxBindGroupsPlusVertexBuffers"),
    ("Max Bindings/Group", "maxBindingsPerBindGroup"),
    ("Max Buffer Size", "maxBufferSize"),
    ("Max Color Bytes/Sample", "maxColorAttachmentBytesPerSample"),
    ("Max Color Attachments", "maxColorAttachments"),
    ("Max Compute Invocations", "maxComputeInvocationsPerWorkgroup"),
    ("Max Compute WG Size X", "maxComputeWorkgroupSizeX"),
    ("Max Compute WG Size Y", "maxComputeWorkgroupSizeY"),
    ("Max Compute WG Size Z", "maxComputeWorkgroupSizeZ"),
    ("Max Compute WG/Dim", "maxComputeWorkgroupsPerDimension"),
    ("Max Compute WG Storage", "maxComputeWorkgroupStorageSize"),
    ("Max Dyn. Storage Bufs", "maxDynamicStorageBuffersPerPipelineLayout"),
    ("Max Dyn. Uniform Bufs", "maxDynamicUniformBuffersPerPipelineLayout"),
    ("Max Interstage Shader Vars", "maxInterStageShaderVariables"),
    ("Max Sampled Textures/Stage", "maxSampledTexturesPerShaderStage"),
    ("Max Samplers/Stage", "maxSamplersPerShaderStage"),
    ("Max Storage Buf Binding", "maxStorageBufferBindingSize"),
    ("Max Storage Bufs/Stage", "maxStorageBuffersPerShaderStage"),
    ("Max Storage Textures/Stage", "maxStorageTexturesPerShaderStage"),
    ("Max Texture Array Layers", "maxTextureArrayLayers"),
    ("Max Texture Dim 1D", "maxTextureDimension1D"),
    ("Max Texture Dim 2D", "maxTextureDimension2D"),
    ("Max Texture Dim 3D", "maxTextureDimension3D"),
    ("Max Uniform Buf Binding", "maxUniformBufferBindingSize"),
    ("Max Uniform Bufs/Stage", "maxUniformBuffersPerShaderStage"),
    ("Max Vertex Attributes", "maxVertexAttributes"),
    ("Max Vertex Buf Stride", "maxVertexBufferArrayStride"),
    ("Max Vertex Buffers", "maxVertexBuffers"),
    ("Min Storage Buf Align", "minStorageBufferOffsetAlignment"),
    ("Min Uniform Buf Align", "minUniformBufferOffsetAlignment"),
)
SIGNIFYD_WEBGPU_LIMITS = (
    "Max Bind Groups", "Max Buffer Size", "Max Color Attachments", "Max Compute Invocations",
    "Max Compute WG Storage", "Max Dyn. Storage Bufs", "Max Dyn. Uniform Bufs",
    "Max Storage Bufs/Stage", "Max Texture Dim 1D", "Max Texture Dim 2D", "Max Texture Dim 3D",
    "Max Uniform Buf Binding", "Max Vertex Attributes", "Max Vertex Buffers",
)  # fmt: skip


class MeasurementSetModel(Adapter):
    """Digest over a vendor's published measurement set (fidelity B).

    The value is ``digest(<adapter id>, measurements)``: the first 16 bytes of SHA-256 over the
    canonical JSON of the measurement values, domain-separated by the adapter id.
    """

    fidelity = Fidelity.MEASUREMENT_SET
    measurements: ClassVar[tuple[Measurement, ...]]
    omitted: ClassVar[tuple[Omitted, ...]] = ()
    published: ClassVar[tuple[str, ...]]
    """The vendor's measurement list as the cited source prints it."""
    source: ClassVar[str]

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        if "measurements" in cls.__dict__:
            cls.measurements = tuple(without_webgl_context(m) for m in cls.measurements)
            cls.requires = merge_requirements(r for m in cls.measurements for r in m.requires)
            cls.notes = (UPPER_BOUND_NOTE, f"source: {cls.source}")

    def compute(self, evidence: RawEvidence) -> AdapterResult:
        values: dict[str, Any] = {}
        canonical: dict[str, bytes] = {}
        missing: list[Missing] = []
        cache: dict[str, Any] = {}
        for measurement in self.measurements:
            reader = Reader(
                evidence,
                component=measurement.name,
                cache=cache,
                earlier=earlier_versions(measurement.requires),
            )
            try:
                value = measurement.read(reader)
                canonical[measurement.name] = reader.canonical(value)
            except MissingInput as gap:
                if not gap.unsupported():
                    missing.extend(gap.missing)
                    continue
                value = UNDEFINED  # the browser lacks the feature: the vendor sees that too
                canonical[measurement.name] = reader.canonical(value)
            except MALFORMED_ERRORS as error:
                missing.append(reader.malformed(error))
                continue
            values[measurement.name] = value
        value, missing = self.derive(
            lambda: digest_bytes(self.id, canonical_object(canonical)), missing
        )
        return self._result(value, values, missing, canonical=canonical)


_COMMON_SCREEN = (
    fields("Available Res.", SCREEN, "availWidth", "availHeight"),
    raw_field("Color Depth", SCREEN, "colorDepth"),
    fields("Screen Res.", SCREEN, "width", "height"),
)
_WEBGPU_NAMES = tuple(f"WebGPU {label}" for label, _ in WEBGPU_LIMITS)

# The CCS 2026 appendix membership lists (names as printed).
FINGERPRINT_PRO_PUBLISHED = (
    "Audio Fingerprint", "Canvas WebGL Image", "FPJS Canvas Image 1", "FPJS Canvas Image 2",
    "CSS System Colors", "CSS System Fonts", "Math Operations", "MathML", "Media Capabilities",
    "WebGL Params", "WebGL Extensions Hash", "Allowlisted FPJS Probed Fonts", "FPJS Probed Fonts",
    "Max Touch Points", "OS/CPU String", "CPU Count", "Intl.locale", "Timezone Offset",
    "Timezone Name", "Accept-Language", "Platform", "Cookies Enabled", "EME Enabled",
    "PDF Viewer Enabled", "Use Document Colors", "Color Scheme", "Inverted Colors", "Monochrome",
    "Prefers Contrast", "Prefers Reduced Motion", "Prefers Reduced Transparency", "Available Res.",
    "Color Depth", "Screen Res.", "Video Dynamic Range", "Available Res. Left",
    "Available Res. Top", "Pixel Ratio", "SDP Codec List", "Storage Quota", "User Agent",
    "SpeechSynthesis Voices", "WebAuthn Capabilities", "WebGL Extensions",
    "WebGL Precision Fragment", "WebGL Precision Vertex", "WebGL Renderer", "WebGL Vendor",
    "WebGL Vendor Raw", "WebGPU Fallback Adapter", *_WEBGPU_NAMES, "WebGPU Missing Features",
)  # fmt: skip
SIGNIFYD_PUBLISHED = (
    "Audio Compressor Gain", "Audio Fingerprint (2)", "Audio Frequency Sum",
    "Audio Time-Domain Sum", "Audio Unique Samples", "Canvas Image 1", "Canvas Image 2",
    "Canvas Image 07", "Canvas Image 8", "FPJS Canvas Image 2", "Software-Rendered Canvas Image 1",
    "Software-Rendered Canvas Image 2", "Software-Rendered FPJS Canvas Image 2",
    "ClientRects Emoji Font Family", "ClientRects Ghost Dimensions", "ClientRects Known Dimensions",
    "ClientRects Text Font Family", "ClientRects Element GBCR", "ClientRects Element GCR",
    "ClientRects Emoji", "ClientRects Range GBCR", "ClientRects Range GCR", "CSS System Colors",
    "CSS System Fonts", "Allowlisted Probed Fonts (Variant F)", "Probed Fonts (Variant F)",
    "Allowlisted Probed Fonts (Variant G)", "Probed Fonts (Variant G)",
    "Allowlisted Probed Fonts (Variant H)", "Probed Fonts (Variant H)",
    "Allowlisted Probed Fonts (Variant I)", "Probed Fonts (Variant I)", "Any-Pointer Type",
    "Max Touch Points", "OS/CPU String", "Pointer Type", "CPU Count", "Intl.locale",
    "Timezone Offset", "Timezone Name", "Accept-Language", "Platform", "Cookies Enabled",
    "Do Not Track", "Global Privacy Control", "Use Document Colors", "Color Scheme",
    "Inverted Colors", "Monochrome", "Prefers Reduced Motion", "Available Res.", "Color Depth",
    "Screen Orientation", "Pixel Depth", "Screen Res.", "Pixel Ratio", "Storage Quota",
    "SVG Bounding Box", "SVG Computed Text Length", "SVG Emoji Set", "SVG Extent Of Char",
    "SVG Substring Length", "User Agent", "WebGL Renderer", "WebGL Vendor", "WebGL Vendor Raw",
    "WebGPU Fallback Adapter", *(f"WebGPU {label}" for label in SIGNIFYD_WEBGPU_LIMITS),
    "WebGPU Missing Features",
)  # fmt: skip
AKAMAI_PUBLISHED = (
    "Accept-Language", "FPJS Canvas Image 1", "Available Res.", "Timezone Offset", "CPU Count",
    "User Agent", "Max Touch Points", "Do Not Track", "FPJS Canvas Image 2", "Screen Res.",
    "Cookies Enabled", "navigator.languages", "Color Depth", "Platform", "OS/CPU String",
    "Pixel Depth",
)  # fmt: skip
# WWW 2026 Figure 3, written as "Category: attribute".
HUMAN_SECURITY_PUBLISHED = (
    *(f"WebGLRenderingContext: {a}" for a in (
        "vendor", "renderer", "UNMASKED_VENDOR", "UNMASKED_RENDERER", "SHADING_LANGUAGE_VERSION",
        "VERSION", "SupportedExtensions", "parameters")),
    *(f"Navigator: {a}" for a in (
        "userAgent", "plugins", "mimeTypes", "language", "languages", "cpuClass", "platform")),
    *(f"Screen: {a}" for a in ("width", "availWidth", "height", "availHeight")),
    *(f"Window: {a}" for a in ("indexedDB", "openDatabase", "devicePixelRatio", "localStorage")),
    "Other: Date.now()",
    "Other (hashed): AudioContext.getChannelData",
    "Other (hashed): 4 canvas readouts via toDataURL",
    "Other (hashed): list of WebGL context parameters",
)  # fmt: skip
SIFT_SCIENCE_PUBLISHED = (
    *(f"Screen: {a}" for a in ("height", "width", "colorDepth")),
    *(f"Navigator: {a}" for a in (
        "userAgent", "productSub", "vendor", "vendorSub", "hardwareConcurrency")),
    *(f"Capabilities: {a}" for a in (
        "javaEnabled", "sessionStorage", "localStorage", "indexedDB", "openDB", "cpuClass",
        "use of adblocker")),
    *(f"Consistency checks: {a}" for a in (
        "tamperedLanguage", "tamperedResolution", "tamperedOS", "tamperedBrowser")),
    *(f"Other: {a}" for a in (
        "timezoneOffset", "dstOffset", "character set", "language", "number of MIME types",
        "number of plugins", "maxTouchPoints", "webGL extensions", "webGL context parameters")),
    "Other (hashed): 3 canvas readouts via toDataURL and canvas properties",
    "Other (hashed): list of MIME types",
    "Other (hashed): plugin properties",
)  # fmt: skip


class FingerprintProModel(MeasurementSetModel):
    id = "fingerprint-pro-model-v1"
    target = Target(
        service="Fingerprint Pro (measurement-set model)",
        version="CCS 2026 model, 82 measurements",
        license=None,
        source="https://fingerprinting.study/appendix.html",
        homepage="https://fingerprint.com",
    )
    source = CCS26
    published = FINGERPRINT_PRO_PUBLISHED
    measurements = (
        raw_field("Audio Fingerprint", AUDIO, "sumAbs", note="FingerprintJS oscillator value"),
        Measurement("Canvas WebGL Image",
                    (Requirement(WEBGL_IMAGE, ("contextType", "variants")),), _webgl_images,
                    note="scene not public; Nunchi's WebGL scenes"),
        variant_hash("FPJS Canvas Image 1", "fpjs-text"),
        variant_hash("FPJS Canvas Image 2", "fpjs-geometry"),
        raw_field("CSS System Colors", COLORS),
        SYSTEM_FONTS,
        Measurement("Math Operations", (Requirement(MATH, ("results",)),), _fpjs_math),
        raw_field("MathML", MATHML),
        raw_field("Media Capabilities", CODECS),
        raw_field("WebGL Params", WEBGL, "parameters"),
        raw_field("WebGL Extensions Hash", WEBGL, "extensionConstants"),
        Measurement("FPJS Probed Fonts", (Requirement(FONTS, ("probeSets.fpjs-52",)),),
                    _fpjs_fonts),
        raw_field("Max Touch Points", HW, "maxTouchPoints"),
        raw_field("OS/CPU String", NAV, "oscpu"),
        raw_field("CPU Count", HW, "hardwareConcurrency"),
        raw_field("Intl.locale", INTL, "locale"),
        raw_field("Timezone Offset", INTL, "timezoneOffsetNow"),
        raw_field("Timezone Name", INTL, "timeZone"),
        header("Accept-Language", "accept-language"),
        raw_field("Platform", NAV, "platform"),
        raw_field("Cookies Enabled", NAV, "cookieEnabled"),
        raw_field("PDF Viewer Enabled", NAV, "pdfViewerEnabled"),
        media("Use Document Colors", ("forced-colors", ("active", "none")),
              note="approximation: the Firefox preference shows through forced-colors"),
        media("Color Scheme", ("prefers-color-scheme", ("light", "dark"))),
        media("Inverted Colors", ("inverted-colors", ("inverted", "none"))),
        raw_field("Monochrome", MQ, "monochrome"),
        media("Prefers Contrast",
              ("prefers-contrast", ("no-preference", "high", "more", "low", "less", "forced"))),
        media("Prefers Reduced Motion", ("prefers-reduced-motion", ("reduce", "no-preference"))),
        media("Prefers Reduced Transparency",
              ("prefers-reduced-transparency", ("reduce", "no-preference"))),
        *_COMMON_SCREEN,
        media("Video Dynamic Range", ("video-dynamic-range", ("standard", "high"))),
        raw_field("Available Res. Left", SCREEN, "availLeft"),
        raw_field("Available Res. Top", SCREEN, "availTop"),
        raw_field("Pixel Ratio", SCREEN, "devicePixelRatio"),
        Measurement("SDP Codec List", (Requirement(SDP, ("offers[datachannel-av]",)),),
                    _sdp_codecs),
        raw_field("Storage Quota", STORAGE, "quota"),
        raw_field("User Agent", NAV, "userAgent"),
        raw_field("SpeechSynthesis Voices", VOICES, "voices"),
        raw_field("WebAuthn Capabilities", PAY, "webauthn"),
        raw_field("WebGL Extensions", WEBGL, "extensions"),
        Measurement("WebGL Precision Fragment", (Requirement(WEBGL, ("shaderPrecisions",)),),
                    _precisions("FRAGMENT_SHADER")),
        Measurement("WebGL Precision Vertex", (Requirement(WEBGL, ("shaderPrecisions",)),),
                    _precisions("VERTEX_SHADER")),
        fields("WebGL Renderer", WEBGL, "renderer", "unmaskedRenderer"),
        fields("WebGL Vendor", WEBGL, "vendor", "unmaskedVendor"),
        webgpu_field("WebGPU Fallback Adapter", "isFallbackAdapter"),
        *(webgpu_limit(label, limit) for label, limit in WEBGPU_LIMITS),
        webgpu_field("WebGPU Missing Features", "features",
                     note="the supported set determines the missing set"),
    )  # fmt: skip
    omitted = (
        Omitted(
            ("EME Enabled",),
            "media.eme is T3 behind the encrypted-media consent (and always times out in Gecko), "
            "so a consent would decide whether the model has a value, and no T1 signal records "
            "whether navigator.requestMediaKeySystemAccess exists",
        ),
        Omitted(
            ("Allowlisted FPJS Probed Fonts",),
            "subset of FPJS Probed Fonts under Firefox's "
            "font allowlist; the full detected list carries the same information",
        ),
        Omitted(
            ("WebGL Vendor Raw",),
            "Firefox-internal unsanitized string; WebGL Vendor carries the web-visible values",
        ),
    )


class SignifydModel(MeasurementSetModel):
    id = "signifyd-model-v1"
    target = Target(
        service="Signifyd (measurement-set model)",
        version="CCS 2026 model, 82 measurements",
        license=None,
        source="https://fingerprinting.study/appendix.html",
        homepage="https://www.signifyd.com",
    )
    source = CCS26
    published = SIGNIFYD_PUBLISHED
    measurements = (
        raw_field("Audio Compressor Gain", AUDIO, "compressorReduction"),
        raw_field("Audio variants", AUDIO_VARIANTS,
                  note="graphs not public; all Nunchi audio variants",
                  covers=("Audio Fingerprint (2)", "Audio Frequency Sum", "Audio Time-Domain Sum",
                          "Audio Unique Samples")),
        raw_field("Canvas images", CANVAS, "variants",
                  note="scenes not public; all canvas variants",
                  covers=("Canvas Image 1", "Canvas Image 2", "Canvas Image 07", "Canvas Image 8")),
        variant_hash("FPJS Canvas Image 2", "fpjs-geometry"),
        raw_field("ClientRects and SVG metrics", RECTS, note="procedures not public; whole record",
                  covers=(
                      "ClientRects Emoji Font Family", "ClientRects Ghost Dimensions",
                      "ClientRects Known Dimensions", "ClientRects Text Font Family",
                      "ClientRects Element GBCR", "ClientRects Element GCR", "ClientRects Emoji",
                      "ClientRects Range GBCR", "ClientRects Range GCR", "SVG Bounding Box",
                      "SVG Computed Text Length", "SVG Emoji Set", "SVG Extent Of Char",
                      "SVG Substring Length")),
        raw_field("CSS System Colors", COLORS),
        SYSTEM_FONTS,
        raw_field("Probed fonts", FONTS, "probeSets",
                  note="Signifyd's font lists are not public; all Nunchi font probes",
                  covers=tuple(f"Probed Fonts (Variant {v})" for v in "FGHI")),
        media("Any-Pointer Type", ("any-pointer", ("none", "coarse", "fine"))),
        media("Pointer Type", ("pointer", ("none", "coarse", "fine"))),
        raw_field("Max Touch Points", HW, "maxTouchPoints"),
        raw_field("OS/CPU String", NAV, "oscpu"),
        raw_field("CPU Count", HW, "hardwareConcurrency"),
        raw_field("Intl.locale", INTL, "locale"),
        raw_field("Timezone Offset", INTL, "timezoneOffsetNow"),
        raw_field("Timezone Name", INTL, "timeZone"),
        header("Accept-Language", "accept-language"),
        raw_field("Platform", NAV, "platform"),
        raw_field("Cookies Enabled", NAV, "cookieEnabled"),
        raw_field("Do Not Track", NAV, "doNotTrack"),
        raw_field("Global Privacy Control", NAV, "globalPrivacyControl"),
        media("Use Document Colors", ("forced-colors", ("active", "none")),
              note="approximation: the Firefox preference shows through forced-colors"),
        media("Color Scheme", ("prefers-color-scheme", ("light", "dark"))),
        media("Inverted Colors", ("inverted-colors", ("inverted", "none"))),
        raw_field("Monochrome", MQ, "monochrome"),
        media("Prefers Reduced Motion", ("prefers-reduced-motion", ("reduce", "no-preference"))),
        *_COMMON_SCREEN,
        raw_field("Screen Orientation", SCREEN, "orientationType"),
        raw_field("Pixel Depth", SCREEN, "pixelDepth"),
        raw_field("Pixel Ratio", SCREEN, "devicePixelRatio"),
        raw_field("Storage Quota", STORAGE, "quota"),
        raw_field("User Agent", NAV, "userAgent"),
        fields("WebGL Renderer", WEBGL, "renderer", "unmaskedRenderer"),
        fields("WebGL Vendor", WEBGL, "vendor", "unmaskedVendor"),
        webgpu_field("WebGPU Fallback Adapter", "isFallbackAdapter"),
        *(webgpu_limit(label, limit) for label, limit in WEBGPU_LIMITS
          if label in SIGNIFYD_WEBGPU_LIMITS),
        webgpu_field("WebGPU Missing Features", "features"),
    )  # fmt: skip
    omitted = (
        Omitted(
            ("Software-Rendered Canvas Image 1", "Software-Rendered Canvas Image 2",
             "Software-Rendered FPJS Canvas Image 2"),
            "Firefox telemetry re-rendered scenes with its software backend; a page cannot pick "
            "the backend",
        ),
        Omitted(
            tuple(f"Allowlisted Probed Fonts (Variant {v})" for v in "FGHI"),
            "subsets of the probed fonts under Firefox's font allowlist",
        ),
        Omitted(("WebGL Vendor Raw",), "Firefox-internal unsanitized string"),
    )  # fmt: skip


class AkamaiModel(MeasurementSetModel):
    id = "akamai-bot-manager-model-v1"
    target = Target(
        service="Akamai Bot Manager (measurement-set model)",
        version="CCS 2026 model, 16 measurements",
        license=None,
        source="https://fingerprinting.study/appendix.html",
        homepage="https://www.akamai.com",
    )
    source = CCS26
    published = AKAMAI_PUBLISHED
    measurements = (
        header("Accept-Language", "accept-language"),
        variant_hash("FPJS Canvas Image 1", "fpjs-text"),
        fields("Available Res.", SCREEN, "availWidth", "availHeight"),
        raw_field("Timezone Offset", INTL, "timezoneOffsetNow"),
        raw_field("CPU Count", HW, "hardwareConcurrency"),
        raw_field("User Agent", NAV, "userAgent"),
        raw_field("Max Touch Points", HW, "maxTouchPoints"),
        raw_field("Do Not Track", NAV, "doNotTrack"),
        variant_hash("FPJS Canvas Image 2", "fpjs-geometry"),
        fields("Screen Res.", SCREEN, "width", "height"),
        raw_field("Cookies Enabled", NAV, "cookieEnabled"),
        raw_field("navigator.languages", NAV, "languages"),
        raw_field("Color Depth", SCREEN, "colorDepth"),
        raw_field("Platform", NAV, "platform"),
        raw_field("OS/CPU String", NAV, "oscpu"),
        raw_field("Pixel Depth", SCREEN, "pixelDepth"),
    )


class HumanSecurityModel(MeasurementSetModel):
    id = "human-security-model-v1"
    target = Target(
        service="HUMAN Security (measurement-set model)",
        version="WWW 2026 Figure 3",
        license=None,
        source="https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf",
        homepage="https://www.humansecurity.com",
    )
    source = WWW26
    published = HUMAN_SECURITY_PUBLISHED
    measurements = (
        fields("WebGL strings", WEBGL, "vendor", "renderer", "unmaskedVendor", "unmaskedRenderer",
               "shadingLanguageVersion", "version",
               covers=tuple(f"WebGLRenderingContext: {a}" for a in (
                   "vendor", "renderer", "UNMASKED_VENDOR", "UNMASKED_RENDERER",
                   "SHADING_LANGUAGE_VERSION", "VERSION"))),
        raw_field("WebGL SupportedExtensions", WEBGL, "extensions",
                  covers=("WebGLRenderingContext: SupportedExtensions",)),
        raw_field("WebGL parameters", WEBGL, "parameters",
                  covers=("WebGLRenderingContext: parameters",
                          "Other (hashed): list of WebGL context parameters")),
        fields("Navigator", NAV, "userAgent", "language", "languages", "cpuClass", "platform",
               covers=tuple(f"Navigator: {a}" for a in (
                   "userAgent", "language", "languages", "cpuClass", "platform"))),
        raw_field("Navigator plugins and mimeTypes", NAV, "plugins",
                  covers=("Navigator: plugins", "Navigator: mimeTypes")),
        fields("Screen", SCREEN, "width", "availWidth", "height", "availHeight", "devicePixelRatio",
               covers=("Screen: width", "Screen: availWidth", "Screen: height",
                       "Screen: availHeight", "Window: devicePixelRatio")),
        raw_field("Window storage APIs", STORAGE, "apis",
                  covers=("Window: indexedDB", "Window: openDatabase", "Window: localStorage")),
        raw_field("AudioContext.getChannelData", AUDIO, "pcmSha256",
                  note="graph not public; the FingerprintJS-compatible buffer",
                  covers=("Other (hashed): AudioContext.getChannelData",)),
        raw_field("Canvas readouts", CANVAS, "variants", note="scenes not public; all variants",
                  covers=("Other (hashed): 4 canvas readouts via toDataURL",)),
    )  # fmt: skip
    omitted = (Omitted(("Other: Date.now()",), "a timestamp, not a property of the browser"),)


class SiftScienceModel(MeasurementSetModel):
    id = "sift-science-model-v1"
    target = Target(
        service="Sift Science (measurement-set model)",
        version="WWW 2026 Figure 3",
        license=None,
        source="https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf",
        homepage="https://sift.com",
    )
    source = WWW26
    published = SIFT_SCIENCE_PUBLISHED
    measurements = (
        fields("Screen", SCREEN, "height", "width", "colorDepth",
               covers=("Screen: height", "Screen: width", "Screen: colorDepth")),
        fields("Navigator", NAV, "userAgent", "productSub", "vendor", "vendorSub", "language",
               "cpuClass",
               covers=("Navigator: userAgent", "Navigator: productSub", "Navigator: vendor",
                       "Navigator: vendorSub", "Other: language", "Capabilities: cpuClass")),
        raw_field("hardwareConcurrency", HW, "hardwareConcurrency",
                  covers=("Navigator: hardwareConcurrency",)),
        raw_field("javaEnabled", NAV, "javaEnabled", covers=("Capabilities: javaEnabled",)),
        raw_field("Storage capabilities", STORAGE, "apis",
                  covers=("Capabilities: sessionStorage", "Capabilities: localStorage",
                          "Capabilities: indexedDB", "Capabilities: openDB")),
        raw_field("Use of adblocker", ADBLOCK, covers=("Capabilities: use of adblocker",)),
        fields("Time zone offsets", INTL, "timezoneOffsetJanuary", "timezoneOffsetJuly",
               "timezoneOffsetNow", covers=("Other: timezoneOffset", "Other: dstOffset")),
        raw_field("maxTouchPoints", HW, "maxTouchPoints", covers=("Other: maxTouchPoints",)),
        raw_field("webGL extensions", WEBGL, "extensions", covers=("Other: webGL extensions",)),
        raw_field("webGL context parameters", WEBGL, "parameters",
                  covers=("Other: webGL context parameters",)),
        Measurement("MIME types", (Requirement(NAV, ("plugins",)),), _mime_types,
                    covers=("Other: number of MIME types", "Other (hashed): list of MIME types")),
        raw_field("Plugins", NAV, "plugins",
                  covers=("Other: number of plugins", "Other (hashed): plugin properties")),
        raw_field("Canvas readouts", CANVAS, "variants", note="scenes not public; all variants",
                  covers=(
                      "Other (hashed): 3 canvas readouts via toDataURL and canvas properties",)),
    )  # fmt: skip
    omitted = (
        Omitted(
            tuple(f"Consistency checks: {c}" for c in (
                "tamperedLanguage", "tamperedResolution", "tamperedOS", "tamperedBrowser")),
            "derived from other measured attributes; they add no information to an exact hash",
        ),
        Omitted(("Other: character set",), "document.characterSet is a property of the page, not "
                "the browser"),
    )  # fmt: skip


VENDOR_MODELS: tuple[MeasurementSetModel, ...] = (
    FingerprintProModel(),
    SignifydModel(),
    AkamaiModel(),
    HumanSecurityModel(),
    SiftScienceModel(),
)
