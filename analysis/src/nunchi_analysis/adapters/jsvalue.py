"""JavaScript value semantics needed to reproduce client-side fingerprinting libraries bit-for-bit.

Exact-reproduction adapters (fidelity A) rebuild the very string a JavaScript library hashes. That
string depends on JavaScript rules that differ from Python's: ``Number#toString`` switches to
exponent notation at different thresholds, ``JSON.stringify`` drops ``undefined`` members,
``Array#sort`` compares UTF-16 code units of the string forms, property order puts integer-like
keys first, and ``Number()``, ``parseInt`` and ``parseFloat`` accept other literals and other
whitespace than :func:`float`. This module implements those rules on plain Python values:

====================  ==========================================
JavaScript            Python representation
====================  ==========================================
``undefined``         :data:`UNDEFINED`
``null``              ``None``
boolean               ``bool``
number                ``int`` or ``float`` (``nan``, ``inf``)
string                ``str`` (lone surrogates allowed)
array                 ``list`` / ``tuple`` / :class:`TypedArray`
object                ``dict`` (insertion order = creation order)
====================  ==========================================

Raw records travel as JSON, which cannot carry ``NaN``, the infinities, ``-0`` or typed arrays,
and as I-JSON, which cannot carry strings with a lone surrogate either. Collectors encode those
with the tagged form documented in ``docs/proposals/W9-contract.md``; :func:`decode_js` turns it
back into the representation above and :func:`encode_js` produces it again, so that canonical
JSON and digests see the tags themselves.

A component whose JavaScript code threw is a :class:`JsError`. Only an adapter makes one, from a
raw field the contract defines for the purpose (``canMakePaymentsError``, for example);
:func:`encode_js` writes it as ``{"$js": "error", ...}`` in a report. Raw records have no tag
for it, and :func:`decode_js` refuses that one like every ``$js`` object the contract does not
define, so that no client can put an error where a library's own code would have a value.

The member name ``$digest`` is reserved for the digest form that stands in for a large value in
documents (evidence-bundle.md, visitor-report.md): :func:`decode_js` refuses a raw value that
holds an object with a ``$digest`` member, at any depth, as it refuses an unknown tag, so no
component passes for a digest; :func:`encode_js` never writes a plain object with either name.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping
from typing import Any, Final

__all__ = [
    "JS_LINE_TERMINATORS",
    "JS_REGEX_DOT",
    "JS_REGEX_SPACE",
    "JS_WHITESPACE",
    "TYPED_ARRAY_NAMES",
    "UNDEFINED",
    "JsError",
    "TypedArray",
    "as_js_number",
    "combine_surrogates",
    "decode_js",
    "encode_js",
    "escape_lone_surrogates",
    "is_integer_key",
    "js_length",
    "js_math_round",
    "js_number_to_string",
    "js_own_keys",
    "js_parse_float",
    "js_parse_int",
    "js_sort",
    "js_string",
    "js_substring",
    "js_trim",
    "js_truthy",
    "json_quote",
    "json_stringify",
    "plain_number",
    "replace_nan",
    "utf8_like_text_encoder",
    "utf16_units",
]


class _Undefined:
    """The JavaScript ``undefined`` value. A singleton; compare with ``is``."""

    _instance: _Undefined | None = None

    def __new__(cls) -> _Undefined:
        if cls._instance is None:
            cls._instance = super().__new__(cls)
        return cls._instance

    def __repr__(self) -> str:
        return "undefined"

    def __bool__(self) -> bool:
        return False

    def __reduce__(self) -> str:
        return "UNDEFINED"


UNDEFINED: Final = _Undefined()


TYPED_ARRAY_NAMES: Final = frozenset(
    {
        "Int8Array",
        "Uint8Array",
        "Uint8ClampedArray",
        "Int16Array",
        "Uint16Array",
        "Int32Array",
        "Uint32Array",
        "Float16Array",
        "Float32Array",
        "Float64Array",
    }
)
"""The typed arrays a raw value may tag: those whose elements are JavaScript numbers (W9-contract
section 1.2, the ``jsTagged`` names in schemas/visitor-report.schema.json). ``BigInt64Array`` and
``BigUint64Array`` hold BigInts, which no JSON number carries, and ``Array`` is no typed array."""


class TypedArray(list):
    """A JavaScript typed array (``Float32Array`` and friends) kept as a list of numbers.

    String conversion joins the elements like an array does; ``JSON.stringify`` turns a typed
    array into an object with index keys, which :func:`json_stringify` reproduces. ``kind`` is one
    of :data:`TYPED_ARRAY_NAMES`, so that :func:`encode_js` writes no tag the report schema
    refuses.
    """

    def __init__(self, kind: str, values: Iterable[Any]) -> None:
        if kind not in TYPED_ARRAY_NAMES:
            raise ValueError(f"not a typed array of the contract: {kind!r}")
        super().__init__(values)
        self.kind = kind

    def __repr__(self) -> str:
        return f"{self.kind}({list.__repr__(self)})"


class JsError:
    """A component whose JavaScript code threw. Libraries record the error, not a value."""

    __slots__ = ("message", "name")

    def __init__(self, name: str, message: str = "") -> None:
        self.name = name
        self.message = message

    def __repr__(self) -> str:
        return f"JsError({self.name!r}, {self.message!r})"

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, JsError) and self.name == other.name and self.message == other.message
        )

    def __hash__(self) -> int:
        return hash((self.name, self.message))


_SPECIAL_NUMBERS: Final = {
    "NaN": math.nan,
    "Infinity": math.inf,
    "-Infinity": -math.inf,
    "-0": -0.0,
}


def decode_js(value: Any) -> Any:
    """Decode a raw JSON value that may use the tagged encoding for non-JSON JavaScript values.

    Tags (objects with a ``$js`` member):

    - ``{"$js": "number", "v": "NaN" | "Infinity" | "-Infinity" | "-0"}``
    - ``{"$js": "undefined"}``
    - ``{"$js": "<TypedArrayName>", "v": [numbers or special-number strings]}``, a name in
      :data:`TYPED_ARRAY_NAMES`
    - ``{"$js": "object", "v": "<constructor name>"}`` for host objects such as ``WebGLBuffer``;
      decoded to the string ``"[object <name>]"`` that ``String(value)`` would give.
    - ``{"$js": "string", "v": [UTF-16 code units]}`` for a string that is not well-formed (a
      lone surrogate, which I-JSON forbids); decoded to a ``str`` that keeps the lone surrogates
      and joins surrogate pairs.

    Every other value is returned unchanged, with nested lists and dicts decoded recursively.

    A raw object uses ``$js`` as a member name for these tags only (W9 contract, section 1.2), so
    any other object with a ``$js`` member raises ``ValueError``: an unknown tag (``Array``,
    ``BigInt64Array`` or any other name outside :data:`TYPED_ARRAY_NAMES` included), a tag whose
    ``v`` has another shape, and ``{"$js": "error", ...}``, which is :func:`encode_js`'s form of
    a :class:`JsError` in a report and never a raw value.

    An object with a ``$digest`` member, at any depth, raises ``ValueError`` as well: that name is
    reserved for the digest form of documents (#49, 53e6920).
    """
    if isinstance(value, dict):
        if "$digest" in value:
            raise ValueError("$digest is reserved for the digest form, not a member of a raw value")
        if "$js" in value:
            return _decode_tag(value)
        return {key: decode_js(item) for key, item in value.items()}
    if isinstance(value, list):
        return [decode_js(item) for item in value]
    return value


def _decode_tag(value: Mapping[str, Any]) -> Any:
    tag, content = value["$js"], value.get("v")
    if tag == "undefined":
        return UNDEFINED
    if tag == "number":
        return _decode_number(content)
    if tag == "string":
        return _decode_string(content)
    if tag == "object":
        if not isinstance(content, str):
            raise ValueError("an object tag holds a constructor name")
        return f"[object {content}]"
    if isinstance(tag, str) and tag in TYPED_ARRAY_NAMES:
        if not isinstance(content, list):
            raise ValueError("a typed-array tag holds a list of numbers")
        return TypedArray(tag, (_decode_element(item) for item in content))
    raise ValueError(f"not a tag of a raw value: {tag!r}")


def _decode_number(value: Any) -> float:
    if isinstance(value, str) and value in _SPECIAL_NUMBERS:
        return _SPECIAL_NUMBERS[value]
    raise ValueError(f"not a special number encoding: {value!r}")


def _decode_element(value: Any) -> Any:
    """A typed-array element: a JSON number, or a special number as its string."""
    if type(value) in (int, float):
        return value
    return _decode_number(value)


def _decode_string(units: Any) -> str:
    if not isinstance(units, list) or not all(
        type(unit) is int and 0 <= unit <= 0xFFFF for unit in units
    ):
        raise ValueError("a string tag holds a list of UTF-16 code units")
    data = b"".join(unit.to_bytes(2, "big") for unit in units)
    return data.decode("utf-16-be", "surrogatepass")


_SURROGATE: Final = re.compile("[" + chr(0xD800) + "-" + chr(0xDFFF) + "]")
"""A UTF-16 surrogate code point. A str holds one for a lone surrogate, or for half of a pair
stored as two code points. One regular expression scans a long string at C speed, where a loop
over its characters takes seconds for a few MiB a client may send (adapters-w9-7)."""


def _encode_string(text: str) -> str | dict[str, Any]:
    """``text``, or the string tag when its UTF-16 form has a lone surrogate."""
    if _SURROGATE.search(text) is None:
        return text
    joined = combine_surrogates(text)  # a pair stored as two code points is well-formed
    if _SURROGATE.search(joined) is None:
        return joined
    data = utf16_units(joined)
    units = [int.from_bytes(data[i : i + 2], "big") for i in range(0, len(data), 2)]
    return {"$js": "string", "v": units}


def _encode_element(value: Any) -> Any:
    """A typed-array element: special numbers as the strings ``NaN``, ``-0``..."""
    encoded = encode_js(value)
    return encoded["v"] if isinstance(encoded, dict) else encoded


def encode_js(value: Any) -> Any:
    """The inverse of :func:`decode_js`: a JSON value, with non-JSON JavaScript values tagged.

    Use it before canonical JSON, which accepts JSON values only. ``-0`` keeps its sign. A
    :class:`JsError` becomes ``{"$js": "error", "name": ..., "message": ...}``, the one tag
    :func:`decode_js` does not read back: it is for reports, and no raw value has it. A plain object
    with a ``$js`` or ``$digest`` member raises ``ValueError``: in a report those names mark a tag
    or a digest, and nothing else.
    """
    if value is UNDEFINED:
        return {"$js": "undefined"}
    if isinstance(value, str):
        return _encode_string(value)
    if value is None or isinstance(value, bool | int):
        return value
    if isinstance(value, float):
        if math.isnan(value):
            return {"$js": "number", "v": "NaN"}
        if math.isinf(value):
            return {"$js": "number", "v": "Infinity" if value > 0 else "-Infinity"}
        if value == 0 and math.copysign(1.0, value) < 0:
            return {"$js": "number", "v": "-0"}
        return value
    if isinstance(value, TypedArray):
        return {"$js": value.kind, "v": [_encode_element(v) for v in value]}
    if isinstance(value, JsError):
        return {"$js": "error", "name": value.name, "message": value.message}
    if isinstance(value, Mapping):
        if "$js" in value or "$digest" in value:
            raise ValueError("a plain object with a $js or $digest member would pass for a tag")
        return {str(key): encode_js(item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return [encode_js(item) for item in value]
    raise TypeError(f"no JSON encoding for {type(value).__name__}")


def _is_number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def plain_number(value: Any) -> int | float:
    """``value``, a raw value that is a JavaScript number; any other, a boolean too, raises
    ``TypeError``.

    The client chose the value, so an adapter calculates with none before it passes here, or one
    of JavaScript's own conversions below (:func:`as_js_number`, :func:`js_parse_float`,
    :func:`js_parse_int`), which give a float. On another type Python's operators do something
    else: a string or a list times an integer is that many copies of it, as many as the client
    likes, and ``float`` reads a text by the Unicode version of the Python that runs it.
    """
    if not _is_number(value):
        raise TypeError(f"not a number: {type(value).__name__}")
    return value


def js_number_to_string(value: float | int) -> str:
    """``Number.prototype.toString()`` (radix 10), ECMA-262 §6.1.6.1.20.

    Python's ``repr`` already yields the shortest round-trip digits; only the layout differs.
    """
    if isinstance(value, bool):
        raise TypeError("booleans are not JavaScript numbers")
    x = float(value)
    if math.isnan(x):
        return "NaN"
    if x == 0:
        return "0"
    if x < 0:
        return "-" + js_number_to_string(-x)
    if math.isinf(x):
        return "Infinity"
    digits, n = _shortest_digits(x)
    k = len(digits)
    if k <= n <= 21:
        return digits + "0" * (n - k)
    if 0 < n <= 21:
        return digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return "0." + "0" * (-n) + digits
    exponent = n - 1
    sign = "+" if exponent >= 0 else "-"
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{mantissa}e{sign}{abs(exponent)}"


def _shortest_digits(x: float) -> tuple[str, int]:
    """Digits ``s`` and exponent ``n`` with ``x == 0.s * 10**n`` and ``s`` minimal."""
    text = repr(x)
    mantissa, _, exp = text.partition("e")
    integer, _, fraction = mantissa.partition(".")
    digits = integer + fraction
    point = len(integer) + (int(exp) if exp else 0)
    stripped = digits.lstrip("0")
    point -= len(digits) - len(stripped)
    return stripped.rstrip("0"), point


def utf16_units(text: str) -> bytes:
    """The UTF-16BE code units of ``text`` (lone surrogates kept), for JavaScript ordering."""
    return text.encode("utf-16-be", "surrogatepass")


JS_WHITESPACE: Final = "".join(
    chr(code)
    for code in (
        *(0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680),
        *range(0x2000, 0x200B),
        *(0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF),
    )
)
"""``\\s`` in a regular expression and what ``String.prototype.trim`` removes: WhiteSpace (the
space separators, tab, vertical tab, form feed, U+FEFF) and LineTerminator (ECMA-262 §12.2,
§12.3). Python's ``str.strip()`` differs: it also removes U+001C..U+001F and U+0085, and keeps
U+FEFF."""


JS_REGEX_SPACE: Final = re.escape(JS_WHITESPACE)
"""The members of ``\\s`` in a JavaScript regular expression, escaped for a Python character
class: ``[JS_REGEX_SPACE]`` is JavaScript's ``\\s`` and ``[^JS_REGEX_SPACE]`` its ``\\S``.
Python's ``\\s`` is :meth:`str.isspace`, or ASCII only under :data:`re.ASCII`."""

