"""Prepare and check an R3-only signature without making network requests."""

import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys


ORIGIN = b"https://r3-offline.invalid\n"
TARGET = Path("artifacts/series-25/ep-1043.strm")


def require(condition):
    if not condition:
        raise ValueError("invalid R3 signing material")


def private_read(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_nlink == 1 and info.st_uid == os.getuid()
                and info.st_gid == os.getgid() and 0 < info.st_size <= limit)
        data = stream.read(limit + 1)
        require(len(data) == info.st_size)
        return data


def create_private(path, data):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def run(mode, root):
    info = root.lstat()
    require(root.is_absolute() and root.resolve(strict=True) == root
            and stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and (info.st_uid, info.st_gid) == (os.getuid(), os.getgid()))
    origin_path = root / "playback-origin"
    key_path = root / "playback-signing-key"
    if mode == "prepare":
        require(all(not any((root / name).iterdir()) for name in ("state", "artifacts")))
        present = [os.path.lexists(path) for path in (origin_path, key_path)]
        require(present[0] == present[1])
        if not present[0]:
            os.umask(0o077)
            create_private(key_path, secrets.token_hex(32).encode() + b"\n")
            create_private(origin_path, ORIGIN)
    require(private_read(origin_path, 256) == ORIGIN)
    secret = private_read(key_path, 1026)
    require(re.fullmatch(rb"[0-9a-f]{64}\n", secret))
    require(all(secret.rstrip(b"\n") != private_read(root / name, 1026).rstrip(b"\r\n")
                for name in ("snapshot.token", "strm.token")))
    packet = json.loads(private_read(root / "snapshot.json", 65536))
    file_id = packet["records"][0]["fileId"]
    require(packet["sample"] == "T9-R2-01" and packet["snapshotVersion"] == "1"
            and len(packet["records"]) == 1 and re.fullmatch(r"[1-9][0-9]{7}", file_id))
    message = f"pan123:file:{file_id}".encode()
    sign = hmac.new(secret[:-1], message, hashlib.sha256).hexdigest().encode()
    if mode == "prepare":
        actual = subprocess.run(
            ["/usr/bin/node", "-e", """
const { createHmac } = require('node:crypto')
const [key, message] = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
process.stdout.write(createHmac('sha256', key).update(message).digest('hex'))
"""], input=json.dumps([secret[:-1].decode(), message.decode()]).encode(),
            capture_output=True, check=True, timeout=10,
        ).stdout
        require(hmac.compare_digest(actual, sign))
        print("R3_OFFLINE_SIGNING_PREP_PASS")
    else:
        expected = ORIGIN.rstrip(b"\n") + b"/api/stream/pan123/" + file_id.encode() + b"?sign=" + sign + b"\n"
        require((root / TARGET).resolve(strict=True) == root / TARGET)
        actual = private_read(root / TARGET, len(expected))
        require(hmac.compare_digest(actual, expected))
        print("R3_OFFLINE_ARTIFACT_SIGNATURE_PASS")


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 3 and sys.argv[1] in ("prepare", "verify-artifact"))
        run(sys.argv[1], Path(sys.argv[2]))
    except Exception:
        sys.exit("R3_OFFLINE_SIGNING_REJECTED")
