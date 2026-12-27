"""``nunchi``: reproducibility commands (verify, recompute, diff, replay, run, golden, probe).

Exit status: 0 when everything matches, 1 when a comparison or verification failed, 2 for usage
and environment errors.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import uuid
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from nunchi_repro import __version__
from nunchi_repro.archive import MAX_ARCHIVE_BYTES, archive_kind
from nunchi_repro.assemble import assemble, reingest
from nunchi_repro.bundle import Bundle, BundleError, client_part, decode_public_key
from nunchi_repro.canonical import canonical_json
from nunchi_repro.diff import diff_bundles, json_changes
from nunchi_repro.envspec import EnvSpec, EnvSpecError, check_network, check_observed
from nunchi_repro.golden import GoldenError, compare, golden_set, load_fixtures, write_fixtures
from nunchi_repro.linkage import (
    AnalysisMatcher,
    ExactMatcher,
    VersionAgnosticMatcher,
    evaluate,
    exact_fingerprint,
)
from nunchi_repro.probes import ProbeError, ScriptProbe
from nunchi_repro.recompute import default_producers, parse_algorithm_overrides, recompute
from nunchi_repro.runner.host import (
    RunnerError,
    ensure_image,
    find_image,
    find_repo_root,
    run_job,
    run_local_job,
    sdk_build,
    sdk_payload,
)
from nunchi_repro.simulate import CohortSpec, SimulationError, generate
from nunchi_repro.terminal import printable, printable_lines

EXIT_OK, EXIT_MISMATCH, EXIT_ERROR = 0, 1, 2
SDK_PROBE = {"kind": "sdk", "name": "sdk", "contexts": ["window", "worker"], "consentTier": "T1"}


def _print_json(value: Any) -> None:
    print(json.dumps(value, indent=2, ensure_ascii=False))


def _public_key(text: str | None) -> bytes | None:
    """``--pubkey`` as ``nunchi-replay verify -pubkey`` reads it: a file holding the key, or the
    key itself, in hex or base64."""
    if not text:
        return None
    path = Path(text)
    if path.is_file():
        text = path.read_text(encoding="utf-8", errors="replace").strip()
    try:
        return decode_public_key(text)
    except BundleError as error:
        raise BundleError(f"--pubkey: {error}, or a file holding one") from error


def cmd_verify(args: argparse.Namespace) -> int:
    public_key = _public_key(args.pubkey)
    report = Bundle.open(args.bundle, max_bytes=args.max_bytes).verify(public_key)
    if args.json:
        _print_json(
            {
                "ok": report.ok,
                "files": report.files,
                "merkleRoot": report.merkle_root,
                "signature": report.signature,
                **({"keyId": report.key_id} if report.key_id else {}),
                "problems": [str(p) for p in report.problems],
            }
        )
    else:
        for problem in report.problems:
            print(printable(str(problem)))
        signature = report.signature
        if report.key_id:
            signature += f" (key {printable(report.key_id)})"
        print(
            f"{'ok' if report.ok else 'FAILED'}: {report.files} files, "
            f"merkle root {report.merkle_root}, signature {signature}"
        )
    return EXIT_OK if report.ok else EXIT_MISMATCH


def cmd_recompute(args: argparse.Namespace) -> int:
    bundle = Bundle.open(args.bundle, max_bytes=args.max_bytes)
    producers = default_producers(args.replay_bin)
    overrides = parse_algorithm_overrides(args.algo)
    report = recompute(bundle, producers, algorithms=overrides, out=args.out)
    if args.json:
        _print_json(report.to_json() | {"ok": report.ok(strict=args.strict)})
    else:
        print(report.render())
    return EXIT_OK if report.ok(strict=args.strict) else EXIT_MISMATCH


def cmd_diff(args: argparse.Namespace) -> int:
    result = diff_bundles(
        Bundle.open(args.before, max_bytes=args.max_bytes),
        Bundle.open(args.after, max_bytes=args.max_bytes),
        include_timing=args.include_timing,
    )
    if args.json:
        _print_json(result.to_json())
    else:
        print(result.render())
    return EXIT_OK if result.identical else EXIT_MISMATCH


def cmd_replay(args: argparse.Namespace) -> int:
    """Re-ingests the envelopes and compares what a replay rebuilds: the client part."""
    bundle = Bundle.open(args.bundle, max_bytes=args.max_bytes)
    writer = reingest(bundle)
    rebuilt = writer.manifest()
    if args.out:
        writer.write(args.out)
        print(f"wrote {args.out}")
    stored_part = client_part(bundle.manifest)
    changes = json_changes(stored_part, client_part(rebuilt))
    summary = f"re-ingested {len(stored_part['segments'])} segment(s)"
    if not changes:
        print(f"{summary}: client part identical ({len(stored_part['files'])} files)")
        return EXIT_OK
    for change in changes:
        print(printable(change.describe()))
    print(f"{summary}: the rebuilt client part differs from the stored one")
    return EXIT_MISMATCH


class _Context:
    """Paths and the pinned image shared by the run, golden and probe commands."""

    def __init__(self, args: argparse.Namespace) -> None:
        self.repo = find_repo_root(args.repo)
        self.env = EnvSpec.load(args.env)
        self.env.require_runner()
        # Runner local-playwright uses the host's browsers: no image.
        self.image = (
            None
            if self.env.runner == "local-playwright"
            else find_image(self.env, self.repo / "repro" / "images")
        )
        self.docker = args.docker
        self.python = getattr(args, "python", "python3")
        self.sdk_dist = args.sdk_dist or self.repo / "packages" / "sdk" / "dist"
        self.image_id = ""

    @property
    def image_tag(self) -> str | None:
        return self.image.tag if self.image else None

    def ensure_image(self) -> str:
        if self.image is not None:
            self.image_id = ensure_image(self.image, docker=self.docker)
        return self.image_id

    def run(self, probes: Sequence[dict[str, Any]], runs: int, vendor: Path | None = None) -> dict:
        if self.image is None:
            result = run_local_job(
                self.env,
                repo_root=self.repo,
                probes=probes,
                runs=runs,
                sdk_dist=self.sdk_dist,
                vendor=vendor,
                python=self.python,
            )
        else:
            self.ensure_image()
            result = run_job(
                self.env,
                self.image,
                self.image.tag,
                repo_root=self.repo,
                probes=probes,
                runs=runs,
                sdk_dist=self.sdk_dist,
                vendor=vendor,
                docker=self.docker,
            )
        for run in result["runs"]:
            drift = check_observed(self.env, run["envCheck"])
            if run.get("network"):
                print(f"run {run['index']} network: {describe_network(run['network'])}")
                warning = network_warning(run["network"])
                if warning:
                    print(f"warning: run {run['index']}: {warning}", file=sys.stderr)
            drift += check_network(self.env, run.get("network", {}))
            if drift:
                raise EnvSpecError(
                    f"run {run['index']}: the browser does not honour {self.env.name}: "
                    + "; ".join(drift)
                )
        return result

    def provenance(self, runtime: dict[str, Any]) -> dict[str, Any]:
        """Environment provenance; free of timestamps so that regeneration is byte-stable."""
        return {
            "env": self.env.name,
            "image": {"tag": self.image_tag, "id": self.image_id, "info": runtime.get("image")},
            "browser": {"engine": self.env.engine, "version": runtime["browserVersion"]},
            "playwright": runtime["playwright"],
            "generatedBy": f"nunchi-repro {__version__} (nunchi golden --update)",
        }


def network_warning(measured: dict[str, Any]) -> str | None:
    """Why a run's TCP summary covers fewer connections than it timed, or None."""
    tcp = measured.get("serverTcp") or {}
    expected, count = tcp.get("expected"), tcp.get("connections")
    if expected is None or count is None or count >= expected:
        return None
    return (
        f"the server recorded {count} of {expected} timed connections; "
        "the others did not finish within 5 s"
    )


