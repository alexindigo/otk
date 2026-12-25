// SPDX-License-Identifier: LGPL-3.0-only
import type { PipeInput } from "@otk/contract";

const maxFrameBytes = 64 * 1024;
const encoder = new TextEncoder();

function validEnvironmentName(name: string): boolean {
  return name !== "" && !/[=\0]/.test(name);
}

/** Keep arguments, cwd and environment out of Podman's exec metadata. */
export function encodeInitFrame(
  { argv, cwd, env = {}, unset }: PipeInput,
): Uint8Array {
  if (
    !argv[0] || argv.some(function hasNul(value) {
      return value.includes("\0");
    }) || cwd === "" || cwd?.includes("\0") ||
    Object.entries(env).some(function invalid([name, value]) {
      return !validEnvironmentName(name) || value.includes("\0");
    }) || unset?.some(function invalid(name) {
      return !validEnvironmentName(name);
    })
  ) throw new Error("Invalid container process input");
  const body = encoder.encode(JSON.stringify({ argv, env, unset, cwd }));
  if (body.length > maxFrameBytes) {
    throw new Error("Container process frame too large");
  }
  const prefix = encoder.encode(`${body.length}\n`);
  const frame = new Uint8Array(prefix.length + body.length);
  frame.set(prefix);
  frame.set(body, prefix.length);
  return frame;
}

// The exec'd child keeps the launcher's PID, group, and raw streams.
export const processLauncher = String.raw`
import json, os, re, signal, sys

MAX_FRAME = ${maxFrameBytes}

def read_exact(stream, length):
    data = bytearray()
    while len(data) < length:
        chunk = stream.read(length - len(data))
        if not chunk:
            raise ValueError()
        data.extend(chunk)
    return data

def valid_text(value):
    return isinstance(value, str) and '\0' not in value

def valid_name(value):
    return valid_text(value) and value != '' and '=' not in value

def child_environment(inherited, unset, env):
    kept = {name: value for name, value in inherited.items() if name not in unset}
    return dict(kept, **env)

def decode_frame(stream):
    header = stream.readline(len(str(MAX_FRAME)) + 1)
    if not re.fullmatch(rb'[1-9][0-9]*\n', header) or int(header) > MAX_FRAME:
        raise ValueError()
    data = json.loads(read_exact(stream, int(header)).decode('utf-8'))
    if not isinstance(data, dict) or set(data) - {'env', 'unset', 'cwd', 'argv'}:
        raise ValueError()
    env, cwd, argv = data.get('env'), data.get('cwd', os.environ.get('HOME')), data.get('argv')
    if not isinstance(env, dict) or not all(valid_name(k) and valid_text(v) for k, v in env.items()):
        raise ValueError()
    unset = data.get('unset', [])
    if not isinstance(unset, list) or not all(valid_name(k) for k in unset):
        raise ValueError()
    if not isinstance(argv, list) or not argv or not argv[0] or not all(valid_text(v) for v in argv):
        raise ValueError()
    if not valid_text(cwd) or not cwd:
        raise ValueError()
    return child_environment(os.environ, unset, env), cwd, argv

def isolate_group():
    pid = os.getpid()
    pgid = os.getpgid(0)
    if pgid != pid:
        os.setpgid(0, 0)
        pgid = os.getpgid(0)
    if pgid != pid:
        raise OSError()
    return pgid

def launch():
    try:
        # FileIO, not sys.stdin.buffer: never read ahead into application stdin.
        with os.fdopen(0, 'rb', buffering=0, closefd=False) as stream:
            env, cwd, argv = decode_frame(stream)
        os.chdir(cwd)
    except (ValueError, OSError, UnicodeError, RecursionError):
        print('Cannot initialize the container process.', file=sys.stderr)
        return 124

    try:
        pgid = isolate_group()
    except OSError:
        print('Cannot isolate the container process.', file=sys.stderr)
        return 125

    os.write(2, ('otk-process ' + str(pgid) + '\n').encode('ascii'))
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    try:
        os.execvpe(argv[0], argv, env)
    except (ValueError, OSError, UnicodeError):
        os.write(2, b'Cannot start the container process.\n')
        return 126

if __name__ == '__main__':
    sys.exit(launch())
`;

export const processSignaller = String.raw`
import os, re, signal, sys

def send(args):
    if len(args) != 2:
        return 2
    pgid, name = args
    if not re.fullmatch(r'[1-9][0-9]{0,9}', pgid) or int(pgid) > 0x7fffffff:
        return 2
    if name not in ('TERM', 'KILL', 'INT', 'HUP'):
        return 2
    try:
        os.killpg(int(pgid), getattr(signal, 'SIG' + name))
    except OSError:
        return 1
    return 0

if __name__ == '__main__':
    sys.exit(send(sys.argv[1:]))
`;
