// SPDX-License-Identifier: LGPL-3.0-only
export const adbWrapperMarker = "# otk-adb-cli-v1";

export function isManagedAdbWrapper(source: string): boolean {
  return source.split("\n")[1] === adbWrapperMarker;
}

export function renderAdbLaunchShim(): string {
  return `#!/bin/sh
# OTK-managed ADB shim
set -eu
target="\${HOME:-}/.local/bin/otk-adb"
if [ -n "\${HOME:-}" ] && [ -x "$target" ]; then
  exec "$target" "$@"
fi
printf 'adb: OTK CLI not attached at %s\\n' "$target" >&2
exit 127
`;
}

/** Self-contained smart-socket client; no daemon or Android tools in the image required. */
export function renderAdbCliWrapper(): string {
  return `#!/usr/bin/env python3
${adbWrapperMarker}
import os
import select
import shlex
import shutil
import socket
import struct
import sys
import uuid


def exact(conn, count):
    data = bytearray()
    while len(data) < count:
        chunk = conn.recv(count - len(data))
        if not chunk:
            raise RuntimeError("ADB connection closed")
        data.extend(chunk)
    return bytes(data)


def frame(conn, text):
    data = text.encode()
    if len(data) > 65535:
        raise ValueError("ADB request too long")
    conn.sendall(("%04x" % len(data)).encode() + data)


def payload(conn):
    return exact(conn, int(exact(conn, 4), 16))


def okay(conn):
    status = exact(conn, 4)
    if status == b"FAIL":
        raise RuntimeError(payload(conn).decode(errors="replace"))
    if status != b"OKAY":
        raise RuntimeError("Invalid ADB response")


def connect(path, request):
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        conn.connect(path)
        frame(conn, request)
        okay(conn)
        return conn
    except BaseException:
        conn.close()
        raise


def device(path, serial, service):
    conn = connect(path, "host:transport:" + serial if serial else "host:transport-any")
    try:
        frame(conn, service)
        okay(conn)
        return conn
    except BaseException:
        conn.close()
        raise


def host_request(serial, command):
    return ("host-serial:" + serial + ":" if serial else "host-any:") + command


def copy_output(conn, output):
    while True:
        chunk = conn.recv(65536)
        if not chunk:
            return 0
        output.write(chunk)
        output.flush()


def shell(path, serial, command, interactive=False):
    with device(path, serial, "shell,v2,raw:" + command) as conn:
        inputs = [conn]
        if interactive:
            inputs.append(sys.stdin.buffer)
        else:
            try:
                conn.sendall(struct.pack("<BI", 4, 0))
            except BrokenPipeError:
                pass  # A command may exit before reading stdin; still consume its exit packet.
        while True:
            ready, _, _ = select.select(inputs, [], [])
            if conn in ready:
                kind, count = struct.unpack("<BI", exact(conn, 5))
                data = exact(conn, count)
                if kind == 3:
                    return data[0] if data else 1
                output = sys.stderr.buffer if kind == 2 else sys.stdout.buffer
                output.write(data)
                output.flush()
            if interactive and sys.stdin.buffer in ready:
                data = os.read(sys.stdin.fileno(), 65536)
                try:
                    conn.sendall(struct.pack("<BI", 0 if data else 4, len(data)) + data)
                except BrokenPipeError:
                    data = b""
                if not data:
                    inputs.remove(sys.stdin.buffer)


def sync_message(conn, kind, data):
    conn.sendall(kind + struct.pack("<I", len(data)) + data)


def sync_result(conn):
    kind, count = struct.unpack("<4sI", exact(conn, 8))
    if kind == b"FAIL":
        raise RuntimeError(exact(conn, count).decode(errors="replace"))
    if kind != b"OKAY":
        raise RuntimeError("Invalid ADB sync response")


def push(path, serial, local, remote):
    with device(path, serial, "sync:") as conn, open(local, "rb") as source:
        sync_message(conn, b"SEND", (remote + ",33206").encode())
        while True:
            chunk = source.read(65536)
            if not chunk:
                break
            sync_message(conn, b"DATA", chunk)
        conn.sendall(b"DONE" + struct.pack("<I", int(os.stat(local).st_mtime) & 0xffffffff))
        sync_result(conn)
    return 0


def pull(path, serial, remote, local):
    if os.path.isdir(local):
        local = os.path.join(local, os.path.basename(remote.rstrip("/")))
    # Publish only a complete transfer; never truncate an existing file on failure.
    staged = local + ".otk-adb-" + uuid.uuid4().hex
    try:
        with device(path, serial, "sync:") as conn, open(staged, "xb") as output:
            sync_message(conn, b"RECV", remote.encode())
            while True:
                kind, count = struct.unpack("<4sI", exact(conn, 8))
                if kind == b"DONE":
                    break
                if kind == b"FAIL":
                    raise RuntimeError(exact(conn, count).decode(errors="replace"))
                if kind != b"DATA" or count > 65536:
                    raise RuntimeError("Invalid ADB sync data")
                output.write(exact(conn, count))
        os.replace(staged, local)
    finally:
        if os.path.exists(staged):
            os.unlink(staged)
    return 0


def install(path, serial, args):
    if not args or any(arg not in ("-r", "-t", "-g", "-d") for arg in args[:-1]):
        raise ValueError("install [-r] [-t] [-g] [-d] APK")
    remote = "/data/local/tmp/otk-install-" + uuid.uuid4().hex + ".apk"
    try:
        push(path, serial, args[-1], remote)
        return shell(path, serial, "pm install " + " ".join(shlex.quote(a) for a in args[:-1] + [remote]))
    finally:
        shell(path, serial, "rm -f " + shlex.quote(remote))


def forwarding(path, serial, command, args):
    if args == ["--list"]:
        subcommand = "list-forward"
    elif len(args) == 2 and args[0] == "--remove":
        subcommand = "killforward:" + args[1]
    elif len(args) == 2:
        subcommand = "forward:" + args[0] + ";" + args[1]
    else:
        raise ValueError(command + " [--list | --remove ENDPOINT | LOCAL REMOTE]")
    request = "reverse:" + subcommand if command == "reverse" else host_request(serial, subcommand)
    conn = device(path, serial, request) if command == "reverse" else connect(path, request)
    with conn:
        if args != ["--list"]:
            okay(conn)
        if args == ["--list"] or subcommand.startswith("forward:"):
            data = payload(conn)
            if data:
                sys.stdout.buffer.write(data + (b"" if data.endswith(b"\\n") else b"\\n"))
    return 0


def real_adb():
    excluded = {os.path.realpath(__file__), os.path.realpath("/usr/local/bin/adb")}
    candidates = ["/usr/bin/adb", "/usr/local/android-sdk/platform-tools/adb"]
    candidates.extend(os.path.join(part, "adb") for part in os.environ.get("PATH", "").split(os.pathsep) if part)
    for candidate in candidates:
        if os.path.realpath(candidate) not in excluded and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def parse_global_options(args):
    serial = None
    index = 0
    while index < len(args):
        option = args[index]
        if not option.startswith("-"):
            break
        if option.startswith(("-H", "-P", "-L", "--server")):
            raise ValueError("-H/-P/-L server overrides are not allowed by OTK")
        if option in ("-s", "-t"):
            if index + 1 >= len(args):
                raise ValueError(option + " requires a value")
            if option == "-t":
                raise ValueError("Transport-ID selection is not allowed by OTK; use -s SERIAL")
            serial = args[index + 1]
            index += 2
        elif option in ("-d", "-e"):
            index += 1
        elif option == "-a":
            raise ValueError("ADB server listen options are not allowed by OTK")
        else:
            raise ValueError("Unsupported ADB global option: " + option)
    if index == len(args):
        raise ValueError("Missing ADB command")
    return serial, args[index:]


def main(args):
    path = os.path.expanduser("~/.local/share/otk-targets/adb.sock")
    if not args or args in (["--help"], ["help"]):
        print("OTK scoped adb: devices [-l], [-s SERIAL] shell/exec-out/logcat/push/pull/install/uninstall/forward/reverse/get-state/wait-for-device")
        return 0
    if args == ["version"]:
        print("Android Debug Bridge - OTK scoped client v1")
        return 0
    serial, command_args = parse_global_options(args)
    if not os.path.exists(path):
        raise RuntimeError("OTK ADB broker is not attached")
    binary = real_adb()
    if binary:
        for key in ("ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT", "ANDROID_SERIAL", "ADB_VENDOR_KEYS"):
            os.environ.pop(key, None)
        os.execv(binary, [binary, "-L", "localfilesystem:" + path] + args)
    command, args = command_args[0], command_args[1:]
    if command == "devices":
        if args not in ([], ["-l"]):
            raise ValueError("devices [-l]")
        with connect(path, "host:devices-l" if args else "host:devices") as conn:
            print("List of devices attached")
            sys.stdout.flush()
            sys.stdout.buffer.write(payload(conn))
        return 0
    if command in ("get-state", "wait-for-device"):
        request = "wait-for-any-device" if command == "wait-for-device" else command
        with connect(path, host_request(serial, request)) as conn:
            if command == "get-state":
                print(payload(conn).decode())
            else:
                okay(conn)
        return 0
    if command == "shell":
        return shell(path, serial, " ".join(shlex.quote(a) for a in args), interactive=True)
    if command in ("exec-out", "logcat"):
        argv = (["logcat"] if command == "logcat" else []) + args
        with device(path, serial, "exec:" + " ".join(shlex.quote(a) for a in argv)) as conn:
            return copy_output(conn, sys.stdout.buffer)
    if command == "push" and len(args) == 2:
        return push(path, serial, *args)
    if command == "pull" and len(args) in (1, 2):
        return pull(path, serial, args[0], args[1] if len(args) == 2 else os.path.basename(args[0]))
    if command == "install":
        return install(path, serial, args)
    if command == "uninstall":
        if len(args) not in (1, 2) or (len(args) == 2 and args[0] != "-k"):
            raise ValueError("uninstall [-k] PACKAGE")
        return shell(path, serial, "pm uninstall " + " ".join(shlex.quote(a) for a in args))
    if command in ("forward", "reverse"):
        return forwarding(path, serial, command, args)
    raise ValueError("Unsupported ADB command: " + command)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, RuntimeError) as error:
        print("adb: " + str(error), file=sys.stderr)
        sys.exit(1)
`;
}
