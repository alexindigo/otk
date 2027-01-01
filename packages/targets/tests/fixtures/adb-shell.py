# SPDX-License-Identifier: LGPL-3.0-only
"""Deterministic socket-backpressure tests for the rendered Python client."""
import io
import os
import runpy
import socket
import struct
import sys
import tempfile
import threading


def packet(kind, data=b""):
    return struct.pack("<BI", kind, len(data)) + data


def exact(conn, size):
    data = bytearray()
    while len(data) < size:
        chunk = conn.recv(size - len(data))
        assert chunk, "unexpected socket EOF"
        data.extend(chunk)
    return bytes(data)


def run_thread(job, errors):
    def guarded():
        try:
            job()
        except BaseException as error:
            errors.append(error)
    thread = threading.Thread(target=guarded, daemon=True)
    thread.start()
    return thread


def join_threads(threads, errors):
    for thread in threads:
        thread.join(15)
        assert not thread.is_alive(), "fixture thread did not finish"
    if errors:
        raise errors[0]


def fragmented_decoder(client):
    stdout, stderr = io.BytesIO(), io.BytesIO()
    decoder = client["ShellOutput"](stdout, stderr)
    frames = packet(1, b"one") + packet(2, b"two") + packet(1, b"three") + packet(3, b"\x17")
    result = None
    for byte in frames:
        result = decoder.feed(bytes([byte]))
        assert len(decoder.header) <= 4
    assert result == 23
    assert stdout.getvalue() == b"onethree"
    assert stderr.getvalue() == b"two"
    decoder = client["ShellOutput"](io.BytesIO(), io.BytesIO())
    assert decoder.feed(packet(1) + packet(2) + packet(3)) == 1
    decoder = client["ShellOutput"](io.BytesIO(), io.BytesIO())
    assert decoder.feed(frames) == 23


def duplex(client):
    local, remote = socket.socketpair()
    for conn in (local, remote):
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    remote.settimeout(15)
    source = bytes(range(256)) * 8192
    output = bytes(reversed(range(256))) * 8192
    read_fd, write_fd = os.pipe()
    errors = []
    received = bytearray()

    def writer():
        with os.fdopen(write_fd, "wb", buffering=0) as pipe:
            pending = memoryview(source)
            while pending:
                pending = pending[pipe.write(pending):]

    def device():
        with remote:
            # Do not read stdin until output exceeds both socket buffers.
            # Blocking sendall in the old client deadlocks against this write.
            remote.sendall(packet(1, output))
            closes = 0
            while not closes:
                kind, count = struct.unpack("<BI", exact(remote, 5))
                assert count <= 65536
                data = exact(remote, count)
                if kind == 4:
                    closes += 1
                    assert count == 0
                else:
                    assert kind == 0 and count > 0
                    received.extend(data)
            assert received == source
            # Coalesce packets and split headers/payloads across write boundaries.
            tail = packet(2, b"stderr") + packet(1, b"tail") + packet(3, b"\x1d")
            for start, end in ((0, 1), (1, 3), (3, 8), (8, 9), (9, len(tail))):
                remote.sendall(tail[start:end])
            # Only one EOF packet is sent; the client closes after reading exit.
            assert remote.recv(1) == b""

    threads = [run_thread(writer, errors), run_thread(device, errors)]
    stdout, stderr = io.BytesIO(), io.BytesIO()
    try:
        with local, os.fdopen(read_fd, "rb", buffering=0) as stdin:
            assert client["shell_exchange"](local, stdin, stdout, stderr) == 29
        join_threads(threads, errors)
        assert stdout.getvalue() == output + b"tail"
        assert stderr.getvalue() == b"stderr"
    finally:
        local.close()
        remote.close()


class SendFault:
    def __init__(self, conn, sent, broken):
        self.conn, self.sent, self.broken = conn, sent, broken
        self.calls = 0
        self.reads = 0

    def fileno(self):
        return self.conn.fileno()

    def setblocking(self, value):
        self.conn.setblocking(value)

    def recv(self, size):
        self.reads += 1
        if self.reads == 1:
            raise BlockingIOError()
        return self.conn.recv(size)

    def send(self, data):
        assert not self.conn.getblocking()
        self.calls += 1
        if self.calls == 1:
            raise BlockingIOError()
        self.sent.set()
        if self.broken:
            raise BrokenPipeError()
        # Force partial writes, independently of OS socket buffer choices.
        return self.conn.send(data[:2])


def eof_and_early_exit(client, broken):
    local, remote = socket.socketpair()
    remote.settimeout(15)
    errors = []
    sent = threading.Event()
    fault = SendFault(local, sent, broken)

    def device():
        with remote:
            assert sent.wait(15), "client did not attempt pending stdin"
            if not broken:
                assert exact(remote, 5) == packet(4)
            remote.sendall(packet(1, b"preserved")[:3])
            remote.sendall((packet(1, b"preserved") + packet(2, b"diagnostic") + packet(3, b"\x07"))[3:])
            if not broken:
                assert remote.recv(1) == b""

    thread = run_thread(device, errors)
    stdout, stderr = io.BytesIO(), io.BytesIO()
    try:
        with local, tempfile.TemporaryFile() as stdin:
            stdin.write(b"unread input" * 200000)
            stdin.seek(0)
            assert client["shell_exchange"](fault, stdin if broken else None, stdout, stderr) == 7
        join_threads([thread], errors)
        assert stdout.getvalue() == b"preserved"
        assert stderr.getvalue() == b"diagnostic"
        assert fault.calls >= 2
        assert fault.reads >= 2
    finally:
        local.close()
        remote.close()


def main():
    client = runpy.run_path(sys.argv[1])
    scenario = sys.argv[2]
    if scenario == "decoder":
        fragmented_decoder(client)
    elif scenario == "duplex":
        duplex(client)
    else:
        eof_and_early_exit(client, scenario == "early-exit")
    print(scenario + " passed")


if __name__ == "__main__":
    main()