JS_LINE_TERMINATORS: Final = "\n\r" + chr(0x2028) + chr(0x2029)
"""JavaScript's LineTerminator characters (ECMA-262 §12.3)."""

JS_REGEX_DOT: Final = "[^" + re.escape(JS_LINE_TERMINATORS) + "]"
"""``.`` in a JavaScript regular expression without the ``s`` flag, as a Python character class:
anything but a LineTerminator. Python's ``.`` excludes ``\\n`` only."""


def js_trim(text: str) -> str:
    """``String.prototype.trim()``."""
    return text.strip(JS_WHITESPACE)


def js_length(text: str) -> int:
    """``text.length``: UTF-16 code units, so an astral character counts twice."""
    return len(utf16_units(text)) // 2


def js_substring(text: str, start: int, end: int) -> str:
    """``String.prototype.substring(start, end)`` for integer bounds. It counts UTF-16 code units,
    so a cut can split a surrogate pair and leave a lone surrogate, as in JavaScript."""
    data = utf16_units(text)
    length = len(data) // 2
    low, high = sorted((min(max(start, 0), length), min(max(end, 0), length)))
    return data[2 * low : 2 * high].decode("utf-16-be", "surrogatepass")


_INTEGER_KEY: Final = re.compile(r"0|[1-9][0-9]*")


