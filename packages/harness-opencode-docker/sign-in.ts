// SPDX-License-Identifier: LGPL-3.0-only
import { setTimeout as delay } from "node:timers/promises";
import type { SignInTerminalLaunch } from "@otk/protocol";
import type { PodmanRunner } from "./podman.ts";

// The controller signals the verified session leader through a pidfd, not a
// reusable numeric PID. Only that leader signals its own process group.
export const signInProgram = `
import fcntl, os, pathlib, re, signal, stat, subprocess, sys, termios

def owns(cmdline, token):
    return cmdline.split(b'\\0')[-3:] == [b'launch', token.encode(), b'']

def launch(marker):
    leader = os.getpid()
    if os.getsid(0) != leader:
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    def group_term(_signal, _frame):
        os.killpg(leader, signal.SIGTERM)
        # The session leader remains available to kill surviving children.
        signal.setitimer(signal.ITIMER_REAL, 2)
    def group_kill(_signal, _frame):
        os.killpg(leader, signal.SIGKILL)
    signal.signal(signal.SIGTERM, lambda *_: None)
    signal.signal(signal.SIGUSR1, group_term)
    signal.signal(signal.SIGUSR2, group_kill)
    signal.signal(signal.SIGALRM, group_kill)
    try:
        with marker.open('r+') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            if handle.read():
                return 1
            # The signaler cannot observe the PID before the command has spawned.
            child = subprocess.Popen(sys.argv[1:-2])
            handle.write(str(leader))
    except FileNotFoundError:
        return 1
    code = child.wait()
    while signal.getitimer(signal.ITIMER_REAL)[0]:
        signal.pause()
    marker.unlink(missing_ok=True)
    return code

def verify_and_signal(pid, token, action):
    if not pid.isascii() or not pid.isdecimal() or int(pid) <= 1:
        return False
    pid = int(pid)
    try:
        fd = os.pidfd_open(pid)
        try:
            cmdline = pathlib.Path('/proc', str(pid), 'cmdline').read_bytes()
            if not owns(cmdline, token) or os.getsid(pid) != pid or os.getpgid(pid) != pid:
                return False
            update = signal.SIGUSR1 if action == 'term' else signal.SIGUSR2
            signal.pidfd_send_signal(fd, update)
            return True
        finally:
            os.close(fd)
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return False

def retire(marker, token, action):
    try:
        with marker.open('r+') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            pid = handle.read().removeprefix('closed:')
            handle.seek(0)
            handle.truncate()
            handle.write('closed:' + pid)
            handle.flush()
            sent = verify_and_signal(pid, token, action)
            if not sent or action == 'kill':
                marker.unlink()
            return 0 if sent else 3
    except FileNotFoundError:
        return 3

def main():
    action, token = sys.argv[-2:]
    if not re.fullmatch(r'[a-f0-9-]{36}', token):
        return 2
    directory = pathlib.Path.home() / '.otk-sign-in'
    directory.mkdir(mode=0o700, exist_ok=True)
    if not stat.S_ISDIR(directory.lstat().st_mode):
        return 2
    marker = directory / token
    if action == 'arm':
        fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return 0
    if action == 'launch':
        return launch(marker)
    if action in ('term', 'kill'):
        return retire(marker, token, action)
    return 2

if __name__ == '__main__':
    raise SystemExit(main())
`;

type SignalAction = "term" | "kill";
export async function stopSignInProcess(
  signal: (action: SignalAction) => Promise<number>,
  grace: (ms: number) => Promise<unknown> = delay,
): Promise<void> {
  const term = await signal("term");
  if (term === 3) return; // The lease had no verified live session leader.
  if (term !== 0) throw new Error("Could not stop the sign-in session.");
  await grace(400);
  if (![0, 3].includes(await signal("kill"))) {
    throw new Error("Could not finish stopping the sign-in session.");
  }
}

export function containerSignIn(
  run: PodmanRunner,
  id: string,
  home: string,
  active: Set<SignInTerminalLaunch>,
  current: () => boolean,
  argv: readonly string[] = ["claude", "auth", "login", "--claudeai"],
): SignInTerminalLaunch {
  const token = crypto.randomUUID();
  const command = ["python3", "-c", signInProgram];
  let armed: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  function invoke(action: "arm" | SignalAction) {
    return run(["exec", id, ...command, action, token], {
      signal: AbortSignal.timeout(5_000),
    }).then((result) => result.code);
  }
  async function arm(): Promise<void> {
    if (!current() || stopped) {
      throw new Error("The sign-in container has retired.");
    }
    active.add(launch);
    armed ??= invoke("arm").then(function verify(code) {
      if (code !== 0) throw new Error("Could not prepare the sign-in session.");
    });
    await armed;
    if (!current() || stopped) {
      throw new Error("The sign-in container has retired.");
    }
  }
  function close(): Promise<void> {
    return stopped ??= closeArmed();
  }
  async function closeArmed() {
    try {
      if (!armed) return;
      // An interrupted arm may already have created the marker.
      await armed.catch(() => {});
      await stopSignInProcess(invoke);
    } finally {
      active.delete(launch);
    }
  }
  const launch: SignInTerminalLaunch = {
    cwd: home,
    argv: [
      "podman",
      "exec",
      "-it",
      "-w",
      home,
      "-e",
      "TERM=xterm-256color",
      id,
      ...command,
      ...argv,
      "launch",
      token,
    ],
    arm,
    close,
  };
  return launch;
}
