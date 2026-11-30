#!/bin/sh
set -eu

repo=${ORCA_REPO_PATH:?ORCA_REPO_PATH is not set}
case "$repo" in /*) ;; *) echo 'ORCA_REPO_PATH must be absolute.' >&2; exit 1 ;; esac
[ -d "$repo" ] || { echo 'The Orca project directory does not exist.' >&2; exit 1; }
repo=$(cd "$repo" && pwd -P)

# Serialize launch/start and checkout preparation for the same project.
umask 077
lock_dir="${XDG_RUNTIME_DIR:-$HOME/.cache}/orca-workshop-locks"
mkdir -p "$lock_dir"
key=$(printf '%s' "$repo" | sha256sum | awk '{print $1}')
[ ! -L "$lock_dir/$key.lock" ] || { echo 'The project lock must not be a symlink.' >&2; exit 1; }
exec 9>>"$lock_dir/$key.lock"
flock -w 120 9 || { echo 'Timed out waiting for the project workshop lock.' >&2; exit 1; }

list=$(workshop --project "$repo" list --no-headers)
name=${ORCA_WORKSHOP_NAME:-}
if [ -z "$name" ]; then
    count=$(printf '%s\n' "$list" | awk 'NF >= 2 { n++ } END { print n+0 }')
    [ "$count" -eq 1 ] || { echo 'Expected one workshop; set ORCA_WORKSHOP_NAME when the project has several.' >&2; exit 1; }
    name=$(printf '%s\n' "$list" | awk 'NF >= 2 { print $1; exit }')
fi
case "$name" in ''|*[!a-z0-9-]*|-*|*-) echo 'Invalid workshop name.' >&2; exit 1 ;; esac
status=$(printf '%s\n' "$list" | awk -v name="$name" '$1 == name { print $2; exit }')
case "$status" in
    Off) workshop --project "$repo" launch "$name" >&2 ;;
    Stopped) workshop --project "$repo" start "$name" >&2 ;;
    Ready) ;;
    '') echo "Workshop $name is not defined for this project." >&2; exit 1 ;;
    *) echo "Workshop $name is $status; resolve it before launching an agent." >&2; exit 1 ;;
esac

info=$(workshop --project "$repo" info "$name")
host=$(printf '%s\n' "$info" | awk '$1 == "hostname:" { print $2; exit }')
validate_host() {
    case "$1" in
        ''|.*|-*|*..*|*[!a-zA-Z0-9.-]*|*.|*.wp.*) echo 'Workshop returned an invalid hostname.' >&2; exit 1 ;;
        *.wp) ;;
        *) echo 'Workshop returned a hostname outside the .wp domain.' >&2; exit 1 ;;
    esac
}
validate_host "$host"

# Orca's built-in SSH client does not honor Workshop's KnownHostsCommand and
# certificate-only host-key policy. A direct ProxyCommand makes Orca use
# system OpenSSH, which performs Workshop's normal certificate verification.
nc=$(command -v nc) || { echo 'Install netcat (nc) on the host for the Workshop SSH connection.' >&2; exit 1; }
case "$nc" in
    /*) ;;
    *) echo 'The nc executable must have an absolute path.' >&2; exit 1 ;;
esac
case "$nc" in *[!a-zA-Z0-9_./-]*) echo 'The nc executable path contains unsupported characters.' >&2; exit 1 ;; esac
[ -x "$nc" ] || { echo 'The nc executable is not executable.' >&2; exit 1; }

# Through a proxy OpenSSH verifies the literal target name, so use the
# canonical hostname from ssh_config, which matches Workshop's certificate.
resolved=$(ssh -G -- "$host" 2>/dev/null) || { echo 'Cannot resolve the Workshop SSH configuration.' >&2; exit 1; }
canonical=$(printf '%s\n' "$resolved" | awk '$1 == "hostname" { print $2; exit }')
validate_host "$canonical"
canonical_config=$(ssh -G -- "$canonical" 2>/dev/null) || { echo 'Cannot resolve the canonical Workshop SSH configuration.' >&2; exit 1; }
if printf '%s\n%s\n' "$resolved" "$canonical_config" | awk '
    ($1 == "proxycommand" || $1 == "proxyjump") && $2 != "none" { found = 1 }
    END { exit !found }
'; then
    echo 'Workshop SSH already has a ProxyCommand or ProxyJump; refusing to override it.' >&2
    exit 1
fi
proxy="$nc %h %p"

# Use Workshop's host and user certificates; never relax host-key verification.
ssh -o "ProxyCommand=$proxy" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -- "$canonical" true

workshop --project "$repo" exec -I "$name" -- sh -s -- /project >&2 <<'ORCA_WORKSHOP_PREPARE'
__WORKSHOP_PREPARE_SCRIPT__
ORCA_WORKSHOP_PREPARE

# Names and hostnames are validated above; no credential enters the result.
printf '{"schemaVersion":1,"connection":{"type":"ssh","projectRoot":"/home/workshop/orca/workspaces/.workshop-source/repo","target":{"label":"Workshop %s","host":"%s","port":22,"username":"workshop","proxyCommand":"%s"}}}\n' "$name" "$canonical" "$proxy"
