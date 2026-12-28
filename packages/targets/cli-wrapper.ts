// SPDX-License-Identifier: LGPL-3.0-only
export const targetsWrapperMarkerPrefix = "# OTK-managed compute target CLI";
export const targetsWrapperMarker = `${targetsWrapperMarkerPrefix} (v2)`;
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
import errno
import hashlib
import http.client
import json
import math
import os
import select
import signal
import socket
import sys
import tarfile
import tempfile
import time
import urllib.parse


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str, timeout: float | None = None):
        super().__init__("localhost", timeout=timeout)
        self.socket_path = socket_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        if self.timeout is not None:
            sock.settimeout(self.timeout)
        sock.connect(self.socket_path)
        self.sock = sock


class EarlyBrokerResponse(OSError):
    """Raised when the broker already wrote an HTTP response mid-upload (e.g. 413)."""


class ChunkedStreamWriter:
    """File-like writer that streams bytes as HTTP/1.1 chunked encoding and stops
    immediately if the broker sends an early HTTP response mid-upload."""

    def __init__(self, conn: http.client.HTTPConnection):
        self._conn = conn
        self.total = 0
        self.early_response = False

    def _send_all_or_detect_response(self, data: bytes | bytearray | memoryview) -> None:
        if self.early_response:
            raise EarlyBrokerResponse(errno.EPIPE, "Broker sent an early response")
        sock = getattr(self._conn, "sock", None)
        if sock is None:
            self._conn.send(data)
            return
        view = memoryview(data)
        offset = 0
        total_len = len(view)
        prev_timeout = sock.gettimeout()
        sock.setblocking(False)
        try:
            while offset < total_len:
                rlist, wlist, _ = select.select([sock], [sock], [], prev_timeout)
                if rlist:
                    self.early_response = True
                    raise EarlyBrokerResponse(errno.EPIPE, "Broker sent an early response")
                if not wlist:
                    raise socket.timeout("timed out writing sync payload")
                try:
                    sent = sock.send(view[offset:])
                except BlockingIOError:
                    continue
                if sent == 0:
                    raise BrokenPipeError(errno.EPIPE, "Broker closed connection")
                offset += sent
        finally:
            try:
                sock.settimeout(prev_timeout)
            except OSError:
                pass

    def write(self, data: bytes | bytearray | memoryview) -> int:
        if not data:
            return 0
        view = memoryview(data)
        frame = f"{len(view):x}\\r\\n".encode("ascii") + view.tobytes() + b"\\r\\n"
        self._send_all_or_detect_response(frame)
        self.total += len(view)
        return len(view)

    def flush(self) -> None:
        pass

    def finish(self) -> None:
        self._send_all_or_detect_response(b"0\\r\\n\\r\\n")


def resolve_broker() -> tuple[str, str | None]:
    explicit = os.environ.get("OTK_TARGETS_SOCKET") or os.environ.get("OTK_TARGET_SOCKET")
    if explicit:
        token = os.environ.get("OTK_TARGETS_TOKEN") or None
        return explicit, token
    home = os.environ.get("HOME", "")
    if not home:
        raise RuntimeError("HOME is not set and OTK_TARGETS_SOCKET is unset")
    targets_dir = os.path.join(home, ".local", "share", "otk-targets")
    broker_file = os.path.join(targets_dir, "broker.json")
    if os.path.isfile(broker_file):
        try:
            with open(broker_file, "r", encoding="utf-8") as fh:
                meta = json.load(fh)
            if isinstance(meta, dict) and meta.get("transport") == "unix":
                raw_path = meta.get("path")
                raw_token = meta.get("token")
                if isinstance(raw_path, str) and raw_path:
                    sock_path = (
                        raw_path
                        if os.path.isabs(raw_path)
                        else os.path.join(targets_dir, raw_path)
                    )
                    token = (
                        raw_token
                        if isinstance(raw_token, str) and raw_token
                        else None
                    )
                    return sock_path, token
        except (OSError, json.JSONDecodeError):
            pass
    return os.path.join(targets_dir, "broker.sock"), None


def fail(message: str, code: int = 1) -> None:
    sys.stderr.write(f"otk-target: {message}\\n")
    sys.exit(code)


