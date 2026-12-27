"""The command line of the worker."""

from __future__ import annotations

import argparse
import logging
import os
import signal
import sys
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Final

from nunchi_analysis.worker.client import ConfigError, Server
from nunchi_analysis.worker.dataset import ORIGINS
from nunchi_analysis.worker.service import FAST_TIMEOUT, MIB, Settings, Worker

__all__ = ["main"]

TOKEN_ENV: Final = "NUNCHI_ADMIN_TOKEN"
URL_ENV: Final = "NUNCHI_ADMIN_URL"
DATABASE_ENVS: Final = {"clickhouse": "NUNCHI_CLICKHOUSE_URL", "postgres": "NUNCHI_POSTGRES_URL"}
"""Where the URLs of the databases come from (``--clickhouse-url-file``, ``--postgres-url-file``
otherwise): they hold a password."""
MIN_GIVE_UP: Final = 60.0
"""The least that ``--give-up-after`` may be: a server that is there again is asked up to ten
seconds later, and may take half a minute for its answer."""

log = logging.getLogger(__name__)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nunchi-analysis-worker",
        description="Analyses the bundles of a Nunchi capture server through its admin API.",
        epilog=f"A bearer token comes from --token-file or the environment variable {TOKEN_ENV}.",
        allow_abbrev=False,
    )
    server = parser.add_argument_group("the capture server")
    server.add_argument(
        "--admin-url",
        metavar="URL",
        default=os.environ.get(URL_ENV),
        help="the admin listener, http://127.0.0.1:PORT or https://HOST:PORT; plain HTTP is for "
        f"loopback addresses only (default: the environment variable {URL_ENV})",
    )
    server.add_argument("--token-file", type=Path, metavar="FILE", help="holds the bearer token")
    server.add_argument(
        "--ca-file", type=Path, metavar="FILE", help="the PEM CA certificates to trust"
    )
    server.add_argument(
        "--client-cert", type=Path, metavar="FILE", help="PEM client certificate chain (mutual TLS)"
    )
    server.add_argument(
        "--client-key", type=Path, metavar="FILE", help="PEM private key of --client-cert"
    )
    server.add_argument(
        "--give-up-after",
        type=float,
        metavar="SECONDS",
        help="end with status 1 after so long without a connection to the server (default: never)",
    )
    work = parser.add_argument_group("the work")
    work.add_argument(
        "--state-dir",
        type=Path,
        metavar="DIR",
        help="keeps the index of contributed sessions across restarts; without it the index is "
        "in memory, and built anew from their bundles",
    )
    work.add_argument(
        "--work-dir",
        type=Path,
        metavar="DIR",
        help="holds each bundle while it is analysed; best on a memory file system (default: "
        "below the system's temporary directory)",
    )
    work.add_argument(
        "--jobs",
        type=int,
        default=2,
        metavar="N",
        help="bundles analysed at once, besides one slow one (default: %(default)s)",
    )
    work.add_argument(
        "--timeout",
        type=float,
        default=60.0,
        metavar="SECONDS",
        help="the most time for one bundle (default: %(default)s)",
    )
    work.add_argument(
        "--memory-mib",
        type=int,
        default=2048,
        metavar="N",
        help="the most memory for one bundle, on Linux; 0 for no limit (default: %(default)s)",
    )
    work.add_argument(
        "--max-bundle-mib",
        type=int,
        default=128,
        metavar="N",
        help="the largest bundle that is analysed (default: %(default)s)",
    )
    dataset = parser.add_argument_group("the dataset")
    dataset.add_argument(
        "--dataset-label",
        default="Nunchi research dataset",
        metavar="TEXT",
        help="what reports call the dataset (default: %(default)s)",
    )
    dataset.add_argument(
        "--dataset-origin",
        choices=sorted(ORIGINS),
        default="opt-in",
        help="opt-in for a server with -origin visitor, else its origin (default: %(default)s)",
    )
    databases = parser.add_argument_group(
        "copies of the dataset (docs/adr/0009-analytical-storage.md)",
        "A URL holds a password: give it in a file or in the environment variable named.",
    )
    databases.add_argument(
        "--clickhouse-url-file",
        type=Path,
        metavar="FILE",
        help="holds http(s)://user:password@host:8123/database: sessions, signal digests and "
        f"values go there (or {DATABASE_ENVS['clickhouse']})",
    )
    databases.add_argument(
        "--postgres-url-file",
        type=Path,
        metavar="FILE",
        help="holds postgresql://user:password@host/database?sslmode=verify-full: sessions, "
        "visitors and anomalies go there; needs nunchi-analysis[postgres] "
        f"(or {DATABASE_ENVS['postgres']})",
    )
    parser.add_argument(
        "--log-level", choices=["debug", "info", "warning", "error"], default="info"
    )
    return parser


