"""Deterministic user-agent parsing (``ua-parse-v1``, ``ua-parse-v2``).

Only what analysis needs: browser family and version, rendering engine, operating-system family
and version, form factor and headless markers. Unknown parts are ``None``; the parser never
guesses from absent tokens. Order of checks matters: Chromium derivatives carry ``Chrome/`` and
``Safari/`` tokens, and every iOS browser is WebKit. Only the first :data:`UA_PARSE_CHARS`
characters are read, as if the user agent ended there.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Final, NamedTuple

from nunchi_analysis.normalize.values import split_version
from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = ["UA_PARSE", "UA_PARSE_CHARS", "UA_PARSE_V2", "UserAgent", "parse_user_agent"]

UA_PARSE: Final = "ua-parse-v1"
UA_PARSE_V2: Final = "ua-parse-v2"
"""``ua-parse-v1`` with ASCII digits, letters and spaces only. Under v1 a user agent with other
digits or letters, which no browser sends, parses by the Unicode version of the Python that runs
it."""
UA_PARSE_CHARS: Final = 8192
"""How much of a user agent the parser reads. Browsers send a few hundred characters, and common
web servers refuse a request-header line over 8 KiB. A longer string comes from a client that
writes its own payload, which may hold one of 16 MiB; read in full, it would cost every browser
pattern below a scan of the whole string (about 20 ns a character, since a pattern that starts
with a word boundary gets no literal prefix scan) each time a rule parses it."""


class _Patterns(NamedTuple):
    """The patterns of one parser version, which differ in their flags only."""

    browsers: tuple[tuple[str, re.Pattern[str]], ...]
    """(browser family, token) in priority order; the first match wins."""
    ios_only: re.Pattern[str]
    windows: re.Pattern[str]
    mac: re.Pattern[str]
    ios: re.Pattern[str]
    android: re.Pattern[str]
    cros: re.Pattern[str]


_BROWSERS: Final = (
    ("edge", r"\b(?:Edg|EdgA|EdgiOS)/(\d+(?:\.\d+)*)"),
    ("opera", r"\b(?:OPR|OPT|OPiOS)/(\d+(?:\.\d+)*)"),
    ("samsung", r"\bSamsungBrowser/(\d+(?:\.\d+)*)"),
    ("whale", r"\bWhale/(\d+(?:\.\d+)*)"),
    ("yandex", r"\bYaBrowser/(\d+(?:\.\d+)*)"),
    ("vivaldi", r"\bVivaldi/(\d+(?:\.\d+)*)"),
    ("firefox", r"\b(?:Firefox|FxiOS)/(\d+(?:\.\d+)*)"),
    ("chrome", r"\b(?:HeadlessChrome|Chrome|CriOS)/(\d+(?:\.\d+)*)"),
    ("safari", r"\bVersion/(\d+(?:\.\d+)*)(?:\s+Mobile/\S+)?\s+Safari/"),
)
_APPLE_MOBILE: Final = frozenset({"ios", "ipados"})
_IOS_ONLY: Final = r"\b(?:CriOS|EdgiOS|FxiOS|OPiOS)/"
"""Product tokens only the iOS and iPadOS builds of a browser send. Those builds run on WebKit and
Apple's network stack whatever the platform token says: asked for the desktop site, Chrome for
iOS sends Desktop Safari's Macintosh string with ``CriOS/<major>`` added."""
_CHROMIUM_FAMILY: Final = frozenset(
    {"chrome", "edge", "opera", "samsung", "whale", "yandex", "vivaldi"}
)


def _patterns(flags: re.RegexFlag) -> _Patterns:
    return _Patterns(
        browsers=tuple((family, re.compile(token, flags)) for family, token in _BROWSERS),
        ios_only=re.compile(_IOS_ONLY, flags),
        windows=re.compile(r"Windows NT (\d+\.\d+)", flags),
        mac=re.compile(r"Mac OS X (\d+[._]\d+(?:[._]\d+)?)", flags),
        ios=re.compile(r"(?:iPhone|CPU) OS (\d+[._]\d+(?:[._]\d+)?)", flags),
        android=re.compile(r"Android(?:\s+(\d+(?:\.\d+)*))?", flags),
        cros=re.compile(r"CrOS \S+ (\d+(?:\.\d+)*)", flags),
    )


_PARSERS: Final = {UA_PARSE: _patterns(re.NOFLAG), UA_PARSE_V2: _patterns(re.ASCII)}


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


def _os(ua: str, patterns: _Patterns) -> tuple[str | None, str | None]:
    if match := patterns.windows.search(ua):
        return "windows", match.group(1)
    if "iPhone" in ua or "iPad" in ua or "iPod" in ua:
        match = patterns.ios.search(ua)
        version = match.group(1).replace("_", ".") if match else None
        # iPadOS in desktop mode sends a macOS user agent and cannot be told apart here.
        return ("ipados" if "iPad" in ua else "ios"), version
    if match := patterns.cros.search(ua):
        return "chromeos", match.group(1)
    if "CrOS" in ua:
        return "chromeos", None
    if match := patterns.android.search(ua):
        return "android", match.group(1)
    if match := patterns.mac.search(ua):
        return "macos", match.group(1).replace("_", ".")
    if "Macintosh" in ua:
        return "macos", None
    if "Linux" in ua or "X11" in ua:
        return "linux", None
    return None, None


def parse_user_agent(ua: str | None, algo: str = UA_PARSE) -> UserAgent:
    """Parse a ``User-Agent`` string (``navigator.userAgent`` or the HTTP header)."""
    if algo not in _PARSERS:
        raise UnknownAlgorithmError(f"unknown user-agent parser {algo!r}")
    if not ua:
        return UserAgent(None, None, None, None, None, mobile=False, headless=False)
    patterns = _PARSERS[algo]
    ua = ua[:UA_PARSE_CHARS]
    os_family, os_version = _os(ua, patterns)
    browser = version = None
    for family, pattern in patterns.browsers:
        if match := pattern.search(ua):
            browser, version = family, match.group(1)
            break
    if os_family in _APPLE_MOBILE or patterns.ios_only.search(ua):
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
