import importlib.util
import io
from pathlib import Path
import struct
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "reader", Path(__file__).with_name("wdm-dmit-feral-parallel.py"))
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)


class Wire(reader.Session):
    def __init__(self):
        self.seq = 0
        self.handle = reader.string(b"h")
        self.pending = []
        self.sent = 0
        self.high_water = 0

    def send(self, stream):
        while stream:
            n, = struct.unpack_from(">I", stream)
            kind, seq, handle, offset, count = struct.unpack(">BI5sQI", stream[4:4 + n])
            stream = stream[4 + n:]
            if kind != 5 or handle != self.handle or count > reader.BLOCK:
                raise ValueError("Unexpected wire request")
            self.pending.append((seq, offset, count))
            self.sent += 1
            self.high_water = max(self.high_water, len(self.pending))

    def recv(self, _deadline):
        seq, offset, count = self.pending.pop()
        if self.sent == reader.WINDOW:
            count //= 2
        return 103, struct.pack(">II", seq, count) + bytes([offset // reader.BLOCK]) * count


class ReaderTests(unittest.TestCase):
    def test_read_window_and_short_out_of_order_response(self):
        wire = Wire()
        data = wire.read_range(0, reader.SPAN)
        self.assertEqual(data, b"".join(bytes([i]) * reader.BLOCK for i in range(64)))
        self.assertEqual((wire.high_water, wire.sent), (64, 65))

    def test_eight_lanes_preserve_exact_order_and_handle_tail(self):
        for size in (0, 1, 9 * reader.BLOCK + 13, 8 * reader.SPAN + 9 * reader.BLOCK + 17):
            with self.subTest(size=size):
                sessions = []

                class Fake:
                    def __init__(self, *_):
                        self.proc = self
                        self.ranges = []
                        sessions.append(self)

                    def initialize(self, _path):
                        return self.revision()

                    def revision(self):
                        return size, 11

                    def read_range(self, start, length):
                        self.ranges.append((start, length))
                        return pattern(start, length)

                    def finish(self):
                        pass

                    def poll(self):
                        return 0

                    def wait(self):
                        pass

                def pattern(start, length):
                    return bytes([start // reader.BLOCK % 251]) * length

                output = io.BytesIO()
                with (patch.object(reader, "Session", Fake), patch.object(reader.time, "sleep"),
                      patch.object(reader, "read_credential", return_value=("test", "test"))):
                    reader.copy(b"/test", size, "known", "credential", output)
                self.assertEqual(len(sessions), 8)
                segments = sorted(pair for session in sessions for pair in session.ranges)
                cursor = 0
                for start, length in segments:
                    self.assertEqual(start, cursor)
                    self.assertTrue(0 < length <= reader.SPAN)
                    cursor += length
                self.assertEqual(cursor, size)
                self.assertEqual(output.getvalue(), b"".join(pattern(*pair) for pair in segments))


if __name__ == "__main__":
    unittest.main()