def auth_headers(token: str | None, extra: dict[str, str] | None = None) -> dict[str, str]:
    headers: dict[str, str] = {}
    if extra:
        headers.update(extra)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def open_conn(timeout: float | None = None) -> tuple[UnixHTTPConnection, str | None]:
    try:
        path, token = resolve_broker()
    except RuntimeError as exc:
        fail(str(exc))
        raise
    if not os.path.exists(path):
        fail(f"compute target broker socket not found: {path}")
    return UnixHTTPConnection(path, timeout=timeout), token


def read_error_details(resp: http.client.HTTPResponse) -> tuple[str, str | None]:
    raw = resp.read().decode("utf-8", errors="replace").strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                raw_code = parsed.get("code")
                code = raw_code if isinstance(raw_code, str) else None
                return parsed["error"], code
        except json.JSONDecodeError:
            pass
        return raw, None
    return f"HTTP {resp.status} {resp.reason}", None


def read_error(resp: http.client.HTTPResponse) -> str:
    message, _ = read_error_details(resp)
    return message


def request_json_raw(
    method: str, path: str, body=None
) -> tuple[int, dict, str | None, str | None]:
    conn, token = open_conn()
    try:
        extra: dict[str, str] = {}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            extra["Content-Type"] = "application/json"
            extra["Content-Length"] = str(len(payload))
        conn.request(method, path, body=payload, headers=auth_headers(token, extra))
        resp = conn.getresponse()
        if resp.status < 200 or resp.status >= 300:
            err_msg, err_code = read_error_details(resp)
            return resp.status, {}, err_msg, err_code
        raw = resp.read().decode("utf-8")
        return resp.status, (json.loads(raw) if raw.strip() else {}), None, None
    except (OSError, http.client.HTTPException) as exc:
        fail(f"broker connection failed: {exc}")
        raise
    finally:
        conn.close()


def request_json(method: str, path: str, body=None):
    status, data, err_msg, _ = request_json_raw(method, path, body)
    if status < 200 or status >= 300:
        fail(f"{err_msg or f'HTTP {status}'} (HTTP {status})")
    return data


