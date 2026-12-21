// SPDX-License-Identifier: LGPL-3.0-only
export const signingWrapperMarker = "# OTK-managed Git SSH signing wrapper";
export const signingWrapperVersion = 2;

/** Generate the same POSIX shell client for host, live homes and launch binds. */
export function renderGitSigningWrapper(target: "host" | "container"): string {
  const data = target === "host"
    ? '"$HOME/.local/share/otk/signing"'
    : '"$HOME/.local/share/otk-signing"';
  return `#!/bin/sh
${signingWrapperMarker}
set -eu
socket_dir=${data}

fail() {
  printf '%s\n' "OTK signing: $*" >&2
  exit 1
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

checkout_request() {
  root=$(git rev-parse --path-format=absolute --show-toplevel) || fail 'cannot find Git checkout'
  common=$(git rev-parse --path-format=absolute --git-common-dir) || fail 'cannot find Git common directory'
  find_broker
  requested=$(requested_fingerprint) || exit 1
  case "$requested" in
    host-path:*) param="keyPath=\${requested#host-path:}" ;;
    *) param="fingerprint=$requested" ;;
  esac
  result=$(curl -q --silent --show-error --noproxy '*' --max-time 10 -G \
    --unix-socket "$broker" --data-urlencode "root=$root" \
    --data-urlencode "common=$common" --data-urlencode "$param" \
    "http://otk-signing/$1") || fail 'broker unavailable'
  { IFS= read -r decision; IFS= read -r detail; IFS= read -r key || :; } <<OTK_SIGNING_REPLY
$result
OTK_SIGNING_REPLY
  [ "$decision" != error ] || fail "$detail"
}

requested_fingerprint() {
  reference=$(git config --includes --get user.signingKey) || {
    status=$?
    [ "$status" -eq 1 ] || fail 'cannot read Git user.signingKey'
    printf '%s\\n' default
    return
  }
  [ -n "$reference" ] || fail 'user.signingKey is set but empty'
  case "$reference" in
    key::*) info=$(printf '%s\\n' "\${reference#key::}" | ssh-keygen -E sha256 -lf - 2>/dev/null) ;;
    'ssh-'*' '*|'ecdsa-'*' '*|'sk-'*' '*)
      info=$(printf '%s\\n' "$reference" | ssh-keygen -E sha256 -lf - 2>/dev/null) ;;
    *)
      path=$(git config --includes --type=path --get user.signingKey) ||
        fail "cannot resolve user.signingKey: $reference"
      if [ ! -f "$path" ]; then
        printf 'host-path:%s\\n' "$path"
        return
      fi
      info=$(ssh-keygen -E sha256 -lf "$path" 2>/dev/null) ;;
  esac || fail "cannot resolve user.signingKey: $reference"
  case "$info" in
    *'
'*) fail "user.signingKey points to more than one key: $reference" ;;
  esac
  IFS=' ' read -r bits fingerprint rest <<OTK_FINGERPRINT
$info
OTK_FINGERPRINT
  case "$fingerprint" in
    SHA256:*) printf '%s\\n' "$fingerprint" ;;
    *) fail "cannot resolve user.signingKey: $reference" ;;
  esac
}

sign() {
  namespace= input= seen_key=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -n) [ "$#" -gt 1 ] || fail 'missing namespace'; namespace=$2; shift ;;
      -f) [ "$#" -gt 1 ] || fail 'missing key'; seen_key=1; shift ;;
      -U) ;;
      -*) fail 'unsupported sign arguments' ;;
      *) [ "$#" -eq 1 ] || fail 'unsupported sign arguments'; input=$1 ;;
    esac
    shift
  done
  [ "$namespace" = git ] && [ "$seen_key" -eq 1 ] || fail 'expected Git SSHSIG signing'
  checkout_request sign
  [ "$decision" = sign ] || fail 'invalid signing broker response'
  case "$detail" in a-??????????) ;; *) fail 'invalid restricted socket' ;; esac
  case "$detail" in */*|*..*) fail 'invalid restricted socket' ;; esac
  case "$input" in ''|/*) ;; *) input=$PWD/$input ;; esac
  temp=$(mktemp -d "\${TMPDIR:-/tmp}/otk-sign.XXXXXXXX") || fail 'cannot create public-key directory'
  trap 'rm -f -- "$temp/key.pub"; rmdir -- "$temp"' EXIT
  trap 'exit 1' HUP INT TERM
  printf '%s\n' "$key" > "$temp/key.pub"
  SSH_AUTH_SOCK="$socket_dir/$detail" ssh-keygen -Y sign -n git -f "$temp/key.pub" -U \
    \${input:+"$input"} || fail 'restricted signing failed (key may be withdrawn, unavailable, or refused)'
}

dispatch() {
  case "$*" in
    --default-key)
      checkout_request key
      [ "$decision" = key ] || fail 'no OTK signing key selected'
      printf 'key::%s\n' "$detail"
      return ;;
  esac
  case "\${1-}:\${2-}" in
    -Y:verify|-Y:find-principals|-Y:check-novalidate) unset SSH_AUTH_SOCK; exec ssh-keygen "$@" ;;
    -Y:sign)
      shift 2
      sign "$@" ;;
    *) fail 'unsupported ssh-keygen operation' ;;
  esac
}
dispatch "$@"
`;
}
