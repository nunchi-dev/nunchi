"""JavaScript regular expressions in the ports, checked against V8.

Each expected value is what Node 24 printed running the library's own code: ThumbmarkJS 1.13.0's
``parseBrowserFromUA`` and ``isMobileUserAgent`` (``src/components/system/browser.ts``), its
``getWebRTC`` (``src/components/webrtc/index.ts``, with ``RTCPeerConnection`` stubbed to return
the recorded Chromium offer with one line changed), and FingerprintJS 5.3.0's
``/\\bfrom\\b.*\\binsecure\\b/i`` and ``/android/i``. Python's ``\\s`` and ``.`` match other
characters than JavaScript's, and JavaScript's ``/i`` and ``\\b`` without the ``u`` flag see
ASCII letters only.
"""

from __future__ import annotations

import copy
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from nunchi_analysis.adapters.evidence import RawEvidence, Reader
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.fpjs_engine import Engine
from nunchi_analysis.adapters.jsvalue import JsError
from nunchi_analysis.adapters.thumbmark import (
    ThumbmarkJS,
    browser_from_user_agent,
    is_mobile_user_agent,
)

GOLDEN = Path(__file__).parent / "fixtures" / "golden"

CR, LS, NBSP, BOM, IS4 = chr(0x0D), chr(0x2028), chr(0xA0), chr(0xFEFF), chr(0x1C)
"""CR and LINE SEPARATOR end a line for JavaScript's ``.``; NO-BREAK SPACE and the BOM are
JavaScript whitespace; INFORMATION SEPARATOR FOUR is whitespace to Python only."""
KELVIN, DOTLESS_I, DOTTED_I, LONG_S = chr(0x212A), chr(0x131), chr(0x130), chr(0x17F)
"""Letters Python's case folding matches to k, i, i and s; JavaScript's without ``u`` does not."""


# -- ThumbmarkJS getBrowser / isMobileUserAgent ----------------------------------------------------

MAC = "Mozilla/5.0 (Macintosh) Version/16.0"
# (id, user agent, (name, version) from parseBrowserFromUA, isMobileUserAgent), as V8 computed them
USER_AGENTS = [
    ("safari", MAC + " Safari/605.1.15", ("Safari", "16.0"), False),
    ("safari-line-separator", MAC + LS + " Safari/605.1.15", ("Safari", "605.1.15"), False),
    ("safari-carriage-return", MAC + CR + " Safari/605.1.15", ("Safari", "605.1.15"), False),
    ("opera-no-break-space", "Opera" + NBSP + "12.16", ("Opera", "12.16"), False),
    ("opera-bom", "Opera" + BOM + "9.80", ("Opera", "9.80"), False),
    ("opera-information-separator", "Opera" + IS4 + "9.80", ("unknown", "unknown"), False),
    ("msie", "Mozilla/4.0 (compatible; MSIE 10.0)", ("MSIE", "10.0"), False),
    (
        "msie-line-separator",
        "Mozilla/4.0 (compatible; MSIE" + LS + " 10.0)",
        ("Mozilla", "4.0"),
        False,
    ),
    ("kelvin-blackberry", "Mozilla/5.0 (Blac" + KELVIN + "Berry 9900)", ("Mozilla", "5.0"), False),
    (
        "dotless-android",
        "Mozilla/5.0 (Linux; Andro" + DOTLESS_I + "d 14)",
        ("Mozilla", "5.0"),
        False,
    ),
    ("dotted-ipad", "Mozilla/5.0 (" + DOTTED_I + "Pad; Mobile)", ("Mozilla", "5.0"), True),
    ("long-s-phone", "Mozilla/5.0 (Window" + LONG_S + " Phone 10.0)", ("Mozilla", "5.0"), False),
]


@pytest.mark.parametrize(
    ("ua", "browser", "mobile"), [c[1:] for c in USER_AGENTS], ids=[c[0] for c in USER_AGENTS]
)
def test_thumbmark_reads_a_user_agent_as_v8_does(
    ua: str, browser: tuple[str, str], mobile: bool
) -> None:
    assert browser_from_user_agent(ua) == {"name": browser[0], "version": browser[1]}
    assert is_mobile_user_agent(ua) is mobile


