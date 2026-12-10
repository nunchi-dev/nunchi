"""Text from a bundle, made safe to print on a terminal."""

from __future__ import annotations

__all__ = ["printable", "printable_lines"]


def printable(text: str) -> str:
    """``text`` with every character a terminal acts on (control and format characters, such as
    ESC, CR, a line feed or a bidirectional override) written as an escape. A bundle is untrusted
    input: a path, a media type, a record id or a problem detail taken from it must not move the
    cursor, start a line of its own or rewrite the verdict printed next to it."""
    if text.isprintable():
        return text
    return "".join(
        char if char.isprintable() else char.encode("unicode_escape").decode("ascii")
        for char in text
    )


def printable_lines(text: str) -> str:
    """``text`` of several lines, each :func:`printable`. For output of local programs, such as a
    Docker build or a traceback; a bundle's text must not start a line of its own."""
    return "\n".join(printable(line) for line in text.split("\n"))
