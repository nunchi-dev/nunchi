"""Synthetic raw records for signals the reference collector does not produce (B and C tests).

The values are invented lab data in the proposed raw shapes; they describe no real visitor.
"""

from __future__ import annotations

from typing import Any

from nunchi_analysis.adapters.evidence import RawEvidence, SignalRecord

SYNTHETIC_RAW: dict[str, Any] = {
    "css.system-colors": {
        "colors": {"AccentColor": "rgb(0, 117, 255)", "Canvas": "rgb(255, 255, 255)"}
    },
    "css.system-fonts": {  # W1's C3 shape (nunchi-dev/nunchi#34)
        "keywords": [
            {
                "keyword": keyword,
                "family": "system-ui",
                "size": size,
                "weight": "400",
                "style": "normal",
                "width": width,
                "height": 17,
            }
            for keyword, size, width in (
                ("caption", "13.3333px", 201.46875),
                ("icon", "13.3333px", 201.46875),
                ("menu", "13.3333px", 201.46875),
                ("message-box", "13.3333px", 201.46875),
                ("small-caption", "13.3333px", 201.46875),
                ("status-bar", "12px", 181.3125),
            )
        ],
        "families": [
            {"family": "system-ui", "width": 483.515625, "height": 42},
            {"family": "serif", "width": 465.84375, "height": 37},
        ],
        "probeBox": {"width": 1000, "height": 100},
        "framed": False,
        "skippedFonts": [],
    },
    "render.mathml": {"widths": {"fraction": 21.5, "root": 30.25}},
    "media.video-codecs": {
        "decoding": {"video/webm; codecs=vp9": {"supported": True, "smooth": True}}
    },
    "render.domrect-svg": {"elementRects": [[8, 8, 120.5, 18]], "svgTextLength": 211.796875},
    "render.webgpu": {  # W2's R8 shape: one entry per params.adapterRequests label
        "preferredCanvasFormat": "bgra8unorm",
        "wgslLanguageFeatures": ["packed_4x8_integer_dot_product", "pointer_composite_access"],
        "powerPreferenceProbed": False,
        "adapters": [
            {
                "request": "default",
                "info": {
                    "vendor": "lab-vendor",
                    "architecture": "lab-architecture",
                    "device": "",
                    "description": "",
                    "subgroupMinSize": 4,
                    "subgroupMaxSize": 128,
                },
                "isFallbackAdapter": False,
                "features": ["depth-clip-control", "texture-compression-bc"],
                "limits": {
                    "maxBindGroups": 4,
                    "maxBindGroupsPlusVertexBuffers": 24,
                    "maxBindingsPerBindGroup": 1000,
                    "maxBufferSize": 268435456,
                    "maxColorAttachmentBytesPerSample": 32,
                    "maxColorAttachments": 8,
                    "maxComputeInvocationsPerWorkgroup": 256,
                    "maxComputeWorkgroupSizeX": 256,
                    "maxComputeWorkgroupSizeY": 256,
                    "maxComputeWorkgroupSizeZ": 64,
                    "maxComputeWorkgroupsPerDimension": 65535,
                    "maxComputeWorkgroupStorageSize": 16384,
                    "maxDynamicStorageBuffersPerPipelineLayout": 4,
                    "maxDynamicUniformBuffersPerPipelineLayout": 8,
                    "maxInterStageShaderVariables": 16,
                    "maxSampledTexturesPerShaderStage": 16,
                    "maxSamplersPerShaderStage": 16,
                    "maxStorageBufferBindingSize": 134217728,
                    "maxStorageBuffersPerShaderStage": 8,
                    "maxStorageTexturesPerShaderStage": 4,
                    "maxTextureArrayLayers": 256,
                    "maxTextureDimension1D": 8192,
                    "maxTextureDimension2D": 8192,
                    "maxTextureDimension3D": 2048,
                    "maxUniformBufferBindingSize": 65536,
                    "maxUniformBuffersPerShaderStage": 12,
                    "maxVertexAttributes": 16,
                    "maxVertexBufferArrayStride": 2048,
                    "maxVertexBuffers": 8,
                    "minStorageBufferOffsetAlignment": 256,
                    "minUniformBufferOffsetAlignment": 256,
                },
                "error": None,
            }
        ],
        "computeBits": [
            3206431863,
            1062989226,
            1196547584,
            1066110745,
            1066216506,
            1060439283,
            1058262330,
            1050302669,
            1056831718,
            3029316408,
            1076836557,
            1066524487,
            1069547520,
            1095920442,
            1048576000,
            1058642330,
        ],
        "computeError": None,
    },
    "net.ip.intel": {"ip": "198.51.100.23"},
    "storage.persistence-audit": {"firstPartyId": "lab-visitor-0001"},
}
SYNTHETIC_HEADERS = {
    "headers": [
        ["host", "lab.nunchi.test"],
        ["accept", "text/html,application/xhtml+xml"],
        ["accept-language", "en-US,en;q=0.9"],
    ]
}


def complete(evidence: RawEvidence, *, private_mode: bool = False) -> RawEvidence:
    """Golden evidence plus synthetic records for every signal B and C models read."""
    signals = dict(evidence.signals)
    for signal_id, raw in SYNTHETIC_RAW.items():
        ctx = "server" if signal_id.startswith(("net.", "storage.")) else "window"
        signals[signal_id] = SignalRecord(id=signal_id, ok=True, raw=raw, ctx=ctx)
    signals["net.http.headers"] = SignalRecord(
        id="net.http.headers", ok=True, raw=SYNTHETIC_HEADERS, ctx="server"
    )
    privacy = dict(signals["env.privacy-traces"].raw, privateMode=private_mode)
    signals["env.privacy-traces"] = SignalRecord(id="env.privacy-traces", ok=True, raw=privacy)
    return RawEvidence(
        signals=signals,
        skipped=evidence.skipped,
        blobs=evidence.blobs,
        network=evidence.network,
        page=evidence.page,
    )


def with_raw(evidence: RawEvidence, signal_id: str, **changes: Any) -> RawEvidence:
    """A copy whose ``signal_id`` raw object has ``changes`` applied."""
    record = evidence.signals[signal_id]
    raw = dict(record.raw, **changes)
    signals = dict(evidence.signals)
    signals[signal_id] = SignalRecord(id=signal_id, ok=True, raw=raw, ctx=record.ctx)
    return RawEvidence(
        signals=signals,
        skipped=evidence.skipped,
        blobs=evidence.blobs,
        network=evidence.network,
        page=evidence.page,
    )
