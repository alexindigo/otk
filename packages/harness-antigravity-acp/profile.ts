// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, CheckInput, CheckResult } from "@otk/contract";

// Keep the same custody and environment as the standalone sign-in helper in
// packages/harness/external-tool-commands.ts:14-23,46-68 until it moves here.
const program = `
import os, pathlib, shutil, sys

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
    if sys.argv[1] != 'acp': return 1
    home = pathlib.Path(sys.argv[2])
    root = home / '.otk-antigravity'
    executable = shutil.which('agy')
    if not executable: return 127
    parent = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fd = owned_directory(parent, root.name, create=True)
        try:
            os.close(owned_directory(fd, 'profile', create=True))
            os.execve(executable, [executable, 'acp'], environment(home, root / 'profile'))
        finally:
            os.close(fd)
    finally:
        os.close(parent)

try: sys.exit(main())
except Exception: sys.exit(1)
`;

export function acpArgv(home: string): readonly [string, ...string[]] {
  return ["python3", "-c", program, "acp", home];
}

export async function checkDependencies(
  { environment }: CheckInput,
  call: Call,
): Promise<CheckResult> {
  const { process } = environment.facets;
  if (!process) {
    return { state: "missing", text: "Process execution is unavailable here." };
  }
  try {
    for (const name of ["agy", "python3"]) {
      if (!(await process.which({ name }, call)).path) {
        return { state: "missing", text: `${name} is not installed here.` };
      }
    }
  } catch {
    return {
      state: "unknown",
      text: "Could not check Antigravity dependencies.",
    };
  }
  return { state: "present" };
}
