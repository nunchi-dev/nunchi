"""Deterministic user-agent parsing (``ua-parse-v1``).

Only what analysis needs: browser family and version, rendering engine, operating-system family
and version, form factor and headless markers. Unknown parts are ``None``; the parser never
guesses from absent tokens. Order of checks matters: Chromium derivatives carry ``Chrome/`` and
``Safari/`` tokens, and every iOS browser is WebKit. Only the first :data:`UA_PARSE_CHARS`
characters are read, as if the user agent ended there.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Final

from nunchi_analysis.normalize.values import split_version

__all__ = ["UA_PARSE", "UA_PARSE_CHARS", "UserAgent", "parse_user_agent"]

UA_PARSE: Final = "ua-parse-v1"
UA_PARSE_CHARS: Final = 8192
"""How much of a user agent the parser reads. Browsers send a few hundred characters, and common
web servers refuse a request-header line over 8 KiB. A longer string comes from a client that
writes its own payload, which may hold one of 16 MiB; read in full, it would cost every browser
pattern below a scan of the whole string (about 20 ns a character, since a pattern that starts
with a word boundary gets no literal prefix scan) each time a rule parses it."""

# (browser family, token regex) in priority order; the first match wins.
_BROWSERS: Final = (
    ("edge", re.compile(r"\b(?:Edg|EdgA|EdgiOS)/(\d+(?:\.\d+)*)")),
    ("opera", re.compile(r"\b(?:OPR|OPT|OPiOS)/(\d+(?:\.\d+)*)")),
    ("samsung", re.compile(r"\bSamsungBrowser/(\d+(?:\.\d+)*)")),
    ("whale", re.compile(r"\bWhale/(\d+(?:\.\d+)*)")),
    ("yandex", re.compile(r"\bYaBrowser/(\d+(?:\.\d+)*)")),
    ("vivaldi", re.compile(r"\bVivaldi/(\d+(?:\.\d+)*)")),
    ("firefox", re.compile(r"\b(?:Firefox|FxiOS)/(\d+(?:\.\d+)*)")),
    ("chrome", re.compile(r"\b(?:HeadlessChrome|Chrome|CriOS)/(\d+(?:\.\d+)*)")),
    ("safari", re.compile(r"\bVersion/(\d+(?:\.\d+)*)(?:\s+Mobile/\S+)?\s+Safari/")),
)
_APPLE_MOBILE: Final = frozenset({"ios", "ipados"})
_IOS_ONLY: Final = re.compile(r"\b(?:CriOS|EdgiOS|FxiOS|OPiOS)/")
"""Product tokens only the iOS and iPadOS builds of a browser send. Those builds run on WebKit and
Apple's network stack whatever the platform token says: asked for the desktop site, Chrome for
iOS sends Desktop Safari's Macintosh string with ``CriOS/<major>`` added."""
_CHROMIUM_FAMILY: Final = frozenset(
    {"chrome", "edge", "opera", "samsung", "whale", "yandex", "vivaldi"}
)

_WINDOWS: Final = re.compile(r"Windows NT (\d+\.\d+)")
_MAC: Final = re.compile(r"Mac OS X (\d+[._]\d+(?:[._]\d+)?)")
_IOS: Final = re.compile(r"(?:iPhone|CPU) OS (\d+[._]\d+(?:[._]\d+)?)")
_ANDROID: Final = re.compile(r"Android(?:\s+(\d+(?:\.\d+)*))?")
_CROS: Final = re.compile(r"CrOS \S+ (\d+(?:\.\d+)*)")


@dataclass(frozen=True, slots=True)
class UserAgent:
    """Parsed user agent. ``browser_major`` is ``None`` when no version token was found.

    ``os`` is one of the env-spec OS families ``windows macos linux android ios ipados chromeos``
    or ``None``; ``engine`` is ``blink``, ``gecko``, ``webkit`` or ``None``. ``os`` is what the
    platform token claims: an iOS browser asked for the desktop site says ``macos``, while its
    iOS-only product token (``CriOS/``, ``EdgiOS/``, ``FxiOS/``, ``OPiOS/``) still gives the
    engine ``webkit``.
    """

    browser: str | None
    browser_version: str | None
    engine: str | None
    os: str | None
    os_version: str | None
    mobile: bool
    headless: bool

    @property
    def browser_major(self) -> int | None:
        """The major version, or ``None`` when it is not one to six ASCII digits."""
        return split_version(self.browser_version)[0]

    @property
    def chromium(self) -> bool:
        """Built on Chromium (Blink), including Chrome on iOS only by brand, not by engine."""
        return self.browser in _CHROMIUM_FAMILY and self.engine == "blink"

    def as_dict(self) -> dict[str, object]:
        return {
            "browser": self.browser,
            "browserMajor": self.browser_major,
            "browserVersion": self.browser_version,
            "engine": self.engine,
            "headless": self.headless,
            "mobile": self.mobile,
            "os": self.os,
            "osVersion": self.os_version,
        }


def _os(ua: str) -> tuple[str | None, str | None]:
    if match := _WINDOWS.search(ua):
        return "windows", match.group(1)
    if "iPhone" in ua or "iPad" in ua or "iPod" in ua:
        match = _IOS.search(ua)
        version = match.group(1).replace("_", ".") if match else None
        # iPadOS in desktop mode sends a macOS user agent and cannot be told apart here.
        return ("ipados" if "iPad" in ua else "ios"), version
    if match := _CROS.search(ua):
        return "chromeos", match.group(1)
    if "CrOS" in ua:
        return "chromeos", None
    if match := _ANDROID.search(ua):
        return "android", match.group(1)
    if match := _MAC.search(ua):
        return "macos", match.group(1).replace("_", ".")
    if "Macintosh" in ua:
        return "macos", None
    if "Linux" in ua or "X11" in ua:
        return "linux", None
    return None, None


def parse_user_agent(ua: str | None) -> UserAgent:
    """Parse a ``User-Agent`` string (``navigator.userAgent`` or the HTTP header)."""
    if not ua:
        return UserAgent(None, None, None, None, None, mobile=False, headless=False)
    ua = ua[:UA_PARSE_CHARS]
    os_family, os_version = _os(ua)
    browser = version = None
    for family, pattern in _BROWSERS:
        if match := pattern.search(ua):
            browser, version = family, match.group(1)
            break
    if os_family in _APPLE_MOBILE or _IOS_ONLY.search(ua):
        engine: str | None = "webkit"  # every browser on iOS and iPadOS, desktop site or not
    elif browser in _CHROMIUM_FAMILY:
        engine = "blink"
    elif browser == "firefox" or ("Gecko/" in ua and "like Gecko" not in ua):
        engine = "gecko"
    elif browser == "safari" or "AppleWebKit/" in ua:
        engine = "webkit"
    else:
        engine = None
    mobile = "Mobile" in ua or (os_family in {*_APPLE_MOBILE, "android"} and "Tablet" not in ua)
    headless = "HeadlessChrome" in ua or "Headless" in ua
    return UserAgent(
        browser=browser,
        browser_version=version,
        engine=engine,
        os=os_family,
        os_version=os_version,
        mobile=bool(mobile),
        headless=headless,
    )
