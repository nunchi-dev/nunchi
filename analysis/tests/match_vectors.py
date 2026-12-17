"""Vectors of ``match-profile-v1`` and ``match-v0`` for the Go server (server/internal/match).

Run ``python analysis/tests/match_vectors.py`` from the repository root to write
``analysis/tests/vectors/match-v0.vectors.json``; ``test_match_vectors.py`` checks that the file is
what this module generates.

``profiles`` hold sessions and the profile ``profile_from_evidence`` extracts from each. A session
is given as the server reads it: ``client`` maps each client signal to the raw value of its primary
record when that record is ok, ``server`` the server's own records, ``network`` the adapter values,
and ``canvas``, ``audio`` and ``canvasNoise`` what the session's analysis computed (the L1 hashes
under the profile's normalizers and the ``canvas-noise-v1`` verdict), which the server does not
compute itself.

``decisions`` hold an observation, candidates and what ``match`` decides with ``MATCH_V0``. Their
profiles give only the attributes that differ from ``base``, ``null`` for one left out, and each
contribution is ``[attribute, similarity, weight]``.

Profile values are written as the Go package writes them: a string, a number, an array (a tuple)
or ``{"set": [members]}`` (a frozenset, members sorted).
"""

from __future__ import annotations

import json
import random
import sys
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from synthetic import (
    CHROME_WIN_UA,
    FIREFOX_LINUX_UA,
    NETWORK_VALUES,
    NVIDIA_ANGLE,
    SAFARI_MAC_UA,
    chrome_windows_session,
    consistent_session,
    evidence,
    firefox_webgl_raw,
    fonts_raw,
    server_records,
    signal,
)

from nunchi_analysis.evidence import record_context
from nunchi_analysis.matching import (
    MATCH_V0,
    Candidate,
    MatchProfile,
    match,
    profile_from_evidence,
)
from nunchi_analysis.matching.profile import _canvas_noise, _l1

VECTORS = Path(__file__).resolve().parent / "vectors" / "match-v0.vectors.json"

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
SERVER_SIGNALS = ("net.ip.intel", "net.http.headers")


def _json(value: Any) -> Any:
    """A profile value as the Go package writes it."""
    if isinstance(value, frozenset):
        return {"set": sorted(value)}
    if isinstance(value, tuple):
        return [_json(item) for item in value]
    return value


def _time(moment: datetime | None) -> str | None:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z") if moment else None


