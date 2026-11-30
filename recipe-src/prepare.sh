#!/bin/sh
set -eu

# This runs as the workshop user. The paths are fixed by the storage SDK.
project=${1:?missing project mount}
config="$HOME/.config/orca"
managed="$HOME/.orca"
workspaces="$HOME/orca/workspaces"
for path in "$config" "$managed" "$workspaces"; do
    [ -d "$path" ] || { printf 'Missing persistent mount: %s\n' "$path" >&2; exit 1; }
    target=$(findmnt -n -o TARGET -T "$path") || { printf 'Cannot inspect mount: %s\n' "$path" >&2; exit 1; }
    [ "$target" = "$path" ] || {
        printf 'Not a dedicated persistent mount: %s. Add the orca-storage SDK.\n' "$path" >&2
        exit 1
    }
done

if systemctl --user is-active --quiet orca-remote.service 2>/dev/null; then
    echo 'The orca-remote server is active in this workshop; the SSH recipe needs a separate Orca profile.' >&2
    exit 1
fi

git -C "$project" rev-parse --is-inside-work-tree >/dev/null || {
    echo 'The mounted project is not an accessible Git checkout.' >&2
    exit 1
}
git -C "$project" rev-parse --verify HEAD >/dev/null || {
    echo 'The mounted project does not have a commit to create a workspace from.' >&2
    exit 1
}
source_dir="$workspaces/.workshop-source"
[ ! -L "$source_dir" ] || { echo 'The Workshop source directory must not be a symlink.' >&2; exit 1; }
if [ ! -e "$source_dir" ]; then
    mkdir -m 700 "$source_dir"
    printf '%s\n' 'orca-workshop-source-v1' > "$source_dir/.owner"
fi
[ -f "$source_dir/.owner" ] && [ ! -L "$source_dir/.owner" ] &&
    [ "$(cat "$source_dir/.owner")" = 'orca-workshop-source-v1' ] || {
        echo 'The Workshop source directory is not owned by this recipe.' >&2; exit 1;
    }
lock="$source_dir/setup.lock"
[ ! -L "$lock" ] || { echo 'The Workshop checkout lock must not be a symlink.' >&2; exit 1; }
exec 9>>"$lock"
flock -w 120 9 || { echo 'Timed out waiting for the Workshop checkout lock.' >&2; exit 1; }

checkout="$source_dir/repo"
[ ! -L "$checkout" ] || { echo 'The Workshop source checkout must not be a symlink.' >&2; exit 1; }
if [ ! -e "$checkout" ]; then
    git clone --no-hardlinks -- "$project" "$checkout" >&2
    # /project is a fetch source, not the agent's upstream push destination.
    git -C "$checkout" remote rename origin workshop-source
    git -C "$checkout" remote set-url --push workshop-source /dev/null
else
    [ -d "$checkout/.git" ] && [ ! -L "$checkout" ] || { echo 'Existing Workshop checkout is not a normal Git repository.' >&2; exit 1; }
    source=$(git -C "$checkout" remote get-url workshop-source)
    [ "$source" = "$project" ] || { echo 'Existing Workshop checkout has a different source.' >&2; exit 1; }
    push_target=$(git -C "$checkout" remote get-url --push workshop-source)
    [ "$push_target" = /dev/null ] || { echo 'The Workshop source remote is not protected against pushes.' >&2; exit 1; }
    [ -z "$(git -C "$checkout" status --porcelain)" ] || { echo 'The Workshop source checkout has local changes; refusing to update it.' >&2; exit 1; }
    git -C "$checkout" fetch --prune workshop-source >&2
    upstream=$(git -C "$checkout" rev-parse --abbrev-ref --symbolic-full-name '@{u}') || {
        echo 'The Workshop source checkout has no upstream branch.' >&2; exit 1;
    }
    git -C "$checkout" merge-base --is-ancestor HEAD "$upstream" || {
        echo 'The Workshop source checkout diverged from its upstream; refusing to change it.' >&2; exit 1;
    }
    git -C "$checkout" merge --ff-only "$upstream" >&2
fi