def cancel_job(job_id: str) -> None:
    try:
        path, token = resolve_broker()
    except RuntimeError:
        return
    if not os.path.exists(path):
        return
    conn = UnixHTTPConnection(path, timeout=2.0)
    try:
        jid = urllib.parse.quote(job_id, safe="")
        conn.request(
            "POST",
            f"/jobs/{jid}/cancel",
            body=b"",
            headers=auth_headers(token, {"Content-Length": "0"}),
        )
        resp = conn.getresponse()
        resp.read()
    except (OSError, http.client.HTTPException):
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def format_list_state(item: dict) -> str:
    state = str(item.get("state", "unknown"))
    if item.get("mode") == "pool":
        cap = item.get("capacity")
        if (
            isinstance(cap, dict)
            and isinstance(cap.get("active"), int)
            and not isinstance(cap.get("active"), bool)
            and isinstance(cap.get("max"), int)
            and not isinstance(cap.get("max"), bool)
        ):
            return f"pool ({cap['active']}/{cap['max']})"
    return state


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
        state_text = format_list_state(item)
        print(f"{item['id']}\\t{item['label']}\\t{state_text}\\t{item.get('workspace', '')}")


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
        if arg == "--detach":
            fail("--detach is not supported")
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
    conn, token = open_conn()
    job_id: str | None = None

    def handle_signal(signum, _frame):
        if job_id:
            cancel_job(job_id)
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
            headers=auth_headers(
                token,
                {
                    "Content-Type": "application/json",
                    "Content-Length": str(len(encoded)),
                },
            ),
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
            if kind == "job":
                raw_id = event.get("id")
                if isinstance(raw_id, str) and raw_id:
                    job_id = raw_id
            elif kind == "ping":
                continue
            elif kind == "stdout":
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
    except (OSError, http.client.HTTPException) as exc:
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
    tid = urllib.parse.quote(target_id, safe="")
    query = f"?subdir={urllib.parse.quote(subdir, safe='')}" if subdir else ""
    conn, token = open_conn()
    try:
        conn.putrequest("POST", f"/targets/{tid}/sync{query}")
        conn.putheader("Content-Type", "application/x-tar")
        conn.putheader("Transfer-Encoding", "chunked")
        if token:
            conn.putheader("Authorization", f"Bearer {token}")
        conn.endheaders()
        writer = ChunkedStreamWriter(conn)
        write_error: OSError | None = None
        try:
            with tarfile.open(fileobj=writer, mode="w|") as archive:
                for entry in sorted(os.listdir(local_dir)):
                    full = os.path.join(local_dir, entry)
                    archive.add(full, arcname=entry, recursive=True)
            writer.finish()
        except (EarlyBrokerResponse, BrokenPipeError, ConnectionResetError) as exc:
            write_error = exc
        try:
            resp = conn.getresponse()
        except (OSError, http.client.HTTPException) as exc:
            if write_error is not None:
                fail(f"broker connection failed: {write_error}")
            fail(f"broker connection failed: {exc}")
            raise
        if resp.status < 200 or resp.status >= 300:
            fail(f"{read_error(resp)} (HTTP {resp.status})")
        result = json.loads(resp.read().decode("utf-8"))
        print(f"synced {result.get('bytes', writer.total)} bytes -> {result.get('destination', '')}")
    except (OSError, http.client.HTTPException) as exc:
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
    conn, token = open_conn()
    tmp_path = None
    try:
        conn.request("GET", f"/targets/{tid}/pull?{query}", headers=auth_headers(token))
        resp = conn.getresponse()
        if resp.status < 200 or resp.status >= 300:
            fail(f"{read_error(resp)} (HTTP {resp.status})")
        fd, tmp_path = tempfile.mkstemp(prefix=".otk-pull-", dir=parent)
        hasher = hashlib.sha256()
        written = 0
        expected_sha = None
        expected_size = None
        saw_end = False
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
                if kind == "ping":
                    continue
                if kind == "data":
                    if saw_end:
                        raise RuntimeError("unexpected trailing data after end event")
                    chunk = base64.b64decode(event["d"])
                    out.write(chunk)
                    hasher.update(chunk)
                    written += len(chunk)
                elif kind == "end":
                    if saw_end:
                        raise RuntimeError("duplicate end event")
                    saw_end = True
                    expected_sha = str(event.get("sha256", "")).lower()
                    expected_size = int(event.get("size", -1))
                elif kind == "error":
                    raise RuntimeError(str(event.get("message", "pull failed")))
        actual_sha = hasher.hexdigest()
        if (
            not saw_end
            or expected_sha is None
            or len(expected_sha) != 64
            or expected_size != written
            or actual_sha != expected_sha
        ):
            raise RuntimeError(
                f"checksum or size mismatch (expected sha256={expected_sha} size={expected_size}, got sha256={actual_sha} size={written})"
            )
        os.replace(tmp_path, local_path)
        tmp_path = None
        print(f"pulled {written} bytes sha256={actual_sha} -> {local_path}")
    except BaseException as exc:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        if isinstance(exc, (OSError, RuntimeError, ValueError, json.JSONDecodeError, http.client.HTTPException)):
            fail(str(exc))
        raise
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
        names = [arg for arg in args[2:] if arg != "--json"]
        if len(names) != 1:
            fail("usage: otk-target snapshot <id> create <name> [--json]")
        data = request_json("POST", f"/targets/{tid}/snapshots", {"name": names[0]})
        if "--json" in args[2:]:
            print(json.dumps(data, indent=2))
        else:
            print(f"created snapshot {data.get('name', names[0])}")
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


DEFAULT_WAIT_SECONDS = 600
WAIT_BACKOFF_SECONDS = (5.0, 10.0, 15.0)
LIMIT_ERROR_CODES = ("pool_limit", "scope_limit")
FORK_USAGE = (
    "usage: otk-target fork <pool>[,<pool2>,...] [name] [--ttl-hours N] [--wait [SECONDS]] [--json]\\n"
    "                       [--image IMAGE] [--size SIZE] [--region REGION]\\n"
    "                       [--cores N] [--memory MiB]\\n"
    "                       [--ssh-user USER] [--workspace PATH]\\n"
    "                       [--volume-snapshot SNAPSHOT] [--volume-size-gb GB] [--mount PATH]\\n"
    "                       [--override KEY=VALUE]..."
)
FORK_OVERRIDE_FLAGS = {
    "--image": "image",
    "--size": "size",
    "--region": "region",
    "--ssh-user": "sshUser",
    "--workspace": "workspace",
    "--volume-snapshot": "volumeSnapshot",
    "--volume-size-gb": "volumeSizeGb",
    "--mount": "mount",
}
FORK_INT_OVERRIDE_FLAGS = {
    "--cores": "cores",
    "--memory": "memory",
}