def describe_network(measured: dict[str, Any]) -> str:
    """One line of what a run measured of its network, for logs that show the margins."""
    parts = []
    if measured.get("fetchMedianMs") is not None:
        times = measured.get("fetchTimesMs") or []
        spread = f", {min(times):.1f}-{max(times):.1f}" if times else ""
        parts.append(f"fetch median {measured['fetchMedianMs']:.1f} ms{spread}")
    tcp = measured.get("serverTcp") or {}
    if tcp:
        rtt = tcp.get("rttMedianMs")
        count = tcp.get("connections")
        expected = tcp.get("expected")
        missing = expected is not None and count is not None and count < expected
        parts.append(
            f"server TCP {f'{count} of {expected}' if missing else count} connections, RTT median "
            f"{rtt if rtt is None else round(rtt, 3)} ms, MSS {tcp.get('mss')}, "
            f"{tcp.get('totalRetrans')} retransmissions"
        )
    if "proxyConnections" in measured:
        parts.append(f"proxy {measured['proxyConnections']} connections")
    if measured.get("qdisc"):
        parts.append(f"qdisc {printable(str(measured['qdisc']))!r}")
    return "; ".join(parts) or "nothing measured"


def parse_plan(text: str) -> list[tuple[str, list[str] | None]]:
    """``full,delta:env.navigator+env.screen,heartbeat`` -> one (mode, signals) per page run."""
    steps: list[tuple[str, list[str] | None]] = []
    for part in text.split(","):
        mode, _, signals = part.strip().partition(":")
        if mode not in {"full", "delta", "heartbeat"}:
            raise ValueError(f"--plan: unknown mode {mode!r}")
        if mode == "delta" and not signals:
            raise ValueError("--plan: delta steps name their signals, e.g. delta:env.navigator")
        if mode != "delta" and signals:
            raise ValueError(f"--plan: only delta steps take signals, got {part!r}")
        steps.append((mode, signals.split("+") if signals else None))
    if not steps or steps[0][0] != "full":
        raise ValueError("--plan starts with a full step")
    return steps


