// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, CheckInput, CheckResult } from "@otk/contract";

const program = `
import json, os, pathlib, shutil, signal, stat, subprocess, sys, tempfile

# Older agy versions ignore GEMINI_HOME and use $HOME/.gemini.
CREDENTIAL = pathlib.PurePath('.gemini', 'antigravity-cli', 'antigravity-oauth-token')
PROFILE_HOME = 'profile'

def terminate(signum, _frame):
    signal.signal(signum, signal.SIG_IGN)
    raise SystemExit(128 + signum)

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

def copy_credential(root, relative_path, destination):
    opened = []
    try:
        for name in relative_path.parts[:-1]:
            root = owned_directory(root, name)
            opened.append(root)
        fd = os.open(relative_path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
        with os.fdopen(fd, 'rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise PermissionError('unowned credential')
            data = source.read(65537)
            if len(data) > 65536: raise ValueError('oversized credential')
            destination.parent.mkdir(parents=True, mode=0o700)
            dst = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
            with os.fdopen(dst, 'wb') as copy: copy.write(data)
            return data
    except FileNotFoundError:
        return None
    finally:
        for fd in reversed(opened): os.close(fd)

def logout(root, relative_path):
    opened = []
    try:
        for name in relative_path.parts[:-1]:
            root = owned_directory(root, name)
            opened.append(root)
        info = os.lstat(relative_path.name, dir_fd=root)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise PermissionError('unowned credential')
        os.unlink(relative_path.name, dir_fd=root)
    except FileNotFoundError:
        pass
    finally:
        for fd in reversed(opened): os.close(fd)
    return 0

def environment(home, state):
    return {
        'PATH': os.environ['PATH'], 'HOME': str(home), 'GEMINI_HOME': str(home / CREDENTIAL.parts[0]),
        'AGY_ACP_FORCE_FILE_STORAGE': '1', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE': 'true',
        'AGY_CLI_DISABLE_AUTO_UPDATE': 'true', 'LANG': 'C.UTF-8',
        'TERM': os.environ.get('TERM', 'dumb'),
        'SSH_CONNECTION': os.environ.get('SSH_CONNECTION') or '127.0.0.1 0 127.0.0.1 0',
        **{name: os.environ[name] for name in (
            'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
            'http_proxy', 'https_proxy', 'no_proxy', 'CONTAINER_HOST',
        ) if name in os.environ},
        **{'XDG_' + kind: str(state / name) for kind, name in (
            ('CONFIG_HOME', 'config'), ('DATA_HOME', 'data'), ('CACHE_HOME', 'cache'),
            ('STATE_HOME', 'state'), ('RUNTIME_DIR', 'runtime'))},
    }

def launch(executable, action, root, private_home):
    profile = owned_directory(root, private_home.name, create=True)
    try:
        os.close(owned_directory(profile, CREDENTIAL.parts[0], create=True))
    finally:
        os.close(profile)
    args = [executable, 'acp']
    if action == 'login': args.append('--login')
    os.execve(executable, args, environment(private_home, private_home))

def capture(executable, args, action, root, fd, relative_path):
    with tempfile.TemporaryDirectory(prefix=action + '-', dir=root) as scratch:
        home = pathlib.Path(scratch)
        cred_bytes = copy_credential(fd, relative_path, home / CREDENTIAL)
        env = dict(environment(home, home / CREDENTIAL.parts[0]), TMPDIR=scratch)
        with subprocess.Popen(
            [executable, *args], env=env, cwd=scratch,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as child:
            try:
                stdout, stderr = child.communicate()
            except BaseException:
                if child.poll() is None:
                    child.kill()
                child.wait()
                raise
        return child.returncode, stdout, stderr, cred_bytes

def probe(executable, root, fd, relative_path):
    code, stdout, stderr, cred_bytes = capture(executable, ['usage', '--json'], 'probe', root, fd, relative_path)
    negative = b'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'
    if code == 1 and not stdout and stderr.strip() == negative:
        return 'signed-out'
    if code == 0:
        value = json.loads(stdout)
        if value.get('status') == 'SUCCESS' and value.get('command', {}).get('name') == 'usage' and isinstance(value['command'].get('data', {}).get('groups'), list):
            try:
                email = json.loads(cred_bytes.decode('utf-8')).get('id_token_email')
                if isinstance(email, str) and email.strip():
                    return json.dumps({'state': 'signed-in', 'email': email.strip()})
            except (AttributeError, ValueError):
                pass
            return 'signed-in'
    return 'unavailable'

def models(executable, root, fd, relative_path):
    code, stdout, stderr, _cred = capture(executable, ['models'], 'models', root, fd, relative_path)
    if code != 0:
        # Never expose native output: it can include credentials or private paths.
        detail = stderr.decode('utf-8', errors='replace').lower()
        reason = ('authentication required' if any(word in detail for word in ('sign in', 'sign-in', 'unauthenticated', 'unauthorized'))
                  else 'no available models returned before timeout' if 'available models' in detail and any(word in detail for word in ('timeout', 'timed out'))
                  else 'network request failed' if any(word in detail for word in ('network', 'connect', 'timeout', 'timed out'))
                  else 'native command failed')
        print('Antigravity models probe failed (exit ' + str(code) + '): ' + reason + '.', file=sys.stderr)
        return 1
    sys.stdout.buffer.write(stdout)
    return 0

def main():
    os.umask(0o077)
    action = sys.argv[1]
    home = pathlib.Path(sys.argv[2])
    root = home / '.otk-antigravity'
    private_home = root / PROFILE_HOME
    executable = shutil.which('agy')
    if action != 'logout' and not executable: return 127
    parent = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            fd = owned_directory(parent, root.name, create=action != 'logout')
        except FileNotFoundError:
            if action == 'logout': return 0
            raise
        try:
            credential = pathlib.PurePath(PROFILE_HOME) / CREDENTIAL
            if action == 'logout':
                return logout(fd, credential)
            if action in ('acp', 'login'):
                launch(executable, action, fd, private_home)
            elif action in ('probe', 'models'):
                signal.signal(signal.SIGTERM, terminate)
                if action == 'models':
                    return models(executable, root, fd, credential)
                print(probe(executable, root, fd, credential))
                return 0
            return 1
        finally:
            os.close(fd)
    finally:
        os.close(parent)

try: sys.exit(main())
except Exception: sys.exit(1)
`;

export function agyArgv(
  action: "probe" | "login" | "logout" | "acp" | "models",
  home: string,
): readonly [string, ...string[]] {
  return ["python3", "-c", program, action, home];
}

export function acpArgv(home: string): readonly [string, ...string[]] {
  return agyArgv("acp", home);
}

export function modelsArgv(home: string): readonly [string, ...string[]] {
  return agyArgv("models", home);
}

/** Accept only the profile helper's allowlisted diagnostic, never raw stderr. */
export function modelsProbeFailure(stderr: string): string {
  const safe =
    /^Antigravity models probe failed \(exit -?\d+\): (?:authentication required|no available models returned before timeout|network request failed|native command failed)\.$/m
      .exec(stderr)?.[0];
  return safe ?? "Antigravity models probe returned no usable model choices.";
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
