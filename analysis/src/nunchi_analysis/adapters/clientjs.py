# Ports ClientJS 0.2.1 and its bundled fontdetect.js (Lalit Patel), both under the Apache
# License 2.0; see THIRD_PARTY_LICENSES.md next to this module.
"""ClientJS 0.2.1 (Apache-2.0) ``getFingerprint()``, reproduced from raw evidence (fidelity A).

``getFingerprint`` concatenates eleven strings with ``|`` and hashes them with
``murmurhash3_32_gc(key, 256)`` from murmurhash-js, which only keeps the low byte of every UTF-16
code unit. The parts mirror ``src/client.base.js`` and the ``fontdetect.js`` and ``ua-parser-js``
0.7.30 bundled in the distributed build of the npm package ``clientjs@0.2.1`` (``UAParser.VERSION``
is ``0.7.30``; the bundled source's banner still reads v0.7.28).
"""

from __future__ import annotations

import base64
from collections.abc import Mapping
from typing import Any

from nunchi_analysis.adapters.base import Component, ComponentAdapter, Fidelity, Requirement, Target
from nunchi_analysis.adapters.evidence import Reader
from nunchi_analysis.adapters.hashing import murmur3_x86_32_latin1
from nunchi_analysis.adapters.jsvalue import (
    UNDEFINED,
    as_js_number,
    js_length,
    js_string,
    js_substring,
    js_trim,
    js_truthy,
)

__all__ = ["ClientJS", "fingerprint_key"]

NAV, SCREEN, INTL, STORAGE, FONTS, CANVAS = (
    "env.navigator", "env.screen", "env.intl", "env.storage", "render.fonts", "render.canvas2d",
)  # fmt: skip