def cmd_image(args: argparse.Namespace) -> int:
    """Prints the content tag of the env's pinned image; with --build, builds it if missing."""
    repo = find_repo_root(args.repo)
    image = find_image(EnvSpec.load(args.env), repo / "repro" / "images")
    if args.build:
        ensure_image(image, docker=args.docker)
    print(image.tag)
    return EXIT_OK


def cmd_run(args: argparse.Namespace) -> int:
    steps = parse_plan(args.plan) if args.plan else None
    # Without --plan each run is a bundle of its own: one run may go to an archive, several go to
    # run-N directories under --out. Refused before a browser starts.
    single_archive = steps is None and archive_kind(args.out) is not None
    if single_archive and args.runs != 1:
        raise ValueError(
            f"{args.out}: --runs {args.runs} writes {args.runs} bundles, so --out names a "
            "directory; an archive takes one run or a --plan"
        )
    ctx = _Context(args)
    sdk = sdk_build(ctx.sdk_dist, ctx.repo / "packages" / "sdk" / "package.json")
    result = ctx.run([SDK_PROBE], len(steps) if steps else args.runs)
    runtime = result["runtime"]
    server = {"version": f"nunchi-repro {__version__}", "buildHash": "dev"}
    env = ctx.env.resolved(runtime["browserVersion"], ctx.image_tag)
    outputs = [run["probes"]["sdk"]["output"] for run in result["runs"]]
    if steps is None:
        if not single_archive:
            args.out.mkdir(parents=True, exist_ok=True)
        for index, output in enumerate(outputs, start=1):
            payload = sdk_payload(output, sdk=sdk, origin=result["origin"])
            writer = assemble(
                [payload], received_at=[payload["finishedAt"]], origin="lab", server=server, env=env
            )
            target = args.out if single_archive else args.out / f"run-{index}"
            writer.write(target)
            print(f"wrote {target}")
        return EXIT_OK
    # One session over several page runs: a returning browser following collection plans.
    sid = f"lab_{uuid.uuid4().hex[:16]}"
    payloads = []
    for output, (mode, signals) in zip(outputs, steps, strict=True):
        payload = sdk_payload(
            output, sdk=sdk, origin=result["origin"], mode=mode, sid=sid, signals=signals
        )
        if mode != "full":
            payload["planId"] = f"p_{uuid.uuid4().hex[:16]}"
        payloads.append(payload)
    writer = assemble(
        payloads,
        received_at=[payload["finishedAt"] for payload in payloads],
        origin="lab",
        server=server,
        env=env,
    )
    writer.write(args.out)
    print(f"wrote {args.out} ({len(payloads)} segments)")
    return EXIT_OK


