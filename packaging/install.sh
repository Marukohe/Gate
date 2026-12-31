#!/bin/sh
set -eu
umask 077

# User-facing messages (matching confirmed spec v4 / pub/term.js).
msg_dl_failed_1="The download stopped."
msg_dl_failed_2="Check your connection, then run the command again."

root=${GATE_INSTALL_ROOT:-"$HOME/.local/share/gate"}
bindir=${GATE_BIN_DIR:-"$HOME/.local/bin"}
base=${GATE_RELEASE_BASE:-https://github.com/Marukohe/Gate/releases/latest/download}
case $(uname -s) in Linux) os=linux;; Darwin) os=darwin;; *) echo "Unsupported OS" >&2; exit 1;; esac
case $(uname -m) in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) echo "Unsupported CPU" >&2; exit 1;; esac
target=gate-bun-$os-$arch
is_tty=0
if [ -t 2 ]; then is_tty=1; fi

mkdir -p "$root/versions" "$bindir"
updated=0
prev_name=""
prev_ver=""
if [ -f "$root/current" ]; then
    prev_name=$(cat "$root/current" 2>/dev/null || true)
    prev_dir="$root/versions/$prev_name"
    if [ -n "$prev_name" ] && [ -x "$prev_dir/runtime" ]; then
        prev_ver=$("$prev_dir/runtime" "$prev_dir/bin/gate.js" --version 2>/dev/null | tr -d '\r\n' || true)
    fi
fi

