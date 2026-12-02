"""Pinned-browser runner: regenerates raw values in an environment from ``repro/envs/``.

``host`` builds and starts the pinned container image; ``driver`` runs inside it. Runs target the
runner's own loopback test page only (ADR 0004).
"""
