# SPDX-License-Identifier: LGPL-3.0-only
"""Open the actual no-flag TUI on a PTY and observe its live TCP connection."""
import errno
import fcntl
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time

name, port = sys.argv[1:]
local_server = f"0100007F:{int(port):04X}"


def server_connected():
    # Observe the connection from inside the container's network namespace.
    # The host's published port is independent of this private loopback port.
    tcp = subprocess.check_output(["podman", "exec", name, "cat", "/proc/net/tcp"], text=True)
    for line in tcp.splitlines()[1:]:
        _, local, peer, state, *_ = line.split()
        if local == local_server and peer.startswith("0100007F:") and state == "01":
            return True
    return False


child, master = pty.fork()
if not child:
    os.execvp("podman", ["podman", "exec", "-it", "-e", "TERM=xterm-256color", name, "opencode"])
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 110, 0, 0))
deadline = time.monotonic() + 15
screen = bytearray()
connected = False
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.2)
        if ready:
            try:
                screen.extend(os.read(master, 65536))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
        if b"\x1b[?1049h" in screen and server_connected():
            connected = True
            break
    if not connected:
        raise AssertionError("TUI did not render while connected to the foreground server")
finally:
    try:
        os.write(master, b"\x03\x03")
    except OSError:
        pass
    os.close(master)
    os.waitpid(child, 0)
