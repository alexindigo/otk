// SPDX-License-Identifier: LGPL-3.0-only
export const targetsWrapperMarkerPrefix = "# OTK-managed compute target CLI";
export const targetsWrapperMarker = `${targetsWrapperMarkerPrefix} (v1)`;
const legacyTargetsWrapperMarker = "# otk-target-cli-v1";

/** Return true if `source` was installed by OTK and is safe to upgrade atomically. */
export function isManagedTargetsWrapper(source: string): boolean {
  const secondLine = source.split("\n")[1] ?? "";
  return secondLine.startsWith(targetsWrapperMarkerPrefix) ||
    secondLine === legacyTargetsWrapperMarker;
}

/** Render the thin POSIX shim mounted read-only at `/usr/local/bin/otk-target`.
 *  Delegates to `"$HOME/.local/bin/otk-target"` so live CLI updates take effect
 *  inside already-running containers without restarting them. */
export function renderTargetsLaunchShim(): string {
  return `#!/bin/sh
${targetsWrapperMarkerPrefix} shim
set -eu
target="\${HOME:-}/.local/bin/otk-target"
if [ -n "\${HOME:-}" ] && [ -x "$target" ]; then
  exec "$target" "$@"
fi
printf 'otk-target: CLI not installed at %s (compute target broker not attached)\\n' "$target" >&2
exit 127
`;
}

