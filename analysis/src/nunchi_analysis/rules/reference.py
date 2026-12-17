"""Reference data the consistency rules compare against (``reference-v1``, frozen with rules-v1).

Only facts the authors are confident in are listed. Tables that need measured lab data (Math
results per engine, codec support per OS, Android device geometry) start empty: their rules
return ``skipped`` with ``no-reference`` until a later reference version adds verified entries
from lab bundles. Tests inject their own tables to exercise the rule logic.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Final

from nunchi_analysis.rules.zones import TZDATA_VERSION, ZONE_COUNTRIES

__all__ = ["REFERENCE_V1", "REFERENCE_V2", "TZDATA_VERSION", "Reference"]


def _frozen(mapping: Mapping) -> Mapping:  # type: ignore[type-arg]
    return MappingProxyType(dict(mapping))


@dataclass(frozen=True, slots=True)
class Reference:
    """Reference tables. Versions are ``"major"`` or ``"major.minor"`` strings."""

    name: str
    es_features: Mapping[str, Mapping[str, str]] = field(default_factory=dict)
    math_signatures: Mapping[str, frozenset[str]] = field(default_factory=dict)
    iphone_screens: frozenset[tuple[int, int]] = frozenset()
    iphone_pixel_ratios: frozenset[float] = frozenset()
    iphone_ios: int = 0  # newest iOS major with every iPhone it shipped on in iphone_screens
    android_models: Mapping[str, frozenset[tuple[int, int, float]]] = field(default_factory=dict)
    codec_os: Mapping[str, frozenset[str]] = field(default_factory=dict)
    core_fonts: Mapping[str, str] = field(default_factory=dict)
    exclusive_fonts: Mapping[str, frozenset[str]] = field(default_factory=dict)
    timezone_aliases: Mapping[str, str] = field(default_factory=dict)
    zone_countries: Mapping[str, frozenset[str]] = field(default_factory=dict)
    # reference-v2 (rules-v2) onwards:
    h2_window_increments: Mapping[str, int] = field(default_factory=dict)
    rfp_cores: tuple[tuple[int, Mapping[str, int]], ...] = ()
    software_fonts: Mapping[str, frozenset[str]] = field(default_factory=dict)

    def __post_init__(self) -> None:
        for name in (
            "es_features",
            "math_signatures",
            "android_models",
            "codec_os",
            "core_fonts",
            "exclusive_fonts",
            "timezone_aliases",
            "zone_countries",
            "h2_window_increments",
            "software_fonts",
        ):
            object.__setattr__(self, name, _frozen(getattr(self, name)))
        object.__setattr__(
            self, "rfp_cores", tuple((since, _frozen(by_os)) for since, by_os in self.rfp_cores)
        )


# First stable release that shipped each built-in (Chromium, Firefox, Safari).
_ES_FEATURES: Final = {
    "Array.prototype.at": {"chromium": "92", "firefox": "90", "safari": "15.4"},
    "Object.hasOwn": {"chromium": "93", "firefox": "92", "safari": "15.4"},
    "Array.prototype.findLast": {"chromium": "97", "firefox": "104", "safari": "15.4"},
    "structuredClone": {"chromium": "98", "firefox": "94", "safari": "15.4"},
    "Array.prototype.toSorted": {"chromium": "110", "firefox": "115", "safari": "16.0"},
    "Array.fromAsync": {"chromium": "121", "firefox": "115", "safari": "16.4"},
    "Object.groupBy": {"chromium": "117", "firefox": "119", "safari": "17.4"},
    "Promise.withResolvers": {"chromium": "119", "firefox": "121", "safari": "17.4"},
    "Set.prototype.union": {"chromium": "122", "firefox": "127", "safari": "17.0"},
    "Iterator.prototype.map": {"chromium": "122", "firefox": "131", "safari": "18.4"},
    "Promise.try": {"chromium": "128", "firefox": "134", "safari": "18.2"},
    "Float16Array": {"chromium": "135", "firefox": "129", "safari": "18.2"},
    "RegExp.escape": {"chromium": "136", "firefox": "134", "safari": "18.2"},
}

# Screen sizes (portrait, CSS px) that iPhones report, standard and Display Zoom ("Larger Text").
# Zoomed, the 375-wide models report 320x568, the Plus models 375x667, X/XS/11 Pro, 12/13 mini,
# 12 to 16, 16 Pro, 16e, 17 and 17 Pro 320x693, and the larger models (XR, 11, the Max and
# Plus models, 16 Pro Max, 17 Pro Max, Air) 375x812 (ios-resolution.com, December 2026).
IPHONE_SIZES: Final = {
    "SE (1st)": ((320, 568), None),
    "6, 6s, 7, 8, SE (2nd, 3rd)": ((375, 667), (320, 568)),
    "6+, 6s+, 7+, 8+": ((414, 736), (375, 667)),
    "X, XS, 11 Pro, 12 mini, 13 mini": ((375, 812), (320, 693)),
    "XR, 11, XS Max, 11 Pro Max": ((414, 896), (375, 812)),
    "12, 12 Pro, 13, 13 Pro, 14, 16e": ((390, 844), (320, 693)),
    "12 Pro Max, 13 Pro Max, 14 Plus": ((428, 926), (375, 812)),
    "14 Pro, 15, 15 Pro, 16": ((393, 852), (320, 693)),
    "14 Pro Max, 15 Plus, 15 Pro Max, 16 Plus": ((430, 932), (375, 812)),
    "16 Pro, 17, 17 Pro": ((402, 874), (320, 693)),
    "16 Pro Max, 17 Pro Max": ((440, 956), (375, 812)),
    "Air": ((420, 912), (375, 812)),
}
_IPHONE_SCREENS: Final = frozenset(
    {size for sizes in IPHONE_SIZES.values() for size in sizes if size is not None}
    | {(360, 780)}  # 12 mini and 13 mini at their native scale, as some web views report
)

_TIMEZONE_ALIASES: Final = {
    "Asia/Calcutta": "Asia/Kolkata",
    "Asia/Saigon": "Asia/Ho_Chi_Minh",
    "Asia/Katmandu": "Asia/Kathmandu",
    "Asia/Rangoon": "Asia/Yangon",
    "Europe/Kiev": "Europe/Kyiv",
    "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
    "US/Eastern": "America/New_York",
    "US/Central": "America/Chicago",
    "US/Mountain": "America/Denver",
    "US/Pacific": "America/Los_Angeles",
    "Etc/UTC": "UTC",
    "Etc/GMT": "UTC",
    "Etc/Universal": "UTC",
    "Etc/Zulu": "UTC",
    "GMT": "UTC",
    "Universal": "UTC",
    "Zulu": "UTC",
}

REFERENCE_V1: Final = Reference(
    name="reference-v1",
    es_features=_ES_FEATURES,
    iphone_screens=_IPHONE_SCREENS,
    iphone_pixel_ratios=frozenset({2.0, 3.0}),
    iphone_ios=26,
    core_fonts={
        "windows": "Segoe UI",
        "macos": "Helvetica Neue",
        "ios": "Helvetica Neue",
        "ipados": "Helvetica Neue",
    },
    exclusive_fonts={
        "apple": frozenset({"Apple SD Gothic Neo", "AppleMyungjo", "Apple Color Emoji", "Geneva"}),
        "windows": frozenset({"Segoe UI", "Segoe UI Emoji", "Segoe UI Symbol"}),
    },
    timezone_aliases=_TIMEZONE_ALIASES,
    # IANA tzdata (TZDATA_VERSION): the countries that use each zone, links included.
    zone_countries={zone: frozenset(codes.split()) for zone, codes in ZONE_COUNTRIES.items()},
)

REFERENCE_V2: Final = replace(
    REFERENCE_V1,
    name="reference-v2",
    # The connection-level WINDOW_UPDATE increment each engine sends after its SETTINGS
    # (Akamai HTTP/2 fingerprint, second field). WebKit's changed between releases: not listed.
    h2_window_increments={"blink": 15663105, "gecko": 12517377},
    # navigator.hardwareConcurrency under Firefox's resistFingerprinting, newest version first:
    # 2 until Firefox 142; from 143, 8 on macOS and 4 elsewhere (Mozilla bug 1984333).
    rfp_cores=((143, {"macos": 8, "*": 4}), (0, {"*": 2})),
    # Fonts of render.fonts' probe list that an application installs, not the OS (I05).
    software_fonts={
        "microsoft-office": frozenset({"MS Outlook", "MS Reference Specialty", "MT Extra"}),
        "adobe": frozenset({"ZWAdobeF", "MYRIAD PRO", "Minion Pro", "ARNO PRO", "TRAJAN PRO"}),
        "hancom-office": frozenset(
            {
                "HCR Batang",
                "함초롬바탕",
                "HCR Dotum",
                "함초롬돋움",
                "HYGothic-Extra",
                "HY견고딕",
                "HYHeadLine-Medium",
                "HY헤드라인M",
                "HYMyeongJo-Extra",
                "HY견명조",
                "HYGungSo-Bold",
                "HYSinMyeongJo-Medium",
                "HYGraphic-Medium",
                "HYPost-Medium",
                "Hancom Gothic",
            }
        ),
    },
)
"""Reference data of ``rules-v2``: ``reference-v1`` plus the tables of R39, I04 and I05."""