def cmd_golden(args: argparse.Namespace) -> int:
    ctx = _Context(args)
    fixtures = (args.fixtures or ctx.repo / "repro" / "fixtures" / "golden") / ctx.env.name
    result = ctx.run([SDK_PROBE], args.runs)
    outputs = [run["probes"]["sdk"]["output"]["outputs"] for run in result["runs"]]
    # Runs on one host are compared in full: a member that HOST_DEPENDENT_RAW leaves out of the
    # fixtures, because it differs between hosts, must still be the same on this one.
    sets = [golden_set(output, engine=ctx.env.engine, host_dependent=True) for output in outputs]
    first = sets[0]
    unstable = False
    for index, observed in enumerate(sets[1:], start=2):
        if observed.digests() != first.digests():
            unstable = True
            for key in sorted(first.records.keys() | observed.records.keys()):
                a, b = first.records.get(key), observed.records.get(key)
                if a is None or b is None or a.digest != b.digest:
                    print(f"NONDETERMINISTIC {key[0]} [{key[1]}] (run 1 vs run {index})")
                    if a and b:
                        for change in json_changes(a.record, b.record):
                            print("  " + change.describe())
    print(
        f"{len(sets)} run(s): {len(first.records)} golden records, "
        f"{'NOT identical' if unstable else 'identical'} across runs; "
        f"{len(first.pending)} golden signals pending (no collector yet)"
    )
    if unstable:
        return EXIT_MISMATCH
    # What the fixtures hold: without the members that depend on the host CPU.
    golden = golden_set(outputs[0], engine=ctx.env.engine)
    for key, record in sorted(golden.records.items()):
        print(f"  {key[0]} [{key[1]}] sha256 {record.digest}")
    if args.update:
        written = write_fixtures(fixtures, golden, ctx.provenance(result["runtime"]))
        print(f"updated {len(written)} fixture(s) in {fixtures}")
        return EXIT_OK
    comparison = compare(load_fixtures(fixtures), golden)
    print(comparison.render())
    return EXIT_OK if comparison.ok else EXIT_MISMATCH


def cmd_probe(args: argparse.Namespace) -> int:
    ctx = _Context(args)
    probe = ScriptProbe.load(args.script)
    cache = args.cache or ctx.repo / "repro" / ".cache" / "probes"
    vendor = cache.parent / "vendor"
    probe.extract(probe.fetch(cache), vendor)
    result = ctx.run([probe.job()], args.runs, vendor=vendor)
    outputs = [run["probes"][probe.name] for run in result["runs"]]
    values = [canonical_json(output["output"]) for output in outputs]
    identical = len(set(values)) == 1
    for index, output in enumerate(outputs[1:], start=2):
        for change in json_changes(outputs[0]["output"], output["output"]):
            print(f"NONDETERMINISTIC run 1 vs run {index}: {change.describe()}")
    vector = {
        "probe": probe.job()["package"] | {"name": probe.name},
        "env": ctx.env.name,
        "browser": result["runtime"]["browserVersion"],
        "image": ctx.image_tag,
        "runs": len(outputs),
        "identicalAcrossRuns": identical,
        "output": outputs[0]["output"],
    }
    text = json.dumps(vector, indent=2, ensure_ascii=False) + "\n"
    if args.out:
        args.out.write_text(text, encoding="utf-8", newline="\n")
        print(f"wrote {args.out} ({len(outputs)} runs, identical: {identical})")
    else:
        sys.stdout.write(text)
    return EXIT_OK if identical else EXIT_MISMATCH


SYNTHETIC_SERVER = {"version": f"nunchi-repro {__version__}", "buildHash": "synthetic"}
MATCHERS = {
    "exact": ExactMatcher,
    "version-agnostic": VersionAgnosticMatcher,
    "analysis-browserfp": AnalysisMatcher,
}


def _write_lines(path: Path, lines: Sequence[str]) -> bytes:
    data = "".join(line + "\n" for line in lines).encode("utf-8")
    path.write_bytes(data)
    return data


