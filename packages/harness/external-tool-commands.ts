// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalToolRegistration,
  ToolEvidence,
} from "./external-tool-signins.ts";
import type { SignInTerminalLaunch } from "@otk/protocol";

type Result = { code: number; stdout: string; stderr: string };
type Run = (argv: readonly string[], signal: AbortSignal) => Promise<Result>;

const agyProgram = `
import json, os, pathlib, shutil, stat, subprocess, sys, tempfile

def owned_directory(parent, name, create=False):
    if create:
        try: os.mkdir(name, mode=0o700, dir_fd=parent)
        except FileExistsError: pass
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        os.close(fd)
        raise PermissionError('unowned directory')
    return fd

def copy_credential(root, destination):
    opened = []
    try:
        for name in ('profile', 'antigravity-cli'):
            root = owned_directory(root, name)
            opened.append(root)
        fd = os.open('antigravity-oauth-token', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
        with os.fdopen(fd, 'rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise PermissionError('unowned credential')
            data = source.read(65537)
            if len(data) > 65536: raise ValueError('oversized credential')
            destination.parent.mkdir(parents=True, mode=0o700)
            dst = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
            with os.fdopen(dst, 'wb') as copy: copy.write(data)
    except FileNotFoundError:
        pass
    finally:
        for fd in reversed(opened): os.close(fd)

def environment(home, profile):
    return {
        'PATH': os.environ['PATH'], 'HOME': str(home), 'GEMINI_HOME': str(profile),
        'AGY_ACP_FORCE_FILE_STORAGE': '1', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE': 'true',
        'AGY_CLI_DISABLE_AUTO_UPDATE': 'true', 'LANG': 'C.UTF-8',
        'TERM': os.environ.get('TERM', 'dumb'),
        **{'XDG_' + kind: str(profile / name) for kind, name in (
            ('CONFIG_HOME', 'config'), ('DATA_HOME', 'data'), ('CACHE_HOME', 'cache'),
            ('STATE_HOME', 'state'), ('RUNTIME_DIR', 'runtime'))},
    }

def main():
    os.umask(0o077)
    home = pathlib.Path(sys.argv[2])
    root = home / '.otk-antigravity'
    executable = shutil.which('agy')
    if not executable: return 127
    parent = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    fd = owned_directory(parent, root.name, create=True)
    try:
        if sys.argv[1] == 'login':
            os.close(owned_directory(fd, 'profile', create=True))
            os.execve(executable, [executable, 'acp', '--login'], environment(home, root / 'profile'))
        with tempfile.TemporaryDirectory(prefix='probe-', dir=root) as scratch:
            profile = pathlib.Path(scratch) / '.gemini'
            copy_credential(fd, profile / 'antigravity-cli' / 'antigravity-oauth-token')
            env = dict(environment(scratch, profile), TMPDIR=scratch)
            output = subprocess.run([executable, 'usage', '--json'], env=env, cwd=scratch,
                                    stdin=subprocess.DEVNULL, capture_output=True, timeout=3.5)
            state = 'unavailable'
            negative = b'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'
            if output.returncode == 1 and not output.stdout and output.stderr.strip() == negative:
                state = 'signed-out'
            elif output.returncode == 0:
                # Positive schema must be confirmed on the first real sign-in.
                value = json.loads(output.stdout)
                if value.get('status') == 'SUCCESS' and value.get('command', {}).get('name') == 'usage' and isinstance(value['command'].get('data', {}).get('groups'), list):
                    state = 'signed-in'
            print(state)
        return 0
    finally:
        os.close(fd)
        os.close(parent)

try: sys.exit(main())
except Exception: sys.exit(1)
`;

export function agyCommand(
  action: "probe" | "login",
  home: string,
): readonly [string, ...string[]] {
  return ["python3", "-c", agyProgram, action, home];
}

export function claudeEvidence(result: Result): ToolEvidence {
  try {
    const { loggedIn } = JSON.parse(result.stdout);
    if (loggedIn === true && result.code === 0) return "signed-in";
    if (loggedIn === false && [0, 1].includes(result.code)) return "signed-out";
  } catch { /* There is no structured auth evidence. */ }
  return "unavailable";
}

export function agyEvidence(result: Result): ToolEvidence {
  const state = result.stdout.trim();
  if (result.code === 0 && (state === "signed-in" || state === "signed-out")) {
    return state;
  }
  return "unavailable";
}

export function externalToolCommands(
  home: string,
  scope: "host" | "container",
  run: Run,
  launch: (
    argv: readonly [string, ...string[]],
  ) => SignInTerminalLaunch | undefined,
): ExternalToolRegistration[] {
  const where = scope === "container" ? "in this container" : "on this machine";
  return [{
    id: "claude",
    name: "Claude Code",
    description: `Uses Claude Code's own sign-in ${where}`,
    async probe(signal) {
      return claudeEvidence(await run(["claude", "auth", "status"], signal));
    },
    launch: () => launch(["claude", "auth", "login", "--claudeai"]),
  }, {
    id: "antigravity",
    name: "Antigravity CLI (agy)",
    description:
      `Uses Antigravity's private sign-in ${where}. Complete the browser step and paste the code into the terminal.`,
    standalone: true,
    async probe(signal) {
      return agyEvidence(await run(agyCommand("probe", home), signal));
    },
    launch: () => launch(agyCommand("login", home)),
  }];
}
