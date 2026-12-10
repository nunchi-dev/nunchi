# Ports FingerprintJS 5.3.0, Copyright (c) 2025 FingerprintJS, Inc, under the MIT License; its
# text is in THIRD_PARTY_LICENSES.md next to this module.
"""FingerprintJS 5.3.0 browser-engine detection, recomputed from raw API-presence probes.

FingerprintJS decides many component values by engine (``isChromium() && isChromium86OrNewer()``
and so on). Those decisions are pure functions of API-presence checks, which the SDK records as
``env.api-surface`` probes (``in:window.BatteryManager``, ``css:height|1lh``, ...). Every function
here mirrors the FingerprintJS function of the same name and caches its result per computation.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Iterable
from typing import Any

from nunchi_analysis.adapters.base import Requirement
from nunchi_analysis.adapters.evidence import Reader
from nunchi_analysis.adapters.jsvalue import as_js_number, js_string, js_truthy

__all__ = ["PROBE_KEYS", "REQUIREMENTS", "Engine"]

_API = "env.api-surface"
_NAV = "env.navigator"
_SCREEN = "env.screen"

_ANDROID = re.compile("android", re.IGNORECASE | re.ASCII)
"""``/android/i``: without the u flag JavaScript folds ASCII letters only (Python's own folding
would also take the dotless and the dotted I for ``i``)."""

# Probe ids read by the engine checks (docs/proposals/W9-contract.md, env.api-surface).
PROBE_KEYS = (
    "in:window.MSCSSMatrix", "in:window.msSetImmediate", "in:window.msIndexedDB",
    "in:navigator.msMaxTouchPoints", "in:navigator.msPointerEnabled",
    "in:window.msWriteProfilerMark",
    "in:window.MSStream", "in:navigator.msLaunchUri", "in:navigator.msSaveBlob",
    "in:navigator.webkitPersistentStorage", "in:navigator.webkitTemporaryStorage",
    "in:window.webkitResolveLocalFileSystemURL", "in:window.BatteryManager",
    "in:window.webkitMediaStream", "in:window.webkitSpeechGrammar", "in:window.ApplePayError",
    "in:window.CSSPrimitiveValue", "in:window.Counter", "in:window.RGBColor",
    "in:window.WebKitMediaKeys", "in:window.safari", "in:window.ongestureend",
    "in:window.TouchEvent",
    "in:window.orientation", "in:HTMLElement.prototype.autocapitalize",
    "in:Document.prototype.pointerLockElement", "native:window.print", "str:window.browser",
    "in:navigator.buildID", "in:document.documentElement.style.MozAppearance",
    "in:window.onmozfullscreenchange", "in:window.mozInnerScreenX", "in:window.CSSMozDocumentRule",
    "in:window.CanvasCaptureMediaStream", "in:navigator.userActivation",
    "css:color|light-dark(#000, #fff)", "css:height|1lh", "in:navigator.globalPrivacyControl",
    "css:selector(::details-content)", "css:selector(::before::marker)",
    "css:selector(::after::marker)", "in:CompositionEvent.prototype.locale",
    "in:window.MediaSettingsRange", "in:window.RTCEncodedAudioFrame", "str:window.Intl",
    "str:window.Reflect", "in:Set.prototype.union", "in:window.Iterator",
    "in:URLPattern.prototype.hasRegExpGroups", "in:WebGLRenderingContext.prototype.RGB8",
    "in:Promise.try", "in:document.caretPositionFromPoint", "in:AudioContext.prototype.onerror",
    "css:ruby-align|space-around", "in:window.DOMRectList", "in:window.RTCPeerConnectionIceEvent",
    "in:window.SVGGeometryElement", "in:window.ontransitioncancel",
    "in:navigator.getStorageUpdates",
    "in:HTMLButtonElement.prototype.popover", "in:window.CSSCounterStyleRule",
    "css:font-size-adjust: ex-height 0.5", "css:text-transform: full-width",
    "in:window.MediaSource",
    "truthy:Element.prototype.webkitRequestFullscreen", "intl:collation:dict",
    "in:window.HTMLInputElement", "in:HTMLInputElement.prototype.capture",
    "in:window.NetworkInformation", "in:NetworkInformation.prototype.ontypechange",
    "in:newAudio.sinkId", "in:window.onorientationchange", "in:Audio.prototype.srLatency",
    "in:Audio.prototype.srChannelCount", "in:navigator.devicePosture", "in:visualViewport.segments",
    "in:Image.prototype.getTextInformation",
)  # fmt: skip

REQUIREMENTS = (
    Requirement(_API, ("probes",)),
    Requirement(_NAV, ("vendor", "platform", "appVersion")),
    Requirement(_SCREEN, ("width", "height"), when="iPad detection on mobile WebKit"),
)


def _count(values: Iterable[Any]) -> int:
    return sum(1 for value in values if js_truthy(value))


class Engine:
    """Lazily evaluated FingerprintJS engine checks for one reader."""

    def __init__(self, reader: Reader) -> None:
        self.r = reader

    # -- raw access ---------------------------------------------------------------------------

    def p(self, key: str) -> Any:
        """The value of one probe (``None`` when the probed interface does not exist)."""
        return self.r.get(_API, "probes", key)

    def _cached(self, name: str, compute: Callable[[], bool]) -> bool:
        key = f"fpjs-engine:{name}"
        if key not in self.r.cache:
            self.r.cache[key] = compute()
        return self.r.cache[key]

    def _vendor(self) -> str:
        return self.r.get(_NAV, "vendor")

    # -- FingerprintJS checks -----------------------------------------------------------------

    def is_trident(self) -> bool:
        return self._cached("trident", lambda: _count(self.p(k) for k in (
            "in:window.MSCSSMatrix", "in:window.msSetImmediate", "in:window.msIndexedDB",
            "in:navigator.msMaxTouchPoints", "in:navigator.msPointerEnabled",
        )) >= 4)  # fmt: skip

    def is_edge_html(self) -> bool:
        return self._cached("edgehtml", lambda: _count(self.p(k) for k in (
            "in:window.msWriteProfilerMark", "in:window.MSStream", "in:navigator.msLaunchUri",
            "in:navigator.msSaveBlob",
        )) >= 3 and not self.is_trident())  # fmt: skip

    def is_chromium(self) -> bool:
        return self._cached("chromium", lambda: _count([
            self.p("in:navigator.webkitPersistentStorage"),
            self.p("in:navigator.webkitTemporaryStorage"),
            self._vendor().startswith("Google"),
            self.p("in:window.webkitResolveLocalFileSystemURL"),
            self.p("in:window.BatteryManager"),
            self.p("in:window.webkitMediaStream"),
            self.p("in:window.webkitSpeechGrammar"),
        ]) >= 5)  # fmt: skip

    def is_webkit(self) -> bool:
        return self._cached("webkit", lambda: _count([
            self.p("in:window.ApplePayError"),
            self.p("in:window.CSSPrimitiveValue"),
            self.p("in:window.Counter"),
            self._vendor().startswith("Apple"),
            self.p("in:window.RGBColor"),
            self.p("in:window.WebKitMediaKeys"),
        ]) >= 4)  # fmt: skip

    def is_desktop_webkit(self) -> bool:
        def compute() -> bool:
            autocapitalize = self.p("in:HTMLElement.prototype.autocapitalize")
            return _count([
                self.p("in:window.safari"),
                not self.p("in:window.ongestureend"),
                not self.p("in:window.TouchEvent"),
                not self.p("in:window.orientation"),
                autocapitalize is not None and not autocapitalize,
                self.p("in:Document.prototype.pointerLockElement"),
            ]) >= 4  # fmt: skip

        return self._cached("desktop-webkit", compute)

    def is_safari_webkit(self) -> bool:
        def compute() -> bool:
            native_print = self.p("native:window.print")
            namespace = self.p("str:window.browser") == "[object WebPageNamespace]"
            return bool(native_print and namespace)

        return self._cached("safari-webkit", compute)

    def is_gecko(self) -> bool:
        return self._cached("gecko", lambda: _count(self.p(k) for k in (
            "in:navigator.buildID", "in:document.documentElement.style.MozAppearance",
            "in:window.onmozfullscreenchange", "in:window.mozInnerScreenX",
            "in:window.CSSMozDocumentRule", "in:window.CanvasCaptureMediaStream",
        )) >= 4)  # fmt: skip

    def is_gecko_120_or_newer(self) -> bool:
        return self._cached("gecko120", lambda: _count(self.p(k) for k in (
            "in:navigator.userActivation", "css:color|light-dark(#000, #fff)", "css:height|1lh",
            "in:navigator.globalPrivacyControl",
        )) >= 3)  # fmt: skip

    def is_gecko_143_or_newer(self) -> bool:
        return self._cached("gecko143", lambda: _count([
            self.p("css:selector(::details-content)"),
            self.p("css:selector(::before::marker)"),
            self.p("css:selector(::after::marker)"),
            not self.p("in:CompositionEvent.prototype.locale"),
        ]) >= 3)  # fmt: skip

    def is_chromium_86_or_newer(self) -> bool:
        return self._cached("chromium86", lambda: _count([
            not self.p("in:window.MediaSettingsRange"),
            self.p("in:window.RTCEncodedAudioFrame"),
            self.p("str:window.Intl") == "[object Intl]",
            self.p("str:window.Reflect") == "[object Reflect]",
        ]) >= 3)  # fmt: skip

    def is_chromium_122_or_newer(self) -> bool:
        return self._cached("chromium122", lambda: _count(self.p(k) for k in (
            "in:Set.prototype.union", "in:window.Iterator",
            "in:URLPattern.prototype.hasRegExpGroups", "in:WebGLRenderingContext.prototype.RGB8",
        )) >= 3)  # fmt: skip

    def is_chromium_128_or_newer(self) -> bool:
        return self._cached("chromium128", lambda: _count(self.p(k) for k in (
            "in:Promise.try", "in:document.caretPositionFromPoint",
            "in:AudioContext.prototype.onerror", "css:ruby-align|space-around",
        )) >= 3)  # fmt: skip

    def is_webkit_606_or_newer(self) -> bool:
        return self._cached("webkit606", lambda: _count(self.p(k) for k in (
            "in:window.DOMRectList", "in:window.RTCPeerConnectionIceEvent",
            "in:window.SVGGeometryElement", "in:window.ontransitioncancel",
        )) >= 3)  # fmt: skip

    def is_webkit_616_or_newer(self) -> bool:
        return self._cached("webkit616", lambda: _count([
            not self.p("in:navigator.getStorageUpdates"),
            self.p("in:HTMLButtonElement.prototype.popover"),
            self.p("in:window.CSSCounterStyleRule"),
            self.p("css:font-size-adjust: ex-height 0.5"),
            self.p("css:text-transform: full-width"),
        ]) >= 4)  # fmt: skip

    def is_ipad(self) -> bool:
        def compute() -> bool:
            if self.r.get(_NAV, "platform") == "iPad":
                return True
            width = as_js_number(self.r.get(_SCREEN, "width"))
            height = as_js_number(self.r.get(_SCREEN, "height"))
            ratio = _js_divide(width, height)
            return _count([
                self.p("in:window.MediaSource"),
                self.p("truthy:Element.prototype.webkitRequestFullscreen"),
                0.65 < ratio < 1.53,
            ]) >= 2  # fmt: skip

        return self._cached("ipad", compute)

    def is_android(self) -> bool:
        def compute() -> bool:
            if self.is_chromium():
                return _count([
                    self.p("intl:collation:dict"),
                    self.p("in:window.HTMLInputElement")
                    and self.p("in:HTMLInputElement.prototype.capture"),
                    self.p("in:window.NetworkInformation")
                    and self.p("in:NetworkInformation.prototype.ontypechange"),
                    not self.p("in:newAudio.sinkId"),
                ]) >= 2  # fmt: skip
            if self.is_gecko():
                # String() here, before the probes are read: a value it refuses is blamed on
                # this field. The regex tests "undefined" for an absent appVersion.
                app_version = js_string(self.r.get(_NAV, "appVersion"))
                return _count([
                    self.p("in:window.onorientationchange"),
                    self.p("in:window.orientation"),
                    _ANDROID.search(app_version) is not None,
                ]) >= 2  # fmt: skip
            return False

        return self._cached("android", compute)

    def is_samsung_internet(self) -> bool:
        return self._cached("samsung", lambda: _count(self.p(k) for k in (
            "in:Audio.prototype.srLatency", "in:Audio.prototype.srChannelCount",
            "in:navigator.devicePosture", "in:visualViewport.segments",
            "in:Image.prototype.getTextInformation",
        )) >= 3)  # fmt: skip

    # -- composite conditions used by several sources ------------------------------------------

    def is_safari_17_or_newer(self) -> bool:
        return self.is_webkit() and self.is_webkit_616_or_newer() and self.is_safari_webkit()

    def is_firefox_120_or_newer(self) -> bool:
        return self.is_gecko() and self.is_gecko_120_or_newer()

    def is_firefox_143_or_newer(self) -> bool:
        return self.is_gecko() and self.is_gecko_143_or_newer()


def _js_divide(a: float, b: float) -> float:
    if b == 0:
        if a == 0 or math.isnan(a):
            return math.nan
        return math.copysign(math.inf, a) * math.copysign(1.0, b)
    return a / b