def parse_positive_int(flag: str, raw: str) -> int:
    if not raw or not raw.isascii() or not raw.isdigit():
        fail(f"{flag} requires a positive integer")
    value = int(raw)
    if value <= 0:
        fail(f"{flag} requires a positive integer")
    return value


def parse_fork_override(flag: str, value: str) -> tuple[str, object]:
    if flag in FORK_INT_OVERRIDE_FLAGS:
        return FORK_INT_OVERRIDE_FLAGS[flag], parse_positive_int(flag, value)
    if flag != "--override":
        return FORK_OVERRIDE_FLAGS[flag], value
    key, separator, override_value = value.partition("=")
    if not separator or not key.strip():
        fail("--override requires KEY=VALUE")
    return key, override_value


def parse_pool_list(raw: str) -> list[str]:
    pools = [part.strip() for part in raw.split(",") if part.strip()]
    if not pools:
        fail("at least one pool ID is required")
    return pools


def looks_numeric(token: str) -> bool:
    if not token:
        return False
    try:
        float(token)
        return True
    except ValueError:
        return False


def parse_wait_seconds(raw: str) -> int:
    if not raw or not raw.isascii() or not raw.isdigit():
        fail("--wait requires a positive integer number of seconds")
    value = int(raw)
    if value <= 0:
        fail("--wait requires a positive integer number of seconds")
    return value


def resolve_wait_base_interval() -> float | None:
    raw = os.environ.get("OTK_TARGETS_WAIT_INTERVAL")
    if raw is None or not raw.strip():
        return None
    try:
        value = float(raw)
    except ValueError:
        fail("OTK_TARGETS_WAIT_INTERVAL must be a positive number")
        raise
    if not math.isfinite(value) or value <= 0:
        fail("OTK_TARGETS_WAIT_INTERVAL must be a positive number")
    return value


def is_limit_error(status: int, code: str | None) -> bool:
    return status == 429 and code in LIMIT_ERROR_CODES


def next_wait_backoff(attempt: int, base_interval: float | None = None) -> float:
    if base_interval is not None:
        return base_interval * min(attempt + 1, 3)
    idx = min(max(attempt, 0), len(WAIT_BACKOFF_SECONDS) - 1)
    return WAIT_BACKOFF_SECONDS[idx]


def parse_fork_args(
    args: list[str],
) -> tuple[list[str], dict[str, object], int | None, bool]:
    as_json = False
    ttl_hours: float | None = None
    wait_seconds: int | None = None
    overrides: dict[str, object] = {}
    pos: list[str] = []
    i = 0
    while i < len(args):
        arg = args[i]
        flag, separator, value = arg.partition("=")
        if arg == "--json":
            as_json = True
            i += 1
        elif arg == "--ttl-hours":
            if i + 1 >= len(args):
                fail("--ttl-hours requires a positive number")
            try:
                ttl_hours = float(args[i + 1])
            except ValueError:
                fail("--ttl-hours requires a positive number")
            if ttl_hours <= 0:
                fail("--ttl-hours requires a positive number")
            i += 2
        elif arg.startswith("--ttl-hours="):
            raw_val = arg.split("=", 1)[1]
            try:
                ttl_hours = float(raw_val)
            except ValueError:
                fail("--ttl-hours requires a positive number")
            if ttl_hours <= 0:
                fail("--ttl-hours requires a positive number")
            i += 1
        elif arg == "--wait":
            if i + 1 < len(args) and (
                looks_numeric(args[i + 1])
                or (len(pos) >= 2 and not args[i + 1].startswith("-"))
            ):
                wait_seconds = parse_wait_seconds(args[i + 1])
                i += 2
            else:
                wait_seconds = DEFAULT_WAIT_SECONDS
                i += 1
        elif arg.startswith("--wait="):
            wait_seconds = parse_wait_seconds(arg.split("=", 1)[1])
            i += 1
        elif (
            flag in FORK_OVERRIDE_FLAGS
            or flag in FORK_INT_OVERRIDE_FLAGS
            or flag == "--override"
        ):
            if not separator:
                if i + 1 >= len(args) or args[i + 1].startswith("--"):
                    fail(f"{flag} requires a value")
                i += 1
                value = args[i]
            key, override_value = parse_fork_override(flag, value)
            overrides[key] = override_value
            i += 1
        elif arg.startswith("-"):
            fail(f"unknown fork flag: {arg}")
        else:
            pos.append(arg)
            i += 1
    if len(pos) < 1 or len(pos) > 2:
        fail(FORK_USAGE)
    pools = parse_pool_list(pos[0])
    body: dict[str, object] = {}
    if len(pos) == 2:
        body["name"] = pos[1]
    if ttl_hours is not None:
        body["ttlHours"] = ttl_hours
    if overrides:
        body["overrides"] = overrides
    return pools, body, wait_seconds, as_json