/** Render the self-contained Python 3 Unix-socket client for OTK compute targets. */
export function renderTargetsCliWrapper(): string {
  return `#!/usr/bin/env python3
${targetsWrapperMarker}
import base64
import hashlib
import http.client
import io
import json
import os
import signal
import socket
import sys
import tarfile
import tempfile
import urllib.parse


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str):
        super().__init__("localhost")
        self.socket_path = socket_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.connect(self.socket_path)
        self.sock = sock


def broker_socket_path() -> str:
    explicit = os.environ.get("OTK_TARGET_SOCKET")
    if explicit:
        return explicit
    home = os.environ.get("HOME", "")
    if not home:
        raise RuntimeError("HOME is not set and OTK_TARGET_SOCKET is unset")
    return os.path.join(home, ".local", "share", "otk-targets", "broker.sock")


def fail(message: str, code: int = 1) -> None:
    sys.stderr.write(f"otk-target: {message}\\n")
    sys.exit(code)


def open_conn() -> UnixHTTPConnection:
    path = broker_socket_path()
    if not os.path.exists(path):
        fail(f"compute target broker socket not found: {path}")
    return UnixHTTPConnection(path)


def read_error(resp: http.client.HTTPResponse) -> str:
    raw = resp.read().decode("utf-8", errors="replace").strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                return parsed["error"]
        except json.JSONDecodeError:
            pass
        return raw
    return f"HTTP {resp.status} {resp.reason}"


def request_json(method: str, path: str, body=None):
    conn = open_conn()
    try:
        headers = {}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        if resp.status < 200 or resp.status >= 300:
            fail(f"{read_error(resp)} (HTTP {resp.status})")
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}
    except OSError as exc:
        fail(f"broker connection failed: {exc}")
    finally:
        conn.close()


def cmd_list(args: list[str]) -> None:
    as_json = "--json" in args
    data = request_json("GET", "/targets")
    if as_json:
        print(json.dumps(data, indent=2))
        return
    targets = data.get("targets", [])
    if not targets:
        print("No compute targets granted.")
        return
    for item in targets:
        print(f"{item['id']}\\t{item['label']}\\t{item.get('state', 'unknown')}\\t{item.get('workspace', '')}")


def cmd_status(args: list[str]) -> None:
    as_json = False
    pos = []
    for arg in args:
        if arg == "--json":
            as_json = True
        else:
            pos.append(arg)
    if len(pos) != 1:
        fail("usage: otk-target status <id> [--json]")
    tid = urllib.parse.quote(pos[0], safe="")
    data = request_json("GET", f"/targets/{tid}/status")
    if as_json:
        print(json.dumps(data, indent=2))
        return
    detail = f" ({data['detail']})" if data.get("detail") else ""
    print(f"{data['id']}: {data['state']}{detail} workspace={data.get('workspace', '')}")


def cmd_lifecycle(action: str, args: list[str]) -> None:
    if len(args) != 1:
        fail(f"usage: otk-target {action} <id>")
    tid = urllib.parse.quote(args[0], safe="")
    request_json("POST", f"/targets/{tid}/{action}", {})
    print(f"{args[0]}: {action} ok")


def cmd_exec(args: list[str]) -> None:
    if not args:
        fail("usage: otk-target exec <id> [--cwd <dir>] [--env K=V]... -- <cmd...>")
    target_id = args[0]
    cwd = None
    env: dict[str, str] = {}
    i = 1
    argv: list[str] = []
    while i < len(args):
        arg = args[i]
        if arg == "--":
            argv = args[i + 1 :]
            break
        if arg == "--cwd":
            if i + 1 >= len(args):
                fail("--cwd requires a value")
            cwd = args[i + 1]
            i += 2
        elif arg == "--env":
            if i + 1 >= len(args) or "=" not in args[i + 1]:
                fail("--env requires KEY=VALUE")
            k, v = args[i + 1].split("=", 1)
            env[k] = v
            i += 2
        else:
            argv = args[i:]
            break
    if not argv:
        fail("exec requires a command to run")
    tid = urllib.parse.quote(target_id, safe="")
    payload = {"argv": argv}
    if cwd is not None:
        payload["cwd"] = cwd
    if env:
        payload["env"] = env
    conn = open_conn()

    def handle_signal(signum, _frame):
        try:
            if conn.sock is not None:
                conn.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            conn.close()
        except OSError:
            pass
        sys.exit(128 + signum)

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)
    try:
        encoded = json.dumps(payload).encode("utf-8")
        conn.request(
            "POST",
            f"/targets/{tid}/exec",
            body=encoded,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(encoded)),
            },
        )
        resp = conn.getresponse()
        if resp.status < 200 or resp.status >= 300:
            fail(f"{read_error(resp)} (HTTP {resp.status})")
        exit_code = 1
        saw_exit = False
        while True:
            line = resp.readline()
            if not line:
                break
            text = line.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            event = json.loads(text)
            kind = event.get("t")
            if kind == "stdout":
                sys.stdout.buffer.write(base64.b64decode(event["d"]))
                sys.stdout.buffer.flush()
            elif kind == "stderr":
                sys.stderr.buffer.write(base64.b64decode(event["d"]))
                sys.stderr.buffer.flush()
            elif kind == "exit":
                exit_code = int(event.get("code", 1))
                saw_exit = True
            elif kind == "error":
                sys.stderr.write(f"otk-target: {event.get('message', 'exec failed')}\\n")
                sys.stderr.flush()
                exit_code = 1
                saw_exit = True
        sys.exit(exit_code if saw_exit else 1)
    except OSError as exc:
        fail(f"broker connection failed: {exc}")
    finally:
        conn.close()


def cmd_sync(args: list[str]) -> None:
    if len(args) < 2 or len(args) > 3:
        fail("usage: otk-target sync <id> <local-dir> [subdir]")
    target_id, local_dir = args[0], args[1]
    subdir = args[2] if len(args) == 3 else ""
    if not os.path.isdir(local_dir):
        fail(f"local directory does not exist: {local_dir}")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as archive:
        for entry in sorted(os.listdir(local_dir)):
            full = os.path.join(local_dir, entry)
            archive.add(full, arcname=entry, recursive=True)
    raw = buf.getvalue()
    tid = urllib.parse.quote(target_id, safe="")
    query = f"?subdir={urllib.parse.quote(subdir, safe='')}" if subdir else ""
    conn = open_conn()
    try:
        conn.request(
            "POST",
            f"/targets/{tid}/sync{query}",
            body=raw,
            headers={
                "Content-Type": "application/x-tar",
                "Content-Length": str(len(raw)),
            },
        )
        resp = conn.getresponse()
        if resp.status < 200 or resp.status >= 300:
            fail(f"{read_error(resp)} (HTTP {resp.status})")
        result = json.loads(resp.read().decode("utf-8"))
        print(f"synced {result.get('bytes', len(raw))} bytes -> {result.get('destination', '')}")
    except OSError as exc:
        fail(f"broker connection failed: {exc}")
    finally:
        conn.close()


def cmd_pull(args: list[str]) -> None:
    if len(args) != 3:
        fail("usage: otk-target pull <id> <remote-path> <local-path>")
    target_id, remote_path, local_path = args
    tid = urllib.parse.quote(target_id, safe="")
    query = urllib.parse.urlencode({"path": remote_path})
    parent = os.path.dirname(os.path.abspath(local_path))
    os.makedirs(parent, exist_ok=True)
    conn = open_conn()
    tmp_path = None
    try:
        conn.request("GET", f"/targets/{tid}/pull?{query}")
        resp = conn.getresponse()
        if resp.status < 200 or resp.status >= 300:
            fail(f"{read_error(resp)} (HTTP {resp.status})")
        fd, tmp_path = tempfile.mkstemp(prefix=".otk-pull-", dir=parent)
        hasher = hashlib.sha256()
        written = 0
        expected_sha = None
        expected_size = None
        with os.fdopen(fd, "wb") as out:
            while True:
                line = resp.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                event = json.loads(text)
                kind = event.get("t")
                if kind == "data":
                    chunk = base64.b64decode(event["d"])
                    out.write(chunk)
                    hasher.update(chunk)
                    written += len(chunk)
                elif kind == "end":
                    expected_sha = str(event.get("sha256", "")).lower()
                    expected_size = int(event.get("size", -1))
                elif kind == "error":
                    raise RuntimeError(str(event.get("message", "pull failed")))
        actual_sha = hasher.hexdigest()
        if expected_sha is None or expected_size != written or actual_sha != expected_sha:
            raise RuntimeError(
                f"checksum or size mismatch (expected sha256={expected_sha} size={expected_size}, got sha256={actual_sha} size={written})"
            )
        os.replace(tmp_path, local_path)
        tmp_path = None
        print(f"pulled {written} bytes sha256={actual_sha} -> {local_path}")
    except (OSError, RuntimeError, json.JSONDecodeError) as exc:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        fail(str(exc))
    finally:
        conn.close()


def cmd_snapshot(args: list[str]) -> None:
    if len(args) < 2:
        fail("usage: otk-target snapshot <id> <list|create|revert|delete> [name]")
    target_id, action = args[0], args[1]
    tid = urllib.parse.quote(target_id, safe="")
    if action == "list":
        data = request_json("GET", f"/targets/{tid}/snapshots")
        snaps = data.get("snapshots", [])
        if "--json" in args[2:]:
            print(json.dumps(data, indent=2))
            return
        if not snaps:
            print("No snapshots.")
            return
        for snap in snaps:
            print(f"{snap['name']}\\t{snap.get('state', '')}")
    elif action == "create":
        if len(args) != 3:
            fail("usage: otk-target snapshot <id> create <name>")
        data = request_json("POST", f"/targets/{tid}/snapshots", {"name": args[2]})
        print(f"created snapshot {data.get('name', args[2])}")
    elif action == "revert":
        if len(args) != 3:
            fail("usage: otk-target snapshot <id> revert <name>")
        sname = urllib.parse.quote(args[2], safe="")
        request_json("POST", f"/targets/{tid}/snapshots/{sname}/revert", {})
        print(f"reverted to snapshot {args[2]}")
    elif action == "delete":
        if len(args) != 3:
            fail("usage: otk-target snapshot <id> delete <name>")
        sname = urllib.parse.quote(args[2], safe="")
        request_json("DELETE", f"/targets/{tid}/snapshots/{sname}")
        print(f"deleted snapshot {args[2]}")
    else:
        fail(f"unknown snapshot subcommand: {action}")


def main() -> None:
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(
            "usage: otk-target <list|status|start|stop|exec|sync|pull|snapshot> ..."
        )
        sys.exit(0)
    cmd, rest = args[0], args[1:]
    if cmd == "list":
        cmd_list(rest)
    elif cmd == "status":
        cmd_status(rest)
    elif cmd in ("start", "stop"):
        cmd_lifecycle(cmd, rest)
    elif cmd == "exec":
        cmd_exec(rest)
    elif cmd == "sync":
        cmd_sync(rest)
    elif cmd == "pull":
        cmd_pull(rest)
    elif cmd == "snapshot":
        cmd_snapshot(rest)
    else:
        fail(f"unknown command: {cmd}")


if __name__ == "__main__":
    main()
`;
}