def is_integer_key(key: str) -> bool:
    """Whether ``key`` is an array index, which JavaScript orders before other property keys.

    An array index is below 2**32 - 1 and so has at most ten digits. Longer keys are not
    converted: a client chooses the keys of a raw object, and ``int`` refuses a run of more than
    4300 digits.
    """
    return len(key) <= 10 and bool(_INTEGER_KEY.fullmatch(key)) and int(key) < 2**32 - 1


def js_own_keys(obj: Mapping[str, Any]) -> list[str]:
    """``Object.keys`` order: array-index keys ascending, then the rest in insertion order."""
    keys = list(obj.keys())
    integer_keys = sorted((k for k in keys if is_integer_key(k)), key=int)
    return integer_keys + [k for k in keys if not is_integer_key(k)]


def js_string(value: Any) -> str:
    """``String(value)``, and ``${value}`` in a template literal. A raw value becomes text through
    here only: for a list or an object Python's own ``str`` writes another text than JavaScript,
    which depends on the Unicode version of the Python that runs it."""
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if _is_number(value):
        return js_number_to_string(value)
    if isinstance(value, str):
        return value
    if isinstance(value, list | tuple):
        return ",".join(
            "" if item is None or item is UNDEFINED else js_string(item) for item in value
        )
    if isinstance(value, dict):
        return "[object Object]"
    raise TypeError(f"no JavaScript string conversion for {type(value).__name__}")


