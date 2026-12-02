# Ports the hash functions of FingerprintJS 5.3.0 (Copyright (c) 2025 FingerprintJS, Inc),
# ThumbmarkJS 1.13.0 (Copyright (c) 2024 Ilkka) and murmurhash-js 1.0.0 (Copyright (c) 2011 Gary
# Court), each under the MIT License; their texts are in THIRD_PARTY_LICENSES.md next to this
# module.
"""MurmurHash3 variants exactly as the target JavaScript libraries compute them.

The three libraries hash the same algorithm family in three incompatible ways:

- FingerprintJS: MurmurHash3 x64 128-bit over UTF-8, printed as two big-endian 64-bit halves.
- ThumbmarkJS: MurmurHash3 x86 128-bit over UTF-8, printed as the little-endian bytes of the four
  32-bit state words.
- ClientJS (``murmurhash-js``): MurmurHash3 x86 32-bit over the low byte of every UTF-16 code
  unit, returned as an unsigned integer.

``TextEncoder`` replaces lone surrogates with U+FFFD; the UTF-8 based variants do the same.
"""

from __future__ import annotations

import struct

from nunchi_analysis.adapters.jsvalue import combine_surrogates, utf8_like_text_encoder

__all__ = ["murmur3_x64_128_hex", "murmur3_x86_32_latin1", "murmur3_x86_128_le_hex"]

_M64 = 0xFFFFFFFFFFFFFFFF
_M32 = 0xFFFFFFFF


def _rotl64(x: int, r: int) -> int:
    return ((x << r) | (x >> (64 - r))) & _M64


def _fmix64(k: int) -> int:
    k ^= k >> 33
    k = (k * 0xFF51AFD7ED558CCD) & _M64
    k ^= k >> 33
    k = (k * 0xC4CEB9FE1A85EC53) & _M64
    k ^= k >> 33
    return k


def murmur3_x64_128_hex(text: str, seed: int = 0) -> str:
    """FingerprintJS ``x64hash128``: MurmurHash3_x64_128 of the UTF-8 bytes, 32 hex digits."""
    data = utf8_like_text_encoder(text)
    c1, c2 = 0x87C37B91114253D5, 0x4CF5AD432745937F
    h1 = h2 = seed & _M32
    length = len(data)
    blocks = length // 16
    for i in range(blocks):
        k1, k2 = struct.unpack_from("<QQ", data, i * 16)
        k1 = (k1 * c1) & _M64
        k1 = _rotl64(k1, 31)
        k1 = (k1 * c2) & _M64
        h1 ^= k1
        h1 = _rotl64(h1, 27)
        h1 = (h1 + h2) & _M64
        h1 = (h1 * 5 + 0x52DCE729) & _M64
        k2 = (k2 * c2) & _M64
        k2 = _rotl64(k2, 33)
        k2 = (k2 * c1) & _M64
        h2 ^= k2
        h2 = _rotl64(h2, 31)
        h2 = (h2 + h1) & _M64
        h2 = (h2 * 5 + 0x38495AB5) & _M64
    tail = data[blocks * 16 :]
    k1 = k2 = 0
    for i in range(len(tail) - 1, 7, -1):
        k2 ^= tail[i] << ((i - 8) * 8)
    if len(tail) > 8:
        k2 = (k2 * c2) & _M64
        k2 = _rotl64(k2, 33)
        k2 = (k2 * c1) & _M64
        h2 ^= k2
    for i in range(min(len(tail), 8) - 1, -1, -1):
        k1 ^= tail[i] << (i * 8)
    if tail:
        k1 = (k1 * c1) & _M64
        k1 = _rotl64(k1, 31)
        k1 = (k1 * c2) & _M64
        h1 ^= k1
    h1 ^= length
    h2 ^= length
    h1 = (h1 + h2) & _M64
    h2 = (h2 + h1) & _M64
    h1 = _fmix64(h1)
    h2 = _fmix64(h2)
    h1 = (h1 + h2) & _M64
    h2 = (h2 + h1) & _M64
    return f"{h1:016x}{h2:016x}"


def _rotl32(x: int, r: int) -> int:
    return ((x << r) | (x >> (32 - r))) & _M32


def _fmix32(h: int) -> int:
    h ^= h >> 16
    h = (h * 0x85EBCA6B) & _M32
    h ^= h >> 13
    h = (h * 0xC2B2AE35) & _M32
    h ^= h >> 16
    return h


