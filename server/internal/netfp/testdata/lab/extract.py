"""Turns one capture.sh recording into a committed fixture.

Writes <name>.pcapng (client-to-server packets of the first TLS connection), <name>.keys (the
client secrets of that connection only) and <name>.json (the reference values with tool versions).
IP addresses and server data are dropped. Run with python -I; the inputs are treated as data.
"""

import json
import pathlib
import shutil
import sys


def client_hello(work_dir: pathlib.Path, name: str) -> list[str]:
    """Returns the tshark fields of the ClientHello whose client random is in the key log.

    Only the client under test writes a key log, so this skips unrelated connections.
    """
    keys = (work_dir / f"{name}.keys").read_text(encoding="utf-8")
    randoms = {line.split(" ")[1].lower() for line in keys.splitlines() if line.count(" ") == 2}
    for line in (work_dir / f"{name}.tshark-hello").read_text(encoding="utf-8").splitlines():
        fields = line.split("|")
        if fields[1].replace(":", "").lower() in randoms:
            return fields
    raise SystemExit(f"{name}: no ClientHello matches the key log")


def main(work: str, name: str, here: str) -> None:
    work_dir, out_dir = pathlib.Path(work), pathlib.Path(here)
    read = lambda suffix: (work_dir / f"{name}.{suffix}").read_text(encoding="utf-8")  # noqa: E731

    stream, client_random, ja4, ja4_r, ja3, ja3_full = client_hello(work_dir, name)
    client_random = client_random.replace(":", "").lower()
    cipher = next(
        line.split("|")[1] for line in read("tshark-server").splitlines() if line.split("|")[0] == stream
    )
    keys = [
        line
        for line in read("keys").splitlines()
        if line.split(" ")[0] in ("CLIENT_HANDSHAKE_TRAFFIC_SECRET", "CLIENT_TRAFFIC_SECRET_0")
        and line.split(" ")[1].lower() == client_random
    ]
    if len(keys) != 2:
        raise SystemExit(f"{name}: expected 2 client secrets for {client_random}, found {len(keys)}")
    raw_sig = ""
    for line in read("p0f.log").splitlines():
        if "mod=syn|" in line and "subj=cli" in line:
            raw_sig = line.rsplit("raw_sig=", 1)[1].strip()
            break

    response = json.loads(read("json"))
    tls, h2 = response.get("tls", {}), response.get("http2", {})
    expected = {
        "client": read("client").strip(),
        "target": "https://tls.peet.ws/api/all",
        "cipherSuite": cipher,
        "references": {
            "tls.peet.ws": {
                **{k: tls.get(k) for k in ("ja3", "ja3_hash", "ja4", "ja4_r", "peetprint", "peetprint_hash")},
                **{k: h2.get(k) for k in ("akamai_fingerprint", "akamai_fingerprint_hash")},
            },
            read("tshark-version").strip(): {"ja4": ja4, "ja4_r": ja4_r, "ja3": ja3, "ja3_full": ja3_full},
            "p0f " + read("p0f-version").strip(): {"raw_sig": raw_sig},
        },
    }
    (out_dir / f"{name}.json").write_text(json.dumps(expected, indent=2) + "\n", encoding="utf-8", newline="\n")
    (out_dir / f"{name}.keys").write_text("\n".join(keys) + "\n", encoding="utf-8", newline="\n")
    shutil.copyfile(work_dir / f"{name}.pcapng", out_dir / f"{name}.pcapng")


if __name__ == "__main__":
    if sys.argv[1] == "pick":  # prints the tcp.stream of the client under test
        print(client_hello(pathlib.Path(sys.argv[2]), sys.argv[3])[0])
    else:
        main(*sys.argv[1:4])