def js_truthy(value: Any) -> bool:
    """JavaScript ``ToBoolean``."""
    if value is UNDEFINED or value is None or value is False:
        return False
    if _is_number(value):
        return not (value == 0 or (isinstance(value, float) and math.isnan(value)))
    if isinstance(value, str):
        return value != ""
    return True


def js_sort(items: Iterable[Any]) -> list[Any]:
    """``Array.prototype.sort()`` without a comparator: ``undefined`` last, others by ``String``.

    The comparison uses UTF-16 code units, as JavaScript does; the sort is stable.
    """
    values = list(items)
    defined = [v for v in values if v is not UNDEFINED]
    undefined = [v for v in values if v is UNDEFINED]
    return sorted(defined, key=lambda v: utf16_units(js_string(v))) + undefined


_JSON_ESCAPES: Final = {
    0x08: "\\b",
    0x09: "\\t",
    0x0A: "\\n",
    0x0C: "\\f",
    0x0D: "\\r",
    0x22: '\\"',
    0x5C: "\\\\",
}


_JSON_SPECIAL: Final = re.compile(
    "["
    + chr(0x22)
    + re.escape(chr(0x5C))
    + chr(0x00)
    + "-"
    + chr(0x1F)
    + chr(0xD800)
    + "-"
    + chr(0xDFFF)
    + "]"
)
"""What ``QuoteJSONString`` escapes: the quote, the backslash, control characters and (after pairs
are joined) lone surrogates."""