def cmd_simulate(args: argparse.Namespace) -> int:
    spec = CohortSpec.load(args.spec)
    visits = generate(spec, browsers=args.browsers, seed=args.seed)
    args.out.mkdir(parents=True, exist_ok=True)
    payloads = _write_lines(
        args.out / "payloads.jsonl", [canonical_json(v.payload) for v in visits]
    )
    _write_lines(args.out / "truth.jsonl", [canonical_json(v.truth()) for v in visits])
    summary = {
        "cohort": spec.name,
        "illustrative": bool(spec.source.get("illustrative", False)),
        "origin": "synthetic",
        "seed": args.seed,
        "browsers": args.browsers,
        "visits": len(visits),
        "payloadsSha256": hashlib.sha256(payloads).hexdigest(),
    }
    (args.out / "cohort.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    if args.bundles:
        for visit in visits:
            writer = assemble(
                [visit.payload],
                received_at=[visit.payload["finishedAt"]],
                origin="synthetic",
                server=SYNTHETIC_SERVER,
            )
            writer.write(args.out / "bundles" / visit.payload["sid"])
    print(
        f"wrote {len(visits)} visits of {args.browsers} synthetic browsers to {args.out} "
        f"(payloads sha256 {summary['payloadsSha256']})"
    )
    return EXIT_OK


def cmd_linkage(args: argparse.Namespace) -> int:
    def read(name: str) -> list[dict[str, Any]]:
        text = (args.cohort / name).read_text(encoding="utf-8")
        return [json.loads(line) for line in text.splitlines() if line.strip()]

    payloads, truth = read("payloads.jsonl"), read("truth.jsonl")
    if [p["payloadId"] for p in payloads] != [t["payloadId"] for t in truth]:
        raise ValueError("payloads.jsonl and truth.jsonl do not list the same payloads in order")
    fingerprints = [exact_fingerprint(payload) for payload in payloads]
    browsers = [entry["browser"] for entry in truth]
    reports, unavailable = [], {}
    for name in args.matcher or list(MATCHERS):
        matcher = MATCHERS[name]()
        reason = matcher.unavailable()
        if reason is not None:
            unavailable[name] = reason
            continue
        reports.append(evaluate(name, matcher.keys(payloads), browsers, fingerprints))
    if args.json:
        _print_json({"reports": [r.to_json() for r in reports], "unavailable": unavailable})
    else:
        for report in reports:
            print(report.render())
        for name, reason in unavailable.items():
            print(f"{name}: unavailable ({reason})")
    return EXIT_OK


def _add_max_bytes(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--max-bytes",
        type=_positive_int,
        metavar="N",
        help=f"most bytes an archive may unpack to (default {MAX_ARCHIVE_BYTES}, 4 GiB)",
    )


def _positive_int(text: str) -> int:
    value = int(text)
    if value <= 0:
        raise argparse.ArgumentTypeError(f"{text}: not a positive number")
    return value


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="nunchi", description=__doc__.splitlines()[0])
    parser.add_argument("--version", action="version", version=f"nunchi-repro {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    verify = sub.add_parser(
        "verify", help="check file digests, the Merkle root and the signature of a bundle"
    )
    verify.add_argument(
        "bundle", type=Path, help="bundle directory, or a .tar / .tar.zst archive of one"
    )
    verify.add_argument("--json", action="store_true")
    verify.add_argument(
        "--pubkey",
        metavar="KEY",
        help="Ed25519 public key (hex, base64 or file): the bundle must carry a valid signature "
        "by it, whose keyId is the key's id",
    )
    _add_max_bytes(verify)
    verify.set_defaults(func=cmd_verify)

    rec = sub.add_parser("recompute", help="rebuild derived files and compare them bit-for-bit")
    rec.add_argument(
        "--bundle",
        required=True,
        type=Path,
        help="bundle directory, or a .tar / .tar.zst archive of one",
    )
    rec.add_argument(
        "--algo",
        action="append",
        default=[],
        metavar="NAME=VERSION",
        help="override an algorithm version from manifest.algorithms (or a bare suite, derive-vN);"
        " an override that no recomputed document records fails the run",
    )
    rec.add_argument(
        "--replay-bin",
        default="nunchi-replay",
        help="nunchi-replay executable for network derivations",
    )
    rec.add_argument("--out", type=Path, help="write the recomputed derived files here")
    rec.add_argument(
        "--strict",
        action="store_true",
        help="also fail when a derived file could not be recomputed or the bundle stores no copy",
    )
    rec.add_argument("--json", action="store_true")
    _add_max_bytes(rec)
    rec.set_defaults(func=cmd_recompute)

    diff = sub.add_parser("diff", help="compare two bundles signal by signal")
    diff.add_argument(
        "before", type=Path, help="bundle directory, or a .tar / .tar.zst archive of one"
    )
    diff.add_argument(
        "after", type=Path, help="bundle directory, or a .tar / .tar.zst archive of one"
    )
    diff.add_argument("--include-timing", action="store_true", help="also compare ms")
    diff.add_argument("--json", action="store_true")
    _add_max_bytes(diff)
    diff.set_defaults(func=cmd_diff)

    rep = sub.add_parser(
        "replay", help="re-ingest the stored payloads and compare the client part of the bundle"
    )
    rep.add_argument(
        "--bundle",
        required=True,
        type=Path,
        help="bundle directory, or a .tar / .tar.zst archive of one",
    )
    rep.add_argument(
        "--out",
        type=Path,
        help="write the rebuilt client part here, as a bundle (a name ending in .tar.zst or .tar "
        "writes an archive)",
    )
    _add_max_bytes(rep)
    rep.set_defaults(func=cmd_replay)

    sim = sub.add_parser("simulate", help="generate a synthetic cohort (payloads and truth)")
    sim.add_argument("--spec", required=True, type=Path, help="repro/simulate/cohorts/<name>.yaml")
    sim.add_argument("--browsers", type=int, default=1000)
    sim.add_argument("--seed", type=int, default=1)
    sim.add_argument("--out", required=True, type=Path)
    sim.add_argument("--bundles", action="store_true", help="also write one bundle per visit")
    sim.set_defaults(func=cmd_simulate)

    link = sub.add_parser("linkage", help="score visitor matchers on a synthetic cohort")
    link.add_argument("--cohort", required=True, type=Path, help="output of nunchi simulate")
    link.add_argument("--matcher", action="append", choices=sorted(MATCHERS))
    link.add_argument("--json", action="store_true")
    link.set_defaults(func=cmd_linkage)

    def runner_options(command: argparse.ArgumentParser) -> None:
        command.add_argument("--env", required=True, type=Path, help="repro/envs/<name>.yaml")
        command.add_argument("--repo", type=Path, help="repository root (default: search upwards)")
        command.add_argument("--sdk-dist", type=Path, help="SDK build (default packages/sdk/dist)")
        command.add_argument("--docker", default="docker")
        command.add_argument(
            "--python",
            default="python3",
            help="interpreter with Playwright and its browsers (runner local-playwright)",
        )

    image = sub.add_parser("image", help="print (and with --build, build) the pinned image tag")
    image.add_argument("--env", required=True, type=Path, help="repro/envs/<name>.yaml")
    image.add_argument("--repo", type=Path, help="repository root (default: search upwards)")
    image.add_argument("--docker", default="docker")
    image.add_argument("--build", action="store_true")
    image.set_defaults(func=cmd_image)

    run = sub.add_parser("run", help="collect lab bundles in a pinned environment")
    runner_options(run)
    run.add_argument("--runs", type=int, default=1, help="independent single-run bundles")
    run.add_argument(
        "--plan",
        help="one multi-segment bundle, e.g. full,delta:env.navigator,heartbeat (a run per step)",
    )
    run.add_argument(
        "--out",
        required=True,
        type=Path,
        help="output directory (run-N bundles inside); a name ending in .tar.zst or .tar writes "
        "one archive, with --plan or with --runs 1",
    )
    run.set_defaults(func=cmd_run)

    golden = sub.add_parser("golden", help="regenerate golden fixtures and compare them")
    runner_options(golden)
    golden.add_argument("--runs", type=int, default=3)
    golden.add_argument("--fixtures", type=Path, help="default repro/fixtures/golden")
    golden.add_argument("--update", action="store_true", help="rewrite the stored fixtures")
    golden.set_defaults(func=cmd_golden)

    probe = sub.add_parser("probe", help="run a pinned third-party script (adapter golden vector)")
    runner_options(probe)
    probe.add_argument("--script", required=True, type=Path, help="repro/probes/<name>.yaml")
    probe.add_argument("--runs", type=int, default=3)
    probe.add_argument("--cache", type=Path, help="tarball cache (default repro/.cache/probes)")
    probe.add_argument("--out", type=Path)
    probe.set_defaults(func=cmd_probe)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return int(args.func(args))
    except RunnerError as error:  # what the Docker build or the driver printed, in its lines
        print(f"nunchi: error: {printable_lines(str(error))}", file=sys.stderr)
        return EXIT_ERROR
    except (
        BundleError,
        EnvSpecError,
        GoldenError,
        ProbeError,
        SimulationError,
        ValueError,
    ) as error:
        print(f"nunchi: error: {printable(str(error))}", file=sys.stderr)
        return EXIT_ERROR
    except MemoryError:
        print("nunchi: error: not enough memory", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    sys.exit(main())