def fork_with_fallback(
    pools: list[str],
    body: dict[str, object],
    wait_seconds: int | None = None,
    request_fn=request_json_raw,
    clock_fn=time.monotonic,
    sleep_fn=time.sleep,
    base_interval: float | None = None,
) -> tuple[str, dict]:
    deadline = (clock_fn() + wait_seconds) if wait_seconds is not None else None
    attempt = 0
    while True:
        last_limit_status: int | None = None
        last_limit_error: str | None = None
        for pool_id in pools:
            pid = urllib.parse.quote(pool_id, safe="")
            status, data, err_msg, err_code = request_fn(
                "POST", f"/targets/{pid}/fork", body
            )
            if 200 <= status < 300:
                return pool_id, data
            if is_limit_error(status, err_code):
                last_limit_status = status
                last_limit_error = err_msg or f"HTTP {status}"
                continue
            fail(f"{err_msg or f'HTTP {status}'} (HTTP {status})")
        if deadline is None:
            fail(f"{last_limit_error} (HTTP {last_limit_status})")
        remaining = deadline - clock_fn()
        if remaining <= 0:
            fail(f"{last_limit_error} (HTTP {last_limit_status})")
        sleep_duration = min(next_wait_backoff(attempt, base_interval), remaining)
        if sleep_duration > 0:
            sleep_fn(sleep_duration)
        attempt += 1


def cmd_fork(args: list[str]) -> None:
    if "-h" in args or "--help" in args:
        print(FORK_USAGE)
        print("Comma-separated pools are tried in order on HTTP 429 capacity limits.")
        print(
            f"Use --wait [SECONDS] (default {DEFAULT_WAIT_SECONDS}) to retry with bounded backoff."
        )
        print("Value flags accept --flag VALUE or --flag=VALUE.")
        return
    pools, body, wait_seconds, as_json = parse_fork_args(args)
    base_interval = resolve_wait_base_interval()
    chosen_pool, data = fork_with_fallback(
        pools,
        body,
        wait_seconds=wait_seconds,
        base_interval=base_interval,
    )
    if as_json:
        print(json.dumps(data, indent=2))
        return
    print(
        f"{data.get('id', '')}\\tpool={data.get('poolID', chosen_pool)}\\texpires_at={data.get('ttlExpiresAt', '')}\\tworkspace={data.get('workspace', '')}"
    )


def cmd_destroy(args: list[str]) -> None:
    as_json = False
    pos: list[str] = []
    for arg in args:
        if arg == "--json":
            as_json = True
        elif arg.startswith("-"):
            fail(f"unknown destroy flag: {arg}")
        else:
            pos.append(arg)
    if len(pos) != 1:
        fail("usage: otk-target destroy <id> [--json]")
    target_id = pos[0]
    tid = urllib.parse.quote(target_id, safe="")
    data = request_json("DELETE", f"/targets/{tid}")
    if as_json:
        print(json.dumps(data, indent=2))
        return
    print(f"{data.get('id', target_id)}: destroyed")


def main() -> None:
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(
            "usage: otk-target <list|status|start|stop|exec|sync|pull|snapshot|fork|destroy> ..."
        )
        print(FORK_USAGE)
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
    elif cmd == "fork":
        cmd_fork(rest)
    elif cmd == "destroy":
        cmd_destroy(rest)
    else:
        fail(f"unknown command: {cmd}")


if __name__ == "__main__":
    main()
`;
}