def _json_escape(match: re.Match[str]) -> str:
    code = ord(match.group())
    return _JSON_ESCAPES.get(code) or f"\\u{code:04x}"


def json_quote(text: str) -> str:
    """``QuoteJSONString`` (ECMA-262 §25.5.2.3), including lone-surrogate escapes."""
    return '"' + _JSON_SPECIAL.sub(_json_escape, combine_surrogates(text)) + '"'


def json_stringify(value: Any) -> str | None:
    """``JSON.stringify(value)`` with no replacer or indentation.

    Returns ``None`` where JavaScript returns ``undefined`` (for ``undefined`` itself). Members
    whose value is ``undefined`` are dropped from objects and become ``null`` in arrays.
    """
    if value is UNDEFINED:
        return None
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if _is_number(value):
        return js_number_to_string(value) if math.isfinite(value) else "null"
    if isinstance(value, str):
        return json_quote(value)
    if isinstance(value, JsError):
        return "{}"
    if isinstance(value, TypedArray):
        members = (f"{json_quote(str(i))}:{json_stringify(item)}" for i, item in enumerate(value))
        return "{" + ",".join(members) + "}"
    if isinstance(value, list | tuple):
        return "[" + ",".join(_member(item) or "null" for item in value) + "]"
    if isinstance(value, dict):
        parts = []
        for key in js_own_keys(value):
            text = _member(value[key])
            if text is not None:
                parts.append(f"{json_quote(key)}:{text}")
        return "{" + ",".join(parts) + "}"
    raise TypeError(f"no JSON conversion for {type(value).__name__}")


def _member(value: Any) -> str | None:
    if callable(value) and not isinstance(value, type):
        return None
    return json_stringify(value)


_DECIMAL_LITERAL: Final = re.compile(
    r"[+-]?(?:Infinity|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)"
)
"""``StrDecimalLiteral`` (ECMA-262 §7.1.4.1): ASCII digits only, no numeric separators, and
``Infinity`` spelled exactly so. :func:`float` alone would also take ``1_000``, non-ASCII digits,
``inf`` and ``nan``."""
_NON_DECIMAL_LITERAL: Final = re.compile(
    r"0(?:[xX](?P<x>[0-9a-fA-F]+)|[oO](?P<o>[0-7]+)|[bB](?P<b>[01]+))"
)
"""``NonDecimalIntegerLiteral`` without separators. It takes no sign."""
_RADIX: Final = {"x": 16, "o": 8, "b": 2}
_DECIMAL_DIGITS: Final = re.compile(r"[0-9]*")
_HEX_DIGITS: Final = re.compile(r"[0-9a-fA-F]*")


def _integer_to_number(value: int) -> float:
    """The double nearest to ``value`` (ties to even), or an infinity past the range."""
    try:
        return float(value)
    except OverflowError:
        return math.inf if value > 0 else -math.inf


def _decimal_literal_value(literal: str) -> float:
    """The value of a ``StrDecimalLiteral``, correctly rounded as V8 and :func:`float` both do."""
    if literal.endswith("Infinity"):
        return -math.inf if literal.startswith("-") else math.inf
    return float(literal)