meta=$(curl -fLsS "$base/$target.json" 2>/dev/null || true)
target_ver=$(printf '%s' "$meta" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
expected=$(printf '%s' "$meta" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
installed_ver="$prev_ver"

if [ -n "$prev_ver" ] && [ -n "$target_ver" ] && [ "$prev_ver" = "$target_ver" ]; then
    status_line="Gate $prev_ver is already installed."
else
    if [ -z "$expected" ]; then
        expected=$(curl -fLsS "$base/$target.tar.gz.sha256" 2>/dev/null || true)
        expected=${expected%% *}
        if [ -z "$expected" ]; then
            printf '%s\n%s\n' "$msg_dl_failed_1" "$msg_dl_failed_2" >&2
            exit 1
        fi
    fi
    dir=$(mktemp -d "$root/versions/build.XXXXXXXX")
    cleanup() { rm -rf "$dir" "$root/current.tmp.$$"; }
    trap 'cleanup; exit 130' INT
    trap 'cleanup; exit 143' TERM
    trap 'cleanup; exit 129' HUP
    trap 'cleanup' EXIT
    if [ "$is_tty" -eq 1 ]; then
        size_bytes=$(curl -fLsSI "$base/$target.tar.gz" 2>/dev/null | tr -d '\r' | awk 'tolower($1)=="content-length:" { v=$2 } END { print v }')
        size_label=""
        case "$size_bytes" in
            ''|*[!0-9]*) ;;
            *) if [ "$size_bytes" -gt 0 ]; then
                   size_mb=$(( (size_bytes + 524288) / 1048576 ))
                   [ "$size_mb" -ge 1 ] && size_label=" ($size_mb MB)"
               fi;;
        esac
        if [ -n "$target_ver" ]; then
            echo "Downloading Gate $target_ver$size_label"
        else
            echo "Downloading Gate$size_label"
        fi
        if ! curl -fL --progress-bar "$base/$target.tar.gz" -o "$dir/archive"; then
            printf '\n%s\n%s\n' "$msg_dl_failed_1" "$msg_dl_failed_2" >&2
            exit 1
        fi
    else
        if ! curl -fLsS "$base/$target.tar.gz" -o "$dir/archive" 2>/dev/null; then
            printf '%s\n%s\n' "$msg_dl_failed_1" "$msg_dl_failed_2" >&2
            exit 1
        fi
    fi
    if command -v sha256sum >/dev/null; then actual=$(sha256sum "$dir/archive"); else actual=$(shasum -a 256 "$dir/archive"); fi
    [ "${actual%% *}" = "$expected" ] || { echo "Checksum mismatch" >&2; exit 1; }
    tar -xzf "$dir/archive" -C "$dir"
    rm "$dir/archive"
    installed_ver=$("$dir/runtime" "$dir/bin/gate.js" --version | tr -d '\r\n')
    new_name=$(basename "$dir")
    printf '%s\n' "$new_name" > "$root/current.tmp.$$"
    mv -f "$root/current.tmp.$$" "$root/current"
    trap - INT TERM HUP EXIT
    if [ -n "$prev_ver" ]; then
        updated=1
        status_line="Updated to Gate $installed_ver"
    else
        status_line="Installed Gate $installed_ver"
    fi
    # Keep the previous release for rollback and remove older unused versions.
    for entry in "$root/versions"/*; do
        [ -d "$entry" ] || continue
        name=$(basename "$entry")
        if [ "$name" != "$new_name" ] && [ "$name" != "$prev_name" ]; then
            rm -rf "$entry"
        fi
    done
fi

# Keep a stable runtime path so macOS privacy permissions persist across Gate updates.
active_dir="$root/versions/$(cat "$root/current")"
if [ -x "$active_dir/runtime" ]; then
    mkdir -p "$root/bin"
    dst="$root/bin/gate-runtime"
    if command -v sha256sum >/dev/null; then
        s1=$(sha256sum "$active_dir/runtime"); s2=$([ -x "$dst" ] && sha256sum "$dst" || true)
    else
        s1=$(shasum -a 256 "$active_dir/runtime"); s2=$([ -x "$dst" ] && shasum -a 256 "$dst" || true)
    fi
    if [ "${s1%% *}" != "${s2%% *}" ]; then
        cp "$active_dir/runtime" "$dst.tmp.$$"
        chmod 755 "$dst.tmp.$$"
        mv -f "$dst.tmp.$$" "$dst"
    fi
fi

# The stable launcher resolves the active version after each update.
cat > "$root/gate.tmp.$$" <<'LAUNCH'
#!/bin/sh
set -eu
root=$(dirname "$(readlink "$0" || echo "$0")")
dir="$root/versions/$(cat "$root/current")"
rt="$root/bin/gate-runtime"
[ -x "$rt" ] || rt="$dir/runtime"
exec "$rt" "$dir/bin/gate.js" "$@"
LAUNCH
chmod 755 "$root/gate.tmp.$$"
mv -f "$root/gate.tmp.$$" "$root/gate"
if [ -e "$bindir/gate" ] && [ "$(readlink "$bindir/gate" || true)" != "$root/gate" ]; then
    echo "Existing gate at $bindir/gate; choose another GATE_BIN_DIR." >&2; exit 1
fi
ln -sf "$root/gate" "$bindir/gate"

add_path_line() {
    profile="$1"
    if ! grep -Fqx "$line" "$profile" 2>/dev/null; then
        printf '\n%s\n' "$line" >> "$profile"
    fi
}

on_path=0
case ":$PATH:" in
    *":$bindir:"*) on_path=1;;
    *) if [ "$bindir" = "$HOME/.local/bin" ]; then
           line='export PATH="$HOME/.local/bin:$PATH"'
           case "${SHELL:-}" in
               */zsh) add_path_line "$HOME/.zshrc";;
               */bash)
                   add_path_line "$HOME/.bashrc"
                   if [ -f "$HOME/.bash_profile" ]; then
                       add_path_line "$HOME/.bash_profile"
                   else
                       add_path_line "$HOME/.profile"
                   fi
                   ;;
               *) add_path_line "$HOME/.profile";;
           esac
       fi;;
esac

shell_quote() {
    case "$1" in
        ''|*[!A-Za-z0-9_./:@%+=,-]*)
            printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
            ;;
        *)
            printf '%s' "$1"
            ;;
    esac
}

if [ "$on_path" -eq 1 ]; then
    cmd="gate"
else
    cmd=$(shell_quote "$bindir/gate")
fi

install_status="installed"
if [ "$updated" -eq 1 ]; then
    install_status="updated"
elif [ -n "$prev_ver" ] && [ -n "$target_ver" ] && [ "$prev_ver" = "$target_ver" ]; then
    install_status="already"
fi

post_msg=""
if [ -x "$active_dir/runtime" ] && [ -f "$active_dir/bin/post-install.js" ]; then
    post_msg=$("$active_dir/runtime" "$active_dir/bin/post-install.js" \
        --status "$install_status" \
        --version "$installed_ver" \
        --cmd "$cmd" \
        --root "$root" 2>/dev/null || true)
fi

if [ -n "$post_msg" ]; then
    printf '%s\n' "$post_msg"
else
    printf '%s\n\n' "$status_line"
    if [ "$updated" -eq 1 ]; then
        printf 'Restart Gate with the same options or service you used to start it.\n'
    else
        printf 'Start it with:\n  %s\n' "$cmd"
    fi
fi
