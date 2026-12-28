// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { renderTargetsCliWrapper } from "../mod.ts";

async function runPythonTest(script: string): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "otk-cli-wrapper-test-" });
  try {
    const wrapperPath = join(dir, "otk_target_cli.py");
    await Deno.writeTextFile(wrapperPath, renderTargetsCliWrapper());
    const out = await new Deno.Command("/usr/bin/python3", {
      args: ["-c", script, wrapperPath],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(out.stdout);
    const stderr = new TextDecoder().decode(out.stderr);
    assertEquals(
      out.code,
      0,
      `python unit test failed (exit ${out.code})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("cli-wrapper unit: format_list_state renders pool capacity and preserves other modes", async () => {
  await runPythonTest(`
import importlib.util, sys
spec = importlib.util.spec_from_file_location("otk_cli", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.format_list_state({
    "mode": "pool",
    "state": "pool",
    "capacity": {"active": 1, "max": 4, "available": 3},
}) == "pool (1/4)"

assert mod.format_list_state({
    "mode": "pool",
    "state": "pool",
    "capacity": {"active": 0, "max": 2, "available": 2},
}) == "pool (0/2)"

assert mod.format_list_state({
    "mode": "pool",
    "state": "pool",
}) == "pool"

assert mod.format_list_state({
    "mode": "pool",
    "state": "pool",
    "capacity": {"active": True, "max": 2},
}) == "pool"

assert mod.format_list_state({
    "mode": "static",
    "state": "running",
}) == "running"

assert mod.format_list_state({
    "mode": "fork",
    "state": "stopped",
}) == "stopped"
`);
});

Deno.test("cli-wrapper unit: parse_pool_list, parse_wait_seconds, parse_fork_args, is_limit_error, and next_wait_backoff", async () => {
  await runPythonTest(`
import importlib.util, sys
spec = importlib.util.spec_from_file_location("otk_cli", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def expect_fail(fn):
    try:
        fn()
    except SystemExit as exc:
        assert exc.code == 1
        return
    raise AssertionError("expected SystemExit(1)")

assert mod.parse_pool_list("pool-a, pool-b ,pool-c") == ["pool-a", "pool-b", "pool-c"]
assert mod.parse_pool_list(",pool-a,") == ["pool-a"]
expect_fail(lambda: mod.parse_pool_list(""))
expect_fail(lambda: mod.parse_pool_list(" , , "))

assert mod.parse_wait_seconds("1") == 1
assert mod.parse_wait_seconds("120") == 120
for bad in ("", "0", "-5", "1.5", "abc", "\\u00b2"):
    expect_fail(lambda v=bad: mod.parse_wait_seconds(v))

pools, body, wait_s, as_json = mod.parse_fork_args(["p1,p2", "my-job", "--wait", "--json"])
assert pools == ["p1", "p2"]
assert body == {"name": "my-job"}
assert wait_s == 600
assert as_json is True

pools, body, wait_s, as_json = mod.parse_fork_args(["p1,p2", "--wait", "120"])
assert pools == ["p1", "p2"]
assert body == {}
assert wait_s == 120
assert as_json is False

pools, body, wait_s, as_json = mod.parse_fork_args(["p1", "--wait=45", "job-2"])
assert pools == ["p1"]
assert body == {"name": "job-2"}
assert wait_s == 45

pools, body, wait_s, as_json = mod.parse_fork_args(["p1", "--wait", "job-3"])
assert pools == ["p1"]
assert body == {"name": "job-3"}
assert wait_s == 600

for bad_args in (
    ["p1", "--wait", "0"],
    ["p1", "--wait=0"],
    ["p1", "--wait", "-5"],
    ["p1", "--wait=-5"],
    ["p1", "--wait", "1.5"],
    ["p1", "--wait=abc"],
    ["p1", "job-1", "--wait", "abc"],
    [",,,"],
):
    expect_fail(lambda a=bad_args: mod.parse_fork_args(a))

assert mod.is_limit_error(429, "pool_limit") is True
assert mod.is_limit_error(429, "scope_limit") is True
assert mod.is_limit_error(429, "too_many_jobs") is False
assert mod.is_limit_error(500, "pool_limit") is False
assert mod.is_limit_error(404, "not_found") is False

assert [mod.next_wait_backoff(i) for i in range(5)] == [5.0, 10.0, 15.0, 15.0, 15.0]
assert [round(mod.next_wait_backoff(i, 0.01), 5) for i in range(4)] == [0.01, 0.02, 0.03, 0.03]

# --cores and --memory serialize as integer overrides and document in FORK_USAGE.
assert "[--cores N] [--memory MiB]" in mod.FORK_USAGE
assert mod.parse_positive_int("--cores", "4") == 4
assert type(mod.parse_positive_int("--cores", "4")) is int
for bad_int in ("", "0", "-2", "1.5", "abc", "\\u00b2"):
    expect_fail(lambda v=bad_int: mod.parse_positive_int("--cores", v))

pools, body, wait_s, as_json = mod.parse_fork_args([
    "p1", "unit-tests", "--cores", "2", "--memory", "2048",
])
assert pools == ["p1"]
assert body == {"name": "unit-tests", "overrides": {"cores": 2, "memory": 2048}}
assert type(body["overrides"]["cores"]) is int
assert type(body["overrides"]["memory"]) is int
assert wait_s is None
assert as_json is False

pools, body, wait_s, as_json = mod.parse_fork_args([
    "p1", "--cores=4", "--memory=6144", "--json",
])
assert pools == ["p1"]
assert body == {"overrides": {"cores": 4, "memory": 6144}}
assert type(body["overrides"]["cores"]) is int
assert type(body["overrides"]["memory"]) is int
assert as_json is True

for bad_override_args in (
    ["p1", "--cores"],
    ["p1", "--cores", "--memory", "2048"],
    ["p1", "--cores", "0"],
    ["p1", "--cores=0"],
    ["p1", "--cores", "-2"],
    ["p1", "--cores=-2"],
    ["p1", "--cores", "2.5"],
    ["p1", "--cores=abc"],
    ["p1", "--memory"],
    ["p1", "--memory=0"],
    ["p1", "--memory=-512"],
    ["p1", "--memory", "1024.5"],
    ["p1", "--memory="],
):
    expect_fail(lambda a=bad_override_args: mod.parse_fork_args(a))
`);
});

Deno.test("cli-wrapper unit: fork_with_fallback handles multi-pool 429 fallback, non-429 fast-fail, --wait backoff progression, clamping, and deadline expiry", async () => {
  await runPythonTest(`
import importlib.util, io, sys
spec = importlib.util.spec_from_file_location("otk_cli", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Multi-pool 429 fallback (pool_limit -> scope_limit -> 201) without sleeping.
calls = []
sleeps = []
def req_fallback(method, path, body):
    calls.append((method, path))
    if path == "/targets/p1/fork":
        return 429, {}, "Pool instance limit (1) reached", "pool_limit"
    if path == "/targets/p2/fork":
        return 429, {}, "Scope instance limit (1) reached", "scope_limit"
    return 201, {"id": "f-aaaaaaaaaaaa", "poolID": "p3"}, None, None

chosen, data = mod.fork_with_fallback(
    ["p1", "p2", "p3"],
    {"name": "job"},
    wait_seconds=None,
    request_fn=req_fallback,
    sleep_fn=sleeps.append,
)
assert chosen == "p3"
assert data["id"] == "f-aaaaaaaaaaaa"
assert calls == [("POST", "/targets/p1/fork"), ("POST", "/targets/p2/fork"), ("POST", "/targets/p3/fork")]
assert sleeps == []

# 2. Non-429 error fails fast immediately without trying later pools or sleeping.
for err_status, err_code, err_msg in (
    (400, "invalid_request", "bad override"),
    (404, "not_found", "Target not found"),
    (500, "internal", "Target operation failed"),
    (429, "too_many_jobs", "Too many concurrent target jobs"),
):
    fast_calls = []
    fast_sleeps = []
    buf = io.StringIO()
    old_stderr = sys.stderr
    sys.stderr = buf
    try:
        try:
            mod.fork_with_fallback(
                ["p1", "p2"],
                {},
                wait_seconds=60,
                request_fn=lambda m, p, b, s=err_status, c=err_code, msg=err_msg: (
                    fast_calls.append(p) or (s, {}, msg, c)
                ),
                sleep_fn=fast_sleeps.append,
            )
            raise AssertionError("expected SystemExit")
        except SystemExit as exc:
            assert exc.code == 1
    finally:
        sys.stderr = old_stderr
    assert fast_calls == ["/targets/p1/fork"], (err_status, fast_calls)
    assert fast_sleeps == [], (err_status, fast_sleeps)
    assert err_msg in buf.getvalue()

# 3. --wait retries with 5s -> 10s progression and succeeds once a slot frees.
now = [0.0]
wait_calls = []
wait_sleeps = []
def fake_sleep(dur):
    wait_sleeps.append(dur)
    now[0] += dur

def req_retry_then_succeed(method, path, body):
    wait_calls.append(path)
    if len(wait_calls) <= 4:
        return 429, {}, "Pool instance limit (1) reached", "pool_limit"
    return 201, {"id": "f-bbbbbbbbbbbb", "poolID": "p1"}, None, None

chosen, data = mod.fork_with_fallback(
    ["p1", "p2"],
    {},
    wait_seconds=60,
    request_fn=req_retry_then_succeed,
    clock_fn=lambda: now[0],
    sleep_fn=fake_sleep,
)
assert chosen == "p1"
assert data["id"] == "f-bbbbbbbbbbbb"
assert wait_calls == [
    "/targets/p1/fork", "/targets/p2/fork",
    "/targets/p1/fork", "/targets/p2/fork",
    "/targets/p1/fork",
]
assert wait_sleeps == [5.0, 10.0]

# 4. --wait clamps backoff to remaining deadline and exits with last 429 error on expiry.
now[0] = 0.0
clamp_sleeps = []
clamp_calls = []
buf = io.StringIO()
old_stderr = sys.stderr
sys.stderr = buf
try:
    try:
        mod.fork_with_fallback(
            ["p1", "p2"],
            {},
            wait_seconds=12,
            request_fn=lambda m, p, b: (
                clamp_calls.append(p)
                or (429, {}, f"Full on {p}", "pool_limit")
            ),
            clock_fn=lambda: now[0],
            sleep_fn=lambda d: (clamp_sleeps.append(d), now.__setitem__(0, now[0] + d)),
        )
        raise AssertionError("expected SystemExit")
    except SystemExit as exc:
        assert exc.code == 1
finally:
    sys.stderr = old_stderr
assert clamp_sleeps == [5.0, 7.0]
assert clamp_calls == [
    "/targets/p1/fork", "/targets/p2/fork",
    "/targets/p1/fork", "/targets/p2/fork",
    "/targets/p1/fork", "/targets/p2/fork",
]
assert "Full on /targets/p2/fork (HTTP 429)" in buf.getvalue()

# 5. --wait caps backoff at 15s across multiple attempts.
now[0] = 0.0
cap_sleeps = []
buf = io.StringIO()
old_stderr = sys.stderr
sys.stderr = buf
try:
    try:
        mod.fork_with_fallback(
            ["p1"],
            {},
            wait_seconds=60,
            request_fn=lambda m, p, b: (429, {}, "Pool full", "pool_limit"),
            clock_fn=lambda: now[0],
            sleep_fn=lambda d: (cap_sleeps.append(d), now.__setitem__(0, now[0] + d)),
        )
        raise AssertionError("expected SystemExit")
    except SystemExit as exc:
        assert exc.code == 1
finally:
    sys.stderr = old_stderr
assert cap_sleeps == [5.0, 10.0, 15.0, 15.0, 15.0]
`);
});

Deno.test("cli-wrapper unit: ChunkedStreamWriter stops immediately with EarlyBrokerResponse when broker responds mid-upload", async () => {
  await runPythonTest(`
import importlib.util, socket, sys
spec = importlib.util.spec_from_file_location("otk_cli", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

client_sock, server_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
try:
    class FakeConn:
        def __init__(self, sock):
            self.sock = sock
        def send(self, data):
            self.sock.sendall(data)

    writer = mod.ChunkedStreamWriter(FakeConn(client_sock))
    # First chunk writes cleanly while server has not responded yet.
    assert writer.write(b"hello") == 5
    assert writer.total == 5
    assert writer.early_response is False
    assert server_sock.recv(64) == b"5\\r\\nhello\\r\\n"

    # Server sends an early 413 response and stops reading.
    server_sock.sendall(
        b"HTTP/1.1 413 Payload Too Large\\r\\n"
        b"Connection: close\\r\\n"
        b"Content-Length: 2\\r\\n\\r\\n{}"
    )

    # Next write detects readability and raises EarlyBrokerResponse immediately.
    try:
        writer.write(b"world")
        raise AssertionError("expected EarlyBrokerResponse")
    except mod.EarlyBrokerResponse:
        pass
    assert writer.early_response is True
    assert writer.total == 5

    # Subsequent write/finish calls also raise immediately without sending more bytes.
    for fn in (lambda: writer.write(b"more"), writer.finish):
        try:
            fn()
            raise AssertionError("expected EarlyBrokerResponse")
        except mod.EarlyBrokerResponse:
            pass
finally:
    client_sock.close()
    server_sock.close()
`);
});
