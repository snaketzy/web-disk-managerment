#!/usr/bin/python3
import concurrent.futures
import json
import os
from pathlib import Path
import select
import signal
import stat
import struct
import subprocess
import sys
import time

LANES = 8
WINDOW = 64
BLOCK = 64 * 1024
SPAN = WINDOW * BLOCK
HOST = "[menoetius.feralhosting.com]:22222"
ADDRESS = "185.21.217.44"


def require(condition):
    if not condition:
        raise ValueError("Invalid SFTP response")


def u32(n):
    return struct.pack(">I", n)


def string(data):
    return u32(len(data)) + data


class Session:
    def __init__(self, username, env, known_hosts):
        self.proc = subprocess.Popen([
            "/usr/bin/ssh", "-F", "/dev/null", "-4", "-T", "-p", "22222",
            "-o", "StrictHostKeyChecking=yes", "-o", f"HostKeyAlias={HOST}",
            "-o", f"UserKnownHostsFile={known_hosts}", "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "PreferredAuthentications=password",
            "-o", "PubkeyAuthentication=no", "-o", "NumberOfPasswordPrompts=1",
            "-o", "ConnectTimeout=15", "-o", "Compression=no",
            "-l", username, "-s", ADDRESS, "sftp",
        ], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.seq = 0

    def exact(self, n, deadline):
        out = bytearray()
        fd = self.proc.stdout.fileno()
        while len(out) < n:
            if not select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
                raise TimeoutError("SFTP read timed out")
            data = os.read(fd, n - len(out))
            require(data)
            out.extend(data)
        return out

    def recv(self, deadline):
        n, = struct.unpack(">I", self.exact(4, deadline))
        require(1 <= n <= BLOCK + 1024)
        data = self.exact(n, deadline)
        return data[0], memoryview(data)[1:]

    def send(self, data):
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def request(self, kind, payload):
        self.seq += 1
        return u32(len(payload) + 5) + bytes([kind]) + u32(self.seq) + payload

    def exchange(self, kind, payload, response):
        self.send(self.request(kind, payload))
        reply, data = self.recv(time.monotonic() + 25)
        require(reply == response and data[:4] == u32(self.seq))
        return data[4:]

    def initialize(self, path):
        self.send(u32(5) + b"\x01" + u32(3))
        kind, data = self.recv(time.monotonic() + 25)
        require(kind == 2 and data[:4] == u32(3))
        handle = self.exchange(3, string(path) + u32(1) + u32(0), 102)
        n, = struct.unpack(">I", handle[:4])
        require(0 < n <= 256 and len(handle) == 4 + n)
        self.handle = bytes(handle)
        return self.revision()

    def revision(self):
        data = self.exchange(8, self.handle, 105)
        flags, size = struct.unpack_from(">IQ", data)
        require(flags & 13 == 13)
        mode, _, modified = struct.unpack_from(">III", data, 20 if flags & 2 else 12)
        require(stat.S_ISREG(mode))
        return size, modified

    def read_range(self, start, length):
        # The range is at most one window, so out-of-order data is bounded per lane.
        out = bytearray(length)
        pending = {}
        batch = bytearray()
        deadline = time.monotonic() + 45

        def read(offset, count):
            request = self.request(5, self.handle + struct.pack(">QI", start + offset, count))
            pending[self.seq] = offset, count
            return request

        for offset in range(0, length, BLOCK):
            batch.extend(read(offset, min(BLOCK, length - offset)))
        if batch:
            self.send(batch)
        while pending:
            kind, data = self.recv(deadline)
            require(kind == 103 and len(data) >= 8)
            request, received = struct.unpack_from(">II", data)
            offset, count = pending.pop(request)
            require(0 < received <= count and len(data) == received + 8)
            out[offset:offset + received] = data[8:]
            if received < count:
                self.send(read(offset + received, count - received))
        return out

    def finish(self):
        require(self.exchange(4, self.handle, 101)[:4] == u32(0))
        self.proc.stdin.close()
        require(self.proc.wait(timeout=8) == 0)


def read_credential(path):
    prefix = "user = "
    config = Path(path).read_text(encoding="utf-8").rstrip("\n")
    require(config.startswith(prefix))
    username, password = json.loads(config[len(prefix):]).split(":", 1)
    require(username and password and not any(ord(ch) < 32 or ord(ch) == 127 for ch in username + password))
    return username, password


def copy(path, size, known_hosts, credential, output):
    username, _ = read_credential(credential)
    env = {"PATH": "/usr/bin:/bin", "DISPLAY": ":0", "SSH_ASKPASS_REQUIRE": "force",
           "SSH_ASKPASS": os.path.realpath(__file__), "WDM_FERAL_ASKPASS_CREDENTIAL": credential}
    sessions = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=LANES) as pool:
        try:
            opening = []
            for index in range(LANES):
                if index:
                    time.sleep(0.45)
                for future in opening:
                    if future.done():
                        future.result()
                session = Session(username, env, known_hosts)
                sessions.append(session)
                opening.append(pool.submit(session.initialize, path))
            revision = opening[0].result()
            require(revision[0] == size and all(f.result() == revision for f in opening))

            for start in range(0, size, SPAN * LANES):
                lane_span = min(SPAN, ((size - start + BLOCK * LANES - 1) // (BLOCK * LANES)) * BLOCK)
                pending = []
                for index, session in enumerate(sessions):
                    segment = start + index * lane_span
                    if segment >= size:
                        break
                    pending.append(pool.submit(session.read_range, segment, min(lane_span, size - segment)))
                for future in pending:
                    output.write(future.result())
            require(all(value == revision for value in pool.map(Session.revision, sessions)))
            list(pool.map(Session.finish, sessions))
            output.flush()
        finally:
            for session in sessions:
                if session.proc.poll() is None:
                    session.proc.kill()
            for session in sessions:
                session.proc.wait()


def stop(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    try:
        credential = os.environ.get("WDM_FERAL_ASKPASS_CREDENTIAL")
        if credential is not None:
            print(read_credential(credential)[1])
        else:
            known_hosts, credential, path, expected_size = sys.argv[1:]
            size = int(expected_size)
            require(size >= 0 and path.startswith("/") and all(
                s not in ("", ".", "..") for s in path[1:].split("/")))
            signal.signal(signal.SIGTERM, stop)
            copy(path.encode(), size, known_hosts, credential, sys.stdout.buffer)
    except (Exception, KeyboardInterrupt):
        sys.exit(1)