def _profile(profile: MatchProfile, base: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """A profile; against ``base``, its attributes are those that differ, ``null`` for one that
    ``base`` holds and the profile does not."""
    attributes = {name: _json(value) for name, value in sorted(profile.attributes.items())}
    if base is not None:
        changed = {name: value for name, value in attributes.items() if base.get(name) != value}
        changed.update({name: None for name in base if name not in attributes})
        attributes = dict(sorted(changed.items()))
    out: dict[str, Any] = {"attributes": attributes}
    if profile.stored_id is not None:
        out["storedId"] = profile.stored_id
    if profile.observed_at is not None:
        out["observedAt"] = _time(profile.observed_at)
    if profile.private_mode:
        out["privateMode"] = True
    return out


def _session(records: Iterable[Mapping[str, Any]], network: Mapping[str, Any]) -> Any:
    """The evidence of ``records`` after a trip through JSON, as a bundle holds it."""
    text = json.dumps(list(records), allow_nan=False)
    return evidence(json.loads(text), network=json.loads(json.dumps(dict(network))))


def _input(ev: Any) -> dict[str, Any]:
    client: dict[str, Any] = {}
    server: dict[str, Any] = {}
    for signal_id in ev.signal_ids():
        primary = ev.primary(signal_id)
        raw = ev.raw(signal_id)
        if primary is None or raw is None:
            continue
        if record_context(primary) == "server":
            if signal_id in SERVER_SIGNALS:
                server[signal_id] = raw
        else:
            client[signal_id] = raw
    canvas = _l1(ev, "render.canvas2d", "norm-render.canvas2d-v1")
    audio = _l1(ev, "audio.offline.compressor", "norm-audio.offline.compressor-v1")
    noise = _canvas_noise(ev)
    return {
        "client": client,
        "server": server,
        "network": dict(ev.network),
        "canvas": canvas or "",
        "audio": audio or "",
        "canvasNoise": noise or "",
    }


def _privacy(private: bool) -> dict[str, Any]:
    return signal("env.privacy-traces", {"brave": False, "privateMode": private})


def _sessions() -> list[tuple[str, list[dict[str, Any]], Mapping[str, Any], str | None]]:
    fonts = signal(
        "render.fonts",
        fonts_raw(installed=["Arial", "Segoe UI"], probed=["Arial", "Segoe UI", "Menlo"]),
    )
    headers = {
        "headers": [
            {"name": "Host", "value": "lab.example"},
            {"name": "Accept-Language", "value": "en-US,en;q=0.5"},
        ]
    }
    gecko = signal("render.webgl-params", firefox_webgl_raw("NVIDIA GeForce GTX 980, or similar"))
    client, server = consistent_session()
    odd_voices = {
        "voices": [
            {"voiceURI": ["a"]},
            {"voiceURI": {"a": 1}, "name": "b"},
            {"lang": "en"},
            1,
            {"voiceURI": "urn:c"},
            {"name": "d"},
        ]
    }
    old_ua = CHROME_WIN_UA.replace("Chrome/143.0.0.0", f"Chrome/100{chr(0x11F50)}.0.0.0")

    def ip(address: Any) -> list[dict[str, Any]]:
        return server_records(net_ip_intel={"ip": address})

    sessions = [
        (
            "chrome-windows",
            [*chrome_windows_session(), fonts, *server_records()],
            NETWORK_VALUES,
            "c1",
        ),
        (
            "chrome-windows-second-visit",
            [*chrome_windows_session(), *server_records(visit=2)],
            {},
            None,
        ),
        (
            "gecko-renderer-header-objects",
            [
                *chrome_windows_session(drop=["render.webgl-params"]),
                gecko,
                *server_records(net_http_headers=headers),
            ],
            {},
            None,
        ),
        ("consistent-session", [*client, *server], NETWORK_VALUES, None),
        (
            "android-landscape",
            [signal("env.screen", {"width": 915, "height": 412, "colorDepth": 24})],
            {},
            None,
        ),
        (
            "android-portrait",
            [signal("env.screen", {"width": 412, "height": 915, "colorDepth": 24})],
            {},
            None,
        ),
        (
            "odd-raw-values",
            chrome_windows_session(
                {
                    "audio.speech-voices": odd_voices,
                    "env.screen": {"colorDepth": 24.5, "width": 1920, "height": 1.5},
                    "env.hardware": {"deviceMemory": 0.5, "hardwareConcurrency": "8"},
                }
            ),
            {},
            None,
        ),
        (
            "unicode-digit-version",
            chrome_windows_session({"env.navigator": {"userAgent": old_ua}}),
            {},
            None,
        ),
        (
            "firefox-linux",
            chrome_windows_session({"env.navigator": {"userAgent": FIREFOX_LINUX_UA}}),
            {},
            None,
        ),
        (
            "safari-mac",
            chrome_windows_session({"env.navigator": {"userAgent": SAFARI_MAC_UA}}),
            {},
            None,
        ),
        ("private-mode", [*chrome_windows_session(), _privacy(True)], {}, None),
        ("not-private", [*chrome_windows_session(), _privacy(False)], {}, None),
        ("ipv6", ip("2001:db8:85a3::8a2e:370:7334"), {}, None),
        ("ipv4-mapped", ip("::ffff:198.51.100.7"), {}, None),
        ("ipv6-brackets", ip("[2001:db8::1]"), {}, None),
        ("ipv6-zone", ip("fe80::1%eth0"), {}, None),
        ("ipv6-empty-zone", ip("fe80::1%"), {}, None),
        ("ipv6-zone-slash", ip("fe80::1%a/b"), {}, None),
        ("ipv4-mapped-zone", ip("::ffff:1.2.3.4%e"), {}, None),
        ("ipv4-zone", ip("1.2.3.4%x"), {}, None),
        ("ip-not-text", ip(7), {}, None),
        ("ip-malformed", ip("203.0.113"), {}, None),
        (
            "failed-canvas",
            [
                *chrome_windows_session(drop=["render.canvas2d"]),
                signal("render.canvas2d", ok=False, err=("Error", "blocked")),
            ],
            {},
            None,
        ),
        ("empty", [], {}, None),
    ]
    return sessions


def _profiles() -> list[dict[str, Any]]:
    out = []
    for name, records, network, stored in _sessions():
        ev = _session(records, network)
        out.append(
            {
                "name": name,
                "storedId": stored,
                "evidence": _input(ev),
                "profile": _profile(profile_from_evidence(ev, stored_id=stored)),
            }
        )
    return out


BASE: dict[str, Any] = {
    "os": "windows",
    "browser": "chrome",
    "browserVersion": "143.0.0.0",
    "cpuArch": "x86",
    "colorDepth": 24,
    "pixelDepth": 24,
    "hardwareConcurrency": 8,
    "deviceMemory": 8.0,
    "maxTouchPoints": 0,
    "screenLong": 1920,
    "screenShort": 1080,
    "webglRenderer": NVIDIA_ANGLE,
    "canvas": "canvas-1",
    "fonts": frozenset({"Arial", "Segoe UI", "Malgun Gothic"}),
    "shaderPrecision": "precision-1",
    "timeZone": "Asia/Seoul",
    "languages": ("ko-KR", "ko", "en-US", "en"),
    "acceptLanguage": "ko-KR,ko;q=0.9,en-US;q=0.8",
    "webglExtensions": frozenset({"EXT_blend_minmax", "WEBGL_debug_renderer_info"}),
    "webglParameters": "parameters-1",
    "math": "math-1",
    "audio": "audio-1",
    "voices": frozenset({"Microsoft Heami - Korean (Korean)"}),
    "plugins": frozenset({"PDF Viewer"}),
    "availWidth": 1920,
    "availHeight": 1032,
    "availTop": 0,
    "outerWidth": 1920,
    "outerHeight": 1032,
    "screenX": 0,
    "userAgent": CHROME_WIN_UA,
    "platform": "Win32",
    "canvasNoise": "none",
    "ipPrefix": "203.0.113.0/24",
    "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1",
}

OTHER: dict[str, Any] = {
    "os": "linux",
    "browser": "firefox",
    "browserVersion": "144.0",
    "cpuArch": "arm",
    "colorDepth": 30,
    "pixelDepth": 30,
    "hardwareConcurrency": 16,
    "deviceMemory": 4.0,
    "maxTouchPoints": 10,
    "screenLong": 2560,
    "screenShort": 1440,
    "webglRenderer": "ANGLE (AMD, AMD Radeon RX 6800 XT Direct3D11, D3D11)",
    "canvas": "canvas-2",
    "fonts": frozenset({"Arial"}),
    "shaderPrecision": "precision-2",
    "timeZone": "Europe/Berlin",
    "languages": ("de-DE", "de"),
    "acceptLanguage": "de-DE,de;q=0.9",
    "webglExtensions": frozenset({"EXT_blend_minmax"}),
    "webglParameters": "parameters-2",
    "math": "math-2",
    "audio": "audio-2",
    "voices": frozenset({"Anna"}),
    "plugins": frozenset(),
    "availWidth": 1600,
    "availHeight": 900,
    "availTop": 25,
    "outerWidth": 1280,
    "outerHeight": 700,
    "screenX": 300,
    "userAgent": FIREFOX_LINUX_UA,
    "platform": "Linux x86_64",
    "canvasNoise": "per-call",
    "ipPrefix": "198.51.100.0/24",
    "ja4": "t13d1715h2_5b57614c22b0_3d5424432f57",
}


def observation(
    private: bool = False, stored_id: str | None = None, **changes: Any
) -> MatchProfile:
    return MatchProfile(
        attributes={**BASE, **changes}, stored_id=stored_id, observed_at=T0, private_mode=private
    )


def known(
    visitor_id: str = "v1", days_ago: float | None = 1, stored: str = "c1", **changes: Any
) -> Candidate:
    return Candidate(
        visitor_id=visitor_id,
        profile=MatchProfile(attributes={**BASE, **changes}),
        last_seen=T0 - timedelta(days=days_ago) if days_ago is not None else None,
        stored_ids=frozenset({stored}),
    )


def _scenarios() -> list[tuple[str, MatchProfile, list[Candidate]]]:
    renderer = OTHER["webglRenderer"]
    heartbeat = {name: BASE[name] for name in ("acceptLanguage", "ipPrefix", "ja4")}
    out: list[tuple[str, MatchProfile, list[Candidate]]] = [
        ("identical", observation(), [known()]),
        (
            "stored-id",
            observation(stored_id="c1", os="macos", browser="safari", ipPrefix=None),
            [known()],
        ),
        ("stored-id-two-owners", observation(stored_id="c1"), [known("v2"), known("v1")]),
        ("stored-id-unknown", observation(stored_id="c9"), [known()]),
        (
            "private-lenient",
            observation(private=True, webglRenderer=renderer, canvas="x", math="y"),
            [known()],
        ),
        ("private-identical", observation(private=True), [known()]),
        ("private-colour-depth", observation(private=True, colorDepth=30), [known()]),
        ("private-new-network", observation(private=True, ipPrefix="198.51.100.0/24"), [known()]),
        (
            "private-elsewhere",
            observation(private=True, ipPrefix="198.51.100.0/24", timeZone="UTC"),
            [known()],
        ),
        (
            "private-locale",
            observation(private=True, languages=("fr-FR",), acceptLanguage="fr-FR"),
            [known()],
        ),
        ("volatile", observation(outerWidth=1280, screenX=300, userAgent="x"), [known()]),
        ("upgrade", observation(browserVersion="144.0.0.0"), [known()]),
        ("downgrade", observation(browserVersion="142.0.0.0"), [known()]),
        (
            "long-version",
            observation(),
            [known("v-poisoned", browserVersion="9" * 4301 + ".0"), known()],
        ),
        (
            "far",
            observation(
                ja4="other",
                webglRenderer=None,
                timeZone="Europe/Berlin",
                screenLong=None,
                screenShort=None,
            ),
            [known()],
        ),
        (
            "heartbeat",
            MatchProfile(attributes=heartbeat, observed_at=T0),
            [known("v-colleague", days_ago=1 / 24, webglRenderer="other", screenLong=2560)],
        ),
        (
            "sparse-candidate",
            observation(),
            [
                Candidate("v-sparse", MatchProfile(attributes=heartbeat), T0 - timedelta(hours=1)),
                known(),
            ],
        ),
        ("expired", observation(), [known(days_ago=31)]),
        ("window-edge", observation(), [known(days_ago=30)]),
        ("unknown-last-seen", observation(), [known("v2", days_ago=None), known("v3", days_ago=5)]),
        ("tie-by-recency", observation(), [known("v2", days_ago=5), known("v3", days_ago=2)]),
        ("tie-by-id", observation(), [known("v3", days_ago=2), known("v2", days_ago=2)]),
        ("noise-per-call", observation(canvasNoise="per-call"), [known()]),
        ("noise-per-site-candidate", observation(), [known(canvasNoise="per-site")]),
        ("noise-unknown", observation(canvasNoise=None), [known()]),
        ("noise-unknown-webgl-held", observation(canvasNoise=None), [known(canvasNoise=None)]),
        ("canvas-one-sided", observation(canvas=None), [known()]),
        (
            "hardware-absent",
            observation(canvas=None, webglParameters=None),
            [known(canvas=None, webglParameters=None)],
        ),
        ("bot-flag", observation(acceptLanguage="en-US,en;q=0.9"), [known()]),
        ("spoof-flag", observation(platform="MacIntel"), [known()]),
        (
            "non-ascii-language",
            observation(languages=("ko-KR",), acceptLanguage="\uff2b\uff2f"),
            [known()],
        ),
        ("no-candidates", observation(), []),
    ]
    for name, value in OTHER.items():
        out.append((f"change-{name}", observation(**{name: value}), [known()]))
        elsewhere = {"ipPrefix": OTHER["ipPrefix"], name: value}
        out.append((f"elsewhere-change-{name}", observation(**elsewhere), [known()]))
        out.append((f"missing-{name}", observation(**{name: None}), [known()]))
    rng = random.Random(20261217)
    names = sorted(BASE)
    for index in range(100):
        cands = []
        for c in range(rng.randint(1, 4)):
            changes = {}
            for name in rng.sample(names, rng.randint(0, 6)):
                changes[name] = rng.choice([OTHER[name], None])
            cands.append(
                known(
                    f"v{c}",
                    days_ago=rng.choice([None, 0.5, 3, 20, 40]),
                    stored=f"c{rng.randint(0, 5)}",
                    **changes,
                )
            )
        changes = {}
        for name in rng.sample(names, rng.randint(0, 6)):
            changes[name] = rng.choice([OTHER[name], None])
        obs = observation(
            private=rng.random() < 0.15,
            stored_id=rng.choice([None, None, None, "c1", "c9"]),
            **changes,
        )
        out.append((f"random-{index:03d}", obs, cands))
    return out


def _decision(decision: Any) -> dict[str, Any]:
    out = decision.as_dict()
    del out["topFeatures"]
    out["contributions"] = [[c.attribute, c.similarity, c.weight] for c in decision.contributions]
    return out


BASE_JSON = {name: _json(value) for name, value in sorted(BASE.items())}


def _decisions() -> list[dict[str, Any]]:
    out = []
    for name, obs, candidates in _scenarios():
        out.append(
            {
                "name": name,
                "observation": _profile(obs, BASE_JSON),
                "candidates": [
                    {
                        "id": c.visitor_id,
                        "profile": _profile(c.profile, BASE_JSON),
                        "lastSeen": _time(c.last_seen),
                        "storedIds": sorted(c.stored_ids),
                    }
                    for c in candidates
                ],
                "decision": _decision(match(obs, candidates, policy=MATCH_V0)),
            }
        )
    return out


def generate() -> str:
    """The vectors file: one vector to a line, so a change shows as the vectors it touches."""

    def line(value: Any) -> str:
        return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))

    head = {
        "algorithm": MATCH_V0.name,
        "profile": "match-profile-v1",
        "generator": "analysis/tests/match_vectors.py",
        "base": BASE_JSON,
    }
    parts = [line(head)[:-1]]
    for key, items in (("profiles", _profiles()), ("decisions", _decisions())):
        parts.append(f',"{key}":[\n' + ",\n".join(line(item) for item in items) + "\n]")
    return "".join(parts) + "}\n"


if __name__ == "__main__":
    VECTORS.write_text(generate(), encoding="utf-8")
    print(f"wrote {VECTORS}")