# -- ThumbmarkJS getWebRTC -------------------------------------------------------------------------


def _chromium() -> RawEvidence:
    return RawEvidence.from_directory(GOLDEN / "chromium")


def _append_to_line(prefix: str, extra: str) -> Callable[[str], str]:
    """An edit of the offer: ``extra`` at the end of the first line starting with ``prefix``."""

    def edit(sdp: str) -> str:
        end = sdp.index(CR + "\n", sdp.index(prefix))
        return sdp[:end] + extra + sdp[end:]

    return edit


def _replace(old: str, new: str) -> Callable[[str], str]:
    return lambda sdp: sdp.replace(old, new, 1)


def _webrtc(edit: Callable[[str], str]) -> tuple[Any, set[tuple[str, str, str | None]]]:
    """ThumbmarkJS's ``webrtc`` value and the gaps, on the Chromium offer changed by ``edit``."""
    evidence = _chromium()
    raw = copy.deepcopy(evidence.signals["media.sdp"].raw)
    offer = next(o for o in raw["offers"] if o["name"] == "datachannel-av")
    offer["sdp"] = edit(offer["sdp"])
    result = ThumbmarkJS().compute(evidence.replace(raw={"media.sdp": raw}))
    return result.components.get("webrtc"), {(m.signal, m.reason, m.field) for m in result.missing}


AUDIO = (8, "85f0a52aa9c1d7b03460cd76ea36d922")
VIDEO = (34, "85646fe0c81c33bc0d76610446f619d7")
EXTENSIONS = "84c8cd8c79828547f1b35b1c512313e6"
RECORDED = "10e275dffd7e8f9a6b966f0348730654"
# (id, edit of the recorded offer, (audio, video, extensionsHash, hash) as V8 computed them). The
# m=audio line is "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126"; rtpmap:96 is VP8/90000
# and rtpmap:111 opus/48000/2.
SDP_CASES = [
    ("recorded", lambda sdp: sdp, (AUDIO, VIDEO, EXTENSIONS, RECORDED)),
    # [^\n\r]+ takes a LINE SEPARATOR into the extension and the descriptor list
    (
        "extension-line-separator",
        _append_to_line("a=extmap:", LS + "x"),
        (AUDIO, VIDEO, "80a88922bb772527598cf920de789cfa", "efbc4a3c482fa67c73cdaaa1a534abca"),
    ),
    (
        "descriptor-line-separator",
        _append_to_line("m=audio ", LS + "9"),
        (
            (7, "aa512149c066bc3a7f8d6052bd3dc207"),
            VIDEO,
            EXTENSIONS,
            "8581c74867686e2f2e02ff6a0dbab484",
        ),
    ),
    # [^\s]+ stops at JavaScript whitespace (the BOM), not Python's (U+001C)
    (
        "port-information-separator",
        _replace("m=audio 9 ", "m=audio 9" + IS4 + " "),
        (AUDIO, VIDEO, EXTENSIONS, RECORDED),
    ),
    (
        "port-bom",
        _replace("m=audio 9 ", "m=audio 9" + BOM + " "),
        (
            (0, "ee1da132c449b100c449b100c449b100"),
            VIDEO,
            EXTENSIONS,
            "bb026f60cebb6a9bcfe131c596c8abfc",
        ),
    ),
    # +parts[1] and +parts[2] are Number(): "90000" + U+001C is NaN, "2" + BOM is 2
    (
        "clock-rate-information-separator",
        _append_to_line("a=rtpmap:96 ", IS4),
        (
            AUDIO,
            (34, "666db10854f0ab08ccb637317ac46d9d"),
            EXTENSIONS,
            "bf63c1ddce82f161501ffd9c395cf91f",
        ),
    ),
    ("channels-bom", _append_to_line("a=rtpmap:111 ", BOM), (AUDIO, VIDEO, EXTENSIONS, RECORDED)),
]


