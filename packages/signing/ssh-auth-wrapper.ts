// SPDX-License-Identifier: LGPL-3.0-only
export const sshAuthWrapperMarker = "# OTK-managed Git SSH auth wrapper";

/** POSIX shell client for Git's OpenSSH transport. */
export function renderGitSshAuthWrapper(target: "host" | "container"): string {
  const data = target === "host"
    ? '"$HOME/.local/share/otk/signing"'
    : '"$HOME/.local/share/otk-signing"';
  return `#!/bin/sh
${sshAuthWrapperMarker}
set -eu
socket_dir=${data}

fail() {
  printf '%s\\n' "OTK SSH auth: $*" >&2
  exit 1
}

is_git_probe() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -G) return 0 ;;
      -p|-o) [ "$#" -gt 1 ] || return 1; shift ;;
      ''|--|[!-]*) return 1 ;;
    esac
    shift
  done
  return 1
}

find_broker() {
  broker=
  for candidate in "$socket_dir"/b-??????????; do
    [ -S "$candidate" ] || continue
    probe=$(curl -q --silent --noproxy '*' --max-time 1 --unix-socket "$candidate" http://otk-signing/ready) || continue
    [ "$probe" = otk-signing-v1 ] || continue
    [ -z "$broker" ] || fail 'multiple signing brokers are active'
    broker=$candidate
  done
  [ -n "$broker" ] || fail 'broker unavailable'
}

valid_port() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  [ "\${#1}" -le 5 ] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

# -o values are parsed as ssh_config syntax, even when passed as one argv entry.
ssh_path() {
  case "$1" in
    *[!a-zA-Z0-9_./-]*)
      escaped=$(printf '%s' "$1" | sed 's/[\\\\"]/\\\\&/g')
      printf '"%s"' "$escaped" ;;
    *) printf '%s' "$1" ;;
  esac
}

request_auth() {
  find_broker
  cwd=$(pwd -P) || fail 'cannot resolve the working directory'
  destination=$1
  if [ -n "\${2:-}" ]; then
    set -- --data-urlencode "port=$2"
  else
    set --
  fi
  result=$(curl -q --silent --show-error --noproxy '*' --max-time 10 -G \\
    --unix-socket "$broker" --data-urlencode "cwd=$cwd" \\
    --data-urlencode "host=$destination" "$@" http://otk-signing/ssh-auth) || fail 'broker unavailable'
  {
    IFS= read -r decision || fail 'invalid broker response'
    if [ "$decision" = error ]; then
      IFS= read -r detail || fail 'invalid broker response'
      fail "$detail"
    fi
    [ "$decision" = auth ] &&
      IFS= read -r socket && IFS= read -r hostname && IFS= read -r user &&
      IFS= read -r resolved_port && IFS= read -r key || fail 'invalid broker response'
  } <<OTK_SSH_AUTH_REPLY
$result
OTK_SSH_AUTH_REPLY
  case "$socket" in a-??????????) ;; *) fail 'invalid restricted socket' ;; esac
  case "$socket" in *[!a-f0-9-]*) fail 'invalid restricted socket' ;; esac
  [ -n "$hostname" ] && [ -n "$user" ] && [ -n "$key" ] &&
    valid_port "$resolved_port" || fail 'invalid broker response'
}

ssh_auth() {
  if is_git_probe "$@"; then exec /usr/bin/ssh "$@"; fi

  # Rotate safe options to the end of argv while consuming the original prefix.
  remaining=$#
  port=
  while [ "$remaining" -gt 0 ]; do
    case "$1" in
      -p)
        [ "$remaining" -gt 1 ] && valid_port "$2" || fail 'invalid SSH port'
        port=$2; shift 2; remaining=$((remaining - 2)) ;;
      -o)
        [ "$remaining" -gt 1 ] || fail 'missing SSH option value'
        case "$2" in
          SendEnv=GIT_PROTOCOL|BatchMode=yes|BatchMode=no) ;;
          *) fail 'unsupported SSH -o option' ;;
        esac
        set -- "$@" "$1" "$2"; shift 2; remaining=$((remaining - 2)) ;;
      -4|-6|-q|-v|-vv|-vvv|-T|-x|-a)
        set -- "$@" "$1"; shift; remaining=$((remaining - 1)) ;;
      --) shift; remaining=$((remaining - 1)); break ;;
      -*) fail "unsupported SSH option: $1" ;;
      *) break ;;
    esac
  done
  [ "$remaining" -gt 0 ] && [ -n "$1" ] || fail 'missing SSH destination'
  request_auth "$1" "$port"
  shift
  remaining=$((remaining - 1))

  # Reassemble as options, resolved destination, then the original remote command.
  set -- "$@" -- "$user@$hostname"
  while [ "$remaining" -gt 0 ]; do
    set -- "$@" "$1"; shift; remaining=$((remaining - 1))
  done

  pubfile=$(mktemp "\${TMPDIR:-/tmp}/otk-ssh-auth.XXXXXXXX") || fail 'cannot create public key file'
  trap 'rm -f -- "$pubfile"' EXIT
  trap 'exit 1' HUP INT TERM
  chmod 600 "$pubfile"
  printf '%s\\n' "$key" > "$pubfile"
  identity=$(ssh_path "$pubfile")
  agent=$(ssh_path "$socket_dir/$socket")
  status=0
  /usr/bin/ssh -F /dev/null -o IdentitiesOnly=yes -o "IdentityFile=$identity" \\
    -o "IdentityAgent=$agent" -o StrictHostKeyChecking=accept-new -p "$resolved_port" "$@" || status=$?
  exit "$status"
}
ssh_auth "$@"
`;
}