def murmur3_x86_128_le_hex(text: str, seed: int = 0) -> str:
    """ThumbmarkJS ``hash``: MurmurHash3_x86_128 of the UTF-8 bytes, state words as LE bytes."""
    data = utf8_like_text_encoder(text)
    c1, c2, c3, c4 = 0x239B961B, 0xAB0E9789, 0x38B34AE5, 0xA1E38B93
    h1 = h2 = h3 = h4 = seed & _M32
    length = len(data)
    blocks = length // 16
    for i in range(blocks):
        k1, k2, k3, k4 = struct.unpack_from("<IIII", data, i * 16)
        k1 = (k1 * c1) & _M32
        k1 = _rotl32(k1, 15)
        k1 = (k1 * c2) & _M32
        h1 ^= k1
        h1 = _rotl32(h1, 19)
        h1 = (h1 + h2) & _M32
        h1 = (h1 * 5 + 0x561CCD1B) & _M32
        k2 = (k2 * c2) & _M32
        k2 = _rotl32(k2, 16)
        k2 = (k2 * c3) & _M32
        h2 ^= k2
        h2 = _rotl32(h2, 17)
        h2 = (h2 + h3) & _M32
        h2 = (h2 * 5 + 0x0BCAA747) & _M32
        k3 = (k3 * c3) & _M32
        k3 = _rotl32(k3, 17)
        k3 = (k3 * c4) & _M32
        h3 ^= k3
        h3 = _rotl32(h3, 15)
        h3 = (h3 + h4) & _M32
        h3 = (h3 * 5 + 0x96CD1C35) & _M32
        k4 = (k4 * c4) & _M32
        k4 = _rotl32(k4, 18)
        k4 = (k4 * c1) & _M32
        h4 ^= k4
        h4 = _rotl32(h4, 13)
        h4 = (h4 + h1) & _M32
        h4 = (h4 * 5 + 0x32AC3B17) & _M32
    tail = data[blocks * 16 :]
    words = [0, 0, 0, 0]
    for i, byte in enumerate(tail):
        words[i // 4] ^= byte << ((i % 4) * 8)
    n = len(tail)
    if n > 12:
        k4 = (words[3] * c4) & _M32
        k4 = _rotl32(k4, 18)
        h4 ^= (k4 * c1) & _M32
    if n > 8:
        k3 = (words[2] * c3) & _M32
        k3 = _rotl32(k3, 17)
        h3 ^= (k3 * c4) & _M32
    if n > 4:
        k2 = (words[1] * c2) & _M32
        k2 = _rotl32(k2, 16)
        h2 ^= (k2 * c3) & _M32
    if n > 0:
        k1 = (words[0] * c1) & _M32
        k1 = _rotl32(k1, 15)
        h1 ^= (k1 * c2) & _M32
    h1 ^= length
    h2 ^= length
    h3 ^= length
    h4 ^= length
    h1 = (h1 + h2 + h3 + h4) & _M32
    h2 = (h2 + h1) & _M32
    h3 = (h3 + h1) & _M32
    h4 = (h4 + h1) & _M32
    h1, h2, h3, h4 = _fmix32(h1), _fmix32(h2), _fmix32(h3), _fmix32(h4)
    h1 = (h1 + h2 + h3 + h4) & _M32
    h2 = (h2 + h1) & _M32
    h3 = (h3 + h1) & _M32
    h4 = (h4 + h1) & _M32
    return struct.pack("<IIII", h1, h2, h3, h4).hex()


def murmur3_x86_32_latin1(text: str, seed: int = 0) -> int:
    """``murmurhash3_32_gc`` from murmurhash-js: each UTF-16 code unit contributes its low byte."""
    units = combine_surrogates(text).encode("utf-16-le", "surrogatepass")
    data = bytes(units[i] for i in range(0, len(units), 2))
    c1, c2 = 0xCC9E2D51, 0x1B873593
    h1 = seed & _M32
    length = len(data)
    blocks = length // 4
    for i in range(blocks):
        (k1,) = struct.unpack_from("<I", data, i * 4)
        k1 = (k1 * c1) & _M32
        k1 = _rotl32(k1, 15)
        k1 = (k1 * c2) & _M32
        h1 ^= k1
        h1 = _rotl32(h1, 13)
        h1 = (h1 * 5 + 0xE6546B64) & _M32
    tail = data[blocks * 4 :]
    k1 = 0
    for i, byte in enumerate(tail):
        k1 ^= byte << (i * 8)
    if tail:
        k1 = (k1 * c1) & _M32
        k1 = _rotl32(k1, 15)
        k1 = (k1 * c2) & _M32
        h1 ^= k1
    h1 ^= length
    return _fmix32(h1)