UA_MAX_LENGTH = 255
FONT_LIST = (
    "Abadi MT Condensed Light", "Adobe Fangsong Std", "Adobe Hebrew", "Adobe Ming Std", "Agency FB",
    "Aharoni", "Andalus", "Angsana New", "AngsanaUPC", "Aparajita", "Arab", "Arabic Transparent",
    "Arabic Typesetting", "Arial Baltic", "Arial Black", "Arial CE", "Arial CYR", "Arial Greek",
    "Arial TUR", "Arial", "Batang", "BatangChe", "Bauhaus 93", "Bell MT", "Bitstream Vera Serif",
    "Bodoni MT", "Bookman Old Style", "Braggadocio", "Broadway", "Browallia New", "BrowalliaUPC",
    "Calibri Light", "Calibri", "Californian FB", "Cambria Math", "Cambria", "Candara", "Castellar",
    "Casual", "Centaur", "Century Gothic", "Chalkduster", "Colonna MT", "Comic Sans MS",
    "Consolas", "Constantia", "Copperplate Gothic Light", "Corbel", "Cordia New", "CordiaUPC",
    "Courier New Baltic", "Courier New CE", "Courier New CYR", "Courier New Greek",
    "Courier New TUR", "Courier New", "DFKai-SB", "DaunPenh", "David", "DejaVu LGC Sans Mono",
    "Desdemona", "DilleniaUPC", "DokChampa", "Dotum", "DotumChe", "Ebrima", "Engravers MT",
    "Eras Bold ITC", "Estrangelo Edessa", "EucrosiaUPC", "Euphemia", "Eurostile", "FangSong",
    "Forte", "FrankRuehl", "Franklin Gothic Heavy", "Franklin Gothic Medium", "FreesiaUPC",
    "French Script MT", "Gabriola", "Gautami", "Georgia", "Gigi", "Gisha", "Goudy Old Style",
    "Gulim", "GulimChe", "GungSeo", "Gungsuh", "GungsuhChe", "Haettenschweiler", "Harrington",
    "Hei S", "HeiT", "Heisei Kaku Gothic", "Hiragino Sans GB", "Impact", "Informal Roman",
    "IrisUPC", "Iskoola Pota", "JasmineUPC", "KacstOne", "KaiTi", "Kalinga", "Kartika", "Khmer UI",
    "Kino MT", "KodchiangUPC", "Kokila", "Kozuka Gothic Pr6N", "Lao UI", "Latha", "Leelawadee",
    "Levenim MT", "LilyUPC", "Lohit Gujarati", "Loma", "Lucida Bright", "Lucida Console",
    "Lucida Fax", "Lucida Sans Unicode", "MS Gothic", "MS Mincho", "MS PGothic", "MS PMincho",
    "MS Reference Sans Serif", "MS UI Gothic", "MV Boli", "Magneto", "Malgun Gothic", "Mangal",
    "Marlett", "Matura MT Script Capitals", "Meiryo UI", "Meiryo", "Menlo", "Microsoft Himalaya",
    "Microsoft JhengHei", "Microsoft New Tai Lue", "Microsoft PhagsPa", "Microsoft Sans Serif",
    "Microsoft Tai Le", "Microsoft Uighur", "Microsoft YaHei", "Microsoft Yi Baiti", "MingLiU",
    "MingLiU-ExtB", "MingLiU_HKSCS", "MingLiU_HKSCS-ExtB", "Miriam Fixed", "Miriam",
    "Mongolian Baiti", "MoolBoran", "NSimSun", "Narkisim", "News Gothic MT", "Niagara Solid",
    "Nyala", "PMingLiU", "PMingLiU-ExtB", "Palace Script MT", "Palatino Linotype", "Papyrus",
    "Perpetua", "Plantagenet Cherokee", "Playbill", "Prelude Bold", "Prelude Condensed Bold",
    "Prelude Condensed Medium", "Prelude Medium", "PreludeCompressedWGL Black",
    "PreludeCompressedWGL Bold", "PreludeCompressedWGL Light", "PreludeCompressedWGL Medium",
    "PreludeCondensedWGL Black", "PreludeCondensedWGL Bold", "PreludeCondensedWGL Light",
    "PreludeCondensedWGL Medium", "PreludeWGL Black", "PreludeWGL Bold", "PreludeWGL Light",
    "PreludeWGL Medium", "Raavi", "Rachana", "Rockwell", "Rod", "Sakkal Majalla", "Sawasdee",
    "Script MT Bold", "Segoe Print", "Segoe Script", "Segoe UI Light", "Segoe UI Semibold",
    "Segoe UI Symbol", "Segoe UI", "Shonar Bangla", "Showcard Gothic", "Shruti", "SimHei",
    "SimSun", "SimSun-ExtB", "Simplified Arabic Fixed", "Simplified Arabic", "Snap ITC",
    "Sylfaen", "Symbol", "Tahoma", "Times New Roman Baltic", "Times New Roman CE",
    "Times New Roman CYR", "Times New Roman Greek", "Times New Roman TUR", "Times New Roman",
    "TlwgMono", "Traditional Arabic", "Trebuchet MS", "Tunga", "Tw Cen MT Condensed Extra Bold",
    "Ubuntu", "Umpush", "Univers", "Utopia", "Utsaah", "Vani", "Verdana", "Vijaya",
    "Vladimir Script", "Vrinda", "Webdings", "Wide Latin", "Wingdings",
)  # fmt: skip
BASE_FONTS = ("monospace", "sans-serif", "serif")


def _s(value: Any) -> str:
    """String concatenation semantics: ``'' + value``; absent (null) values read as undefined."""
    return js_string(UNDEFINED if value is None else value)


def user_agent(r: Reader) -> str:
    """``browserData.ua`` from ``new UAParser()``: ``navigator.userAgent`` when it is truthy and
    the empty string otherwise; ``setUA`` trims a string longer than 255 UTF-16 code units and
    cuts it to 255. The SDK writes ``null`` for an absent user agent, which reads as ``''``."""
    ua = r.get(NAV, "userAgent")
    if not js_truthy(ua):
        return ""
    if isinstance(ua, str) and js_length(ua) > UA_MAX_LENGTH:
        ua = js_substring(js_trim(ua), 0, UA_MAX_LENGTH)
    return js_string(ua)


def screen_print(r: Reader) -> str:
    width, height, avail_width, avail_height, depth, xdpi, ydpi = r.fields(
        SCREEN,
        "width",
        "height",
        "availWidth",
        "availHeight",
        "colorDepth",
        "deviceXDPI",
        "deviceYDPI",
    )
    return (
        f"Current Resolution: {_s(width)}x{_s(height)}, "
        f"Available Resolution: {_s(avail_width)}x{_s(avail_height)}, "
        f"Color Depth: {_s(depth)}, Device XDPI: {_s(xdpi)}, Device YDPI: {_s(ydpi)}"
    )