def _token(file: Path | None) -> str | None:
    """The bearer token, taken out of the environment: the child processes have no use for it."""
    from_env = os.environ.pop(TOKEN_ENV, "").strip()
    if file is None:
        return from_env or None
    if from_env:
        raise ConfigError(f"give the token in --token-file or {TOKEN_ENV}, not both")
    try:
        token = file.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError) as error:
        raise ConfigError(f"the token file cannot be read: {type(error).__name__}") from None
    if not token:
        raise ConfigError("the token file is empty")
    return token


def _secret(file: Path | None, env: str, what: str) -> str | None:
    """A value from a file or, taken out of it, the environment: the child processes have no use
    for it."""
    from_env = os.environ.pop(env, "").strip()
    if file is None:
        return from_env or None
    if from_env:
        raise ConfigError(f"give the {what} in a file or {env}, not both")
    try:
        value = file.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError) as error:
        raise ConfigError(f"the {what} file cannot be read: {type(error).__name__}") from None
    if not value:
        raise ConfigError(f"the {what} file is empty")
    return value


def _settings(arguments: argparse.Namespace) -> Settings:
    token = _token(arguments.token_file)
    databases = {
        name: url
        for name, env in DATABASE_ENVS.items()
        if (url := _secret(getattr(arguments, f"{name}_url_file"), env, f"{name} URL"))
    }
    if not arguments.admin_url:
        raise ConfigError(f"give the admin listener in --admin-url or {URL_ENV}")
    for name in ("jobs", "max_bundle_mib", "timeout"):
        if getattr(arguments, name) <= 0:
            raise ConfigError(f"--{name.replace('_', '-')} must be positive")
    if arguments.memory_mib < 0:
        raise ConfigError("--memory-mib must not be negative")
    give_up = float("inf") if arguments.give_up_after is None else arguments.give_up_after
    if not give_up >= MIN_GIVE_UP:
        raise ConfigError(f"--give-up-after must be at least {MIN_GIVE_UP:.0f} seconds")
    server = Server.at(
        arguments.admin_url,
        token=token,
        ca_file=arguments.ca_file,
        client_cert=arguments.client_cert,
        client_key=arguments.client_key,
    )
    return Settings(
        server=server,
        state_dir=arguments.state_dir,
        work_dir=arguments.work_dir,
        jobs=arguments.jobs,
        memory=arguments.memory_mib * MIB,
        max_bundle=arguments.max_bundle_mib * MIB,
        timeout=arguments.timeout,
        fast_timeout=min(arguments.timeout, FAST_TIMEOUT),
        label=arguments.dataset_label,
        origin=arguments.dataset_origin,
        give_up=give_up,
        databases=databases,
    )


def main(argv: Sequence[str] | None = None) -> int:
    """Runs the worker until SIGTERM or SIGINT. Returns the exit status: 0, 1 when it could not
    go on, 2 for settings it does not start with."""
    parser = _parser()
    arguments = parser.parse_args(argv)
    handler = logging.StreamHandler(sys.stderr)
    formatter = logging.Formatter("%(asctime)sZ %(levelname)s %(message)s", "%Y-%m-%dT%H:%M:%S")
    formatter.converter = time.gmtime
    handler.setFormatter(formatter)
    logging.basicConfig(level=arguments.log_level.upper(), handlers=[handler], force=True)
    try:
        worker = Worker(_settings(arguments))
    except ConfigError as error:
        print(f"nunchi-analysis-worker: {error}", file=sys.stderr)
        return 2
    for name in ("SIGTERM", "SIGINT", "SIGBREAK"):  # the last one is Windows's
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), lambda *_: worker.stop())
    return worker.run()