@pytest.mark.parametrize(
    ("edit", "expected"), [c[1:] for c in SDP_CASES], ids=[c[0] for c in SDP_CASES]
)
def test_thumbmark_reads_an_offer_as_v8_does(
    edit: Callable[[str], str], expected: tuple[Any, Any, str, str]
) -> None:
    (audio_count, audio_hash), (video_count, video_hash), extensions, digest = expected
    value, gaps = _webrtc(edit)
    assert gaps == set()
    assert value == {
        "details": {
            "supported": True,
            "audio": {"count": audio_count, "hash": audio_hash},
            "video": {"count": video_count, "hash": video_hash},
            "extensionsHash": extensions,
            "candidateType": "host",
        },
        "hash": digest,
    }


@pytest.mark.parametrize("descriptor", ["(", "1.1", "[0-9]", "a|b", "x{2}", "\\d", "$"])
def test_a_descriptor_that_reads_as_a_pattern_is_a_gap(descriptor: str) -> None:
    # The library puts each descriptor into new RegExp(...). V8 throws on "(" and the result then
    # carries V8's own message ("WebRTC offer failed: Invalid regular expression: ..."); "1.1" is
    # a pattern that also matches rtpmap:111 and adds a codec. Neither is reproduced: a gap, and
    # no crash (a Python re.error used to escape compute).
    value, gaps = _webrtc(_append_to_line("m=audio ", " " + descriptor))
    assert value is None
    assert gaps == {("media.sdp", "malformed", "offers[datachannel-av].sdp")}


# -- FingerprintJS ---------------------------------------------------------------------------------

PAY = "Trying to start an Apple Pay session from an"
# (id, InvalidAccessError message, whether V8's /\bfrom\b.*\binsecure\b/i matches it)
INSECURE_MESSAGES = [
    ("insecure", PAY + " insecure document.", True),
    ("carriage-return", PAY + CR + "insecure document.", False),
    ("line-separator", PAY + LS + "insecure document.", False),
    ("dotless-i", PAY + " " + DOTLESS_I + "nsecure document.", False),
    ("long-s", PAY + " in" + LONG_S + "ecure document.", False),
    ("letter-before-from", chr(0xE9) + "from an insecure document.", True),
]


@pytest.mark.parametrize(
    ("message", "insecure"),
    [c[1:] for c in INSECURE_MESSAGES],
    ids=[c[0] for c in INSECURE_MESSAGES],
)
def test_fingerprintjs_tells_an_insecure_context_as_v8_does(message: str, insecure: bool) -> None:
    evidence = _chromium()
    raw = copy.deepcopy(evidence.signals["env.auth-payment"].raw)
    error = {"name": "InvalidAccessError", "message": message}
    raw["applePay"].update(canMakePaymentsIsFunction=True, canMakePaymentsError=error)
    result = FingerprintJS().compute(evidence.replace(raw={"env.auth-payment": raw}))
    assert result.components["applePay"] == (-2 if insecure else JsError(error["name"], message))


# (id, navigator.appVersion, whether V8's /android/i matches it)
APP_VERSIONS = [
    ("android", "5.0 (Android 14)", True),
    ("dotless-i", "5.0 (Andro" + DOTLESS_I + "d 14)", False),
    ("dotted-i", "5.0 (ANDRO" + DOTTED_I + "D 14)", False),
]


@pytest.mark.parametrize(
    ("app_version", "android"), [c[1:] for c in APP_VERSIONS], ids=[c[0] for c in APP_VERSIONS]
)
def test_fingerprintjs_tells_gecko_on_android_as_v8_does(app_version: str, android: bool) -> None:
    # Gecko counts as Android with two of: onorientationchange, orientation, /android/i.
    evidence = RawEvidence.from_directory(GOLDEN / "firefox")
    api = copy.deepcopy(evidence.signals["env.api-surface"].raw)
    api["probes"]["in:window.orientation"] = True
    navigator = copy.deepcopy(evidence.signals["env.navigator"].raw)
    navigator["appVersion"] = app_version
    engine = Engine(
        Reader(evidence.replace(raw={"env.api-surface": api, "env.navigator": navigator}))
    )
    assert engine.is_gecko() and not engine.p("in:window.onorientationchange")
    assert engine.is_android() is android