def _string_to_number(text: str) -> float:
    """``StringToNumber`` (ECMA-262 §7.1.4.1.1): the whole string, JavaScript whitespace (not
    Python's) around it, must be one numeric literal; an empty or all-space string is 0."""
    literal = js_trim(text)
    if not literal:
        return 0.0
    match = _NON_DECIMAL_LITERAL.fullmatch(literal)
    if match and match.lastgroup:
        return _integer_to_number(int(match.group(match.lastgroup), _RADIX[match.lastgroup]))
    if _DECIMAL_LITERAL.fullmatch(literal):
        return _decimal_literal_value(literal)
    return math.nan


def js_parse_int(value: Any, radix: int | None = None) -> float:
    """``parseInt(value, radix)`` (ECMA-262 §19.2.5) with the radix omitted (``None``) or 10.

    Leading JavaScript whitespace and one sign are skipped. Without a radix, ``0x`` or ``0X``
    after the sign switches to base 16. The run of ASCII digits that follows is read, rounded to
    the nearest double (``inf`` past the range); ``nan`` when the run is empty.
    """
    if radix not in (None, 10):
        raise ValueError(f"parseInt radix {radix!r} is not supported")
    text = js_string(value).lstrip(JS_WHITESPACE)
    sign = text[:1]
    if sign in ("+", "-"):
        text = text[1:]
    if radix is None and text[:2] in ("0x", "0X"):
        digits = _HEX_DIGITS.match(text, 2).group()
        number = _integer_to_number(int(digits, 16)) if digits else math.nan
    else:
        digits = _DECIMAL_DIGITS.match(text).group()
        # float() rounds a digit string of any length correctly and gives inf past a double, as
        # V8 does; int() would refuse more than 4300 digits.
        number = float(digits) if digits else math.nan
    return -number if sign == "-" else number


def js_parse_float(value: Any) -> float:
    """``parseFloat(value)`` (ECMA-262 §19.2.4): the longest ``StrDecimalLiteral`` after
    leading JavaScript whitespace; ``nan`` when there is none."""
    match = _DECIMAL_LITERAL.match(js_string(value).lstrip(JS_WHITESPACE))
    return _decimal_literal_value(match.group()) if match else math.nan


def replace_nan(value: Any, replacement: Any) -> Any:
    """FingerprintJS's ``replaceNaN``: swap a numeric ``NaN`` for ``replacement``."""
    if isinstance(value, float) and math.isnan(value):
        return replacement
    return value


def js_math_round(value: float) -> float:
    """``Math.round``: rounds half up (towards +Infinity), keeps ``-0`` and non-finite values."""
    if not math.isfinite(value) or value == 0 or abs(value) >= 2**52:
        return value
    floor = math.floor(value)
    result = floor + 1 if value - floor >= 0.5 else floor
    if result == 0 and value < 0:
        return -0.0
    return float(result)


def combine_surrogates(text: str) -> str:
    """Join surrogate pairs stored as two code points; lone surrogates stay as they are."""
    if _SURROGATE.search(text) is None:
        return text
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def escape_lone_surrogates(text: str) -> str:
    """``text`` made well-formed for I-JSON: a lone surrogate becomes the six characters
    backslash, ``u`` and four lowercase hex digits, the escape ``JSON.stringify`` writes for it.

    For text about raw values rather than the values themselves (a gap's field names a blob
    reference or a WebGL extension name the client sent). Well-formed text comes back unchanged;
    a pair stored as two code points is joined.
    """
    return _SURROGATE.sub(
        lambda match: f"{chr(0x5C)}u{ord(match.group()):04x}", combine_surrogates(text)
    )


def utf8_like_text_encoder(text: str) -> bytes:
    """``new TextEncoder().encode(text)``: UTF-8, lone surrogates replaced by U+FFFD."""
    return _SURROGATE.sub(chr(0xFFFD), combine_surrogates(text)).encode("utf-8")


def as_js_number(value: Any) -> float:
    """``Number(value)``, ECMA-262 ``ToNumber`` (§7.1.4): strings by ``StringToNumber``, arrays
    and objects by the string ``ToPrimitive`` gives them (``[5]`` is 5, ``{}`` is ``nan``)."""
    if value is None:
        return 0.0
    if value is UNDEFINED:
        return math.nan
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, int):
        return _integer_to_number(value)
    if isinstance(value, float):
        return value
    if isinstance(value, str):
        return _string_to_number(value)
    if isinstance(value, list | tuple | dict):
        return _string_to_number(js_string(value))
    return math.nan
