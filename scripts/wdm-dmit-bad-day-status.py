#!/usr/bin/env python3
"""Run on Vultr; publish fixed DMIT tasks' status, never their data."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

BAD_DAY = Path("/srv/wdm-downloads/bad-day")
PROXIES = Path("/srv/wdm-dmit-rescue/proxies-4561914d")
TASKS = {
    "bad-day": (
        "wdm-dmit-115-bad-day-resume.service", 14972033306, BAD_DAY / "payload.part",
        BAD_DAY / "Bad.Day.2026.2160p.NF.WEB-DL.DDP.5.1.Atmos.DV.H.265.mkv",
    ),
    "proxies": (
        "wdm-dmit-proxies-resume.service", 19311607254, PROXIES / "payload.part",
        Path("/srv/wdm-dmit/files") / "Proxies.2026.2160p.NF.WEB-DL.DDP.5.1.Atmos.DV.H.265.mkv",
    ),
}


def size(path):
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return None


def sample(task):
    unit, total, part, final = TASKS[task]
    service = subprocess.check_output(
        ["systemctl", "show", unit, "-p", "ActiveState", "--value"], text=True
    ).strip()
    logs = subprocess.check_output(
        ["journalctl", "-u", unit, "-n", "80", "-o", "cat", "--no-pager"], text=True
    ).splitlines()
    partial = size(part)
    if size(final) == total and f"Published {total} bytes; SHA-1 verified" in logs:
        return {"state": "done", "processedBytes": total}
    if service in ("active", "activating", "deactivating") and partial is not None:
        retry = re.fullmatch(r"\w+ at (\d+); retry \d+/\d+", logs[-1]) if logs else None
        return {
            "state": "running",
            "processedBytes": partial,
            "retrying": partial < total and retry is not None and int(retry[1]) == partial,
        }
    if service == "failed" or (service == "inactive" and partial is not None):
        return {"state": "error", "processedBytes": partial or 0}
    raise RuntimeError("Task status unavailable")


def collect(task):
    output = Path(f"/opt/web-disk-manager/data/dmit-{task}-status.json")
    script = Path(__file__).read_bytes()
    while True:
        started = time.monotonic()
        try:
            payload = subprocess.check_output(
                [
                    "ssh", "-i", "/root/.ssh/id_ed25519_dmit", "-o", "IdentitiesOnly=yes",
                    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                    "-o", "ConnectTimeout=4", "root@191.222.217.24", f"python3 -I - --sample {task}",
                ],
                input=script, stderr=subprocess.DEVNULL, timeout=8,
            )
            row = json.loads(payload)
            row["sampledAt"] = time.time_ns() // 1_000_000
            with tempfile.NamedTemporaryFile(mode="w", dir=output.parent, delete=False) as staged:
                temp = Path(staged.name)
                try:
                    json.dump(row, staged)
                    staged.flush()
                    os.replace(temp, output)
                finally:
                    temp.unlink(missing_ok=True)
            if row["state"] in ("done", "error"):
                return
        except (subprocess.SubprocessError, OSError, ValueError):
            print("DMIT task sample unavailable", file=sys.stderr)
        time.sleep(max(0, 2 - (time.monotonic() - started)))


if __name__ == "__main__":
    if sys.argv[1:] == ["--sample"]:
        print(json.dumps(sample("bad-day")))
    elif len(sys.argv) == 3 and sys.argv[1] in ("--sample", "--collect") and sys.argv[2] in TASKS:
        if sys.argv[1] == "--sample":
            print(json.dumps(sample(sys.argv[2])))
        else:
            collect(sys.argv[2])
    elif not sys.argv[1:]:
        collect("bad-day")
    else:
        raise SystemExit("Unsupported command")