def plugins(r: Reader) -> str:
    return ", ".join(_s(plugin["name"]) for plugin in r.get(NAV, "plugins") or ())


def fonts(r: Reader) -> str:
    probes = r.get(FONTS, "probeSets", "clientjs")
    baseline = probes["baseline"]
    out = []
    for index, font in enumerate(FONT_LIST):
        sizes = probes["fonts"][font]
        if any(tuple(sizes[i]) != tuple(baseline[base]) for i, base in enumerate(BASE_FONTS)):
            out.append(font if index == len(FONT_LIST) - 1 else font + ", ")
    return "".join(out)


def _storage(r: Reader, name: str) -> str:
    return "false" if r.get(STORAGE, "apis", name) == "absent" else "true"


def local_storage(r: Reader) -> str:
    return _storage(r, "localStorage")


def session_storage(r: Reader) -> str:
    return _storage(r, "sessionStorage")


def time_zone(r: Reader) -> str:
    offset = as_js_number(r.get(INTL, "timezoneOffsetNow"))
    my_number = js_string(-(offset / 60))
    if as_js_number(my_number) < 0:
        return "-" + ("0" + js_string(as_js_number(my_number) * -1))[-2:]
    return "+" + ("0" + my_number)[-2:]


def language(r: Reader) -> str:
    return _s(r.get(NAV, "language"))


def system_language(r: Reader) -> str:
    system, lang = r.fields(NAV, "systemLanguage", "language")
    return _s(system if js_truthy(system) else lang)


def cookies(r: Reader) -> str:
    return _s(r.get(NAV, "cookieEnabled"))


def canvas_print(r: Reader) -> str:
    variant = r.variant(CANVAS, "clientjs")
    png = r.blob(CANVAS, variant["pngSha256"])
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


_COMPONENTS = (
    Component("userAgent", (Requirement(NAV, ("userAgent",)),), user_agent),
    Component("screenPrint", (Requirement(SCREEN, (
        "width", "height", "availWidth", "availHeight", "colorDepth", "deviceXDPI", "deviceYDPI",
    )),), screen_print),
    Component("plugins", (Requirement(NAV, ("plugins",)),), plugins),
    Component("fonts", (Requirement(FONTS, ("probeSets.clientjs",)),), fonts),
    Component("localStorage", (Requirement(STORAGE, ("apis.localStorage",)),), local_storage),
    Component("sessionStorage", (Requirement(STORAGE, ("apis.sessionStorage",)),), session_storage),
    Component("timeZone", (Requirement(INTL, ("timezoneOffsetNow",)),), time_zone),
    Component("language", (Requirement(NAV, ("language",)),), language),
    Component("systemLanguage", (Requirement(NAV, ("systemLanguage", "language")),),
              system_language),
    Component("cookies", (Requirement(NAV, ("cookieEnabled",)),), cookies),
    Component("canvasPrint", (Requirement(CANVAS, ("variants[clientjs]",)),), canvas_print),
)  # fmt: skip


def fingerprint_key(components: Mapping[str, str]) -> str:
    """The ``|``-joined string ``getFingerprint`` hashes, in its fixed part order."""
    return "|".join(components[c.name] for c in _COMPONENTS)


class ClientJS(ComponentAdapter):
    """ClientJS ``getFingerprint()`` (a 32-bit integer, as a decimal string), version 0.2.1."""

    id = "clientjs-v1"
    target = Target(
        service="ClientJS",
        version="0.2.1",
        license="Apache-2.0",
        source="npm:clientjs@0.2.1",
        homepage="https://github.com/jackspirou/clientjs",
    )
    fidelity = Fidelity.EXACT
    components = _COMPONENTS

    def combine(self, components: Mapping[str, Any]) -> str:
        return str(murmur3_x86_32_latin1(fingerprint_key(components), 256))

    def check(self, value: Any) -> None:
        if not isinstance(value, str):
            raise TypeError(f"a part of the ClientJS key is a string, not {type(value).__name__}")
