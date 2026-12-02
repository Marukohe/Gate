#!/bin/sh
set -eu
umask 077
root=${GATE_INSTALL_ROOT:-"$HOME/.local/share/gate"}
bindir=${GATE_BIN_DIR:-"$HOME/.local/bin"}
base=${GATE_RELEASE_BASE:-https://github.com/Marukohe/Gate/releases/latest/download}
case $(uname -s) in Linux) os=linux;; Darwin) os=darwin;; *) echo "Unsupported OS" >&2; exit 1;; esac
case $(uname -m) in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) echo "Unsupported CPU" >&2; exit 1;; esac
target=gate-@RUNTIME@-$os-$arch
mkdir -p "$root/versions" "$bindir"
if [ ! -f "$root/current" ]; then
    dir=$(mktemp -d "$root/versions/build.XXXXXXXX")
    trap 'rm -rf "$dir"' EXIT
    curl -fLsS "$base/$target.tar.gz" -o "$dir/archive"
    expected=$(curl -fLsS "$base/$target.tar.gz.sha256")
    expected=${expected%% *}
    if command -v sha256sum >/dev/null; then actual=$(sha256sum "$dir/archive"); else actual=$(shasum -a 256 "$dir/archive"); fi
    [ "${actual%% *}" = "$expected" ] || { echo "Checksum mismatch" >&2; exit 1; }
    tar -xzf "$dir/archive" -C "$dir"
    rm "$dir/archive"
    "$dir/runtime" "$dir/bin/gate.js" --version >/dev/null
    # Link a fully staged pointer without overwriting another installation.
    basename "$dir" > "$dir/pointer"
    if ln "$dir/pointer" "$root/current" 2>/dev/null; then trap - EXIT; else rm -rf "$dir"; trap - EXIT; fi
fi
# The stable launcher resolves the active version after each update.
cat > "$root/gate.tmp.$$" <<'LAUNCH'
#!/bin/sh
set -eu
root=$(dirname "$(readlink "$0" || echo "$0")")
dir="$root/versions/$(cat "$root/current")"
exec "$dir/runtime" "$dir/bin/gate.js" "$@"
LAUNCH
chmod 755 "$root/gate.tmp.$$"
mv -f "$root/gate.tmp.$$" "$root/gate"
if [ -e "$bindir/gate" ] && [ "$(readlink "$bindir/gate" || true)" != "$root/gate" ]; then
    echo "Existing gate at $bindir/gate; choose another GATE_BIN_DIR." >&2; exit 1
fi
ln -sf "$root/gate" "$bindir/gate"
case ":$PATH:" in
    *":$bindir:"*) ;;
    *) if [ "$bindir" = "$HOME/.local/bin" ]; then
           case "${SHELL:-}" in
               */zsh) profile="$HOME/.zshrc";;
               */bash) profile="$HOME/.bashrc";;
               *) profile="$HOME/.profile";;
           esac
           line='export PATH="$HOME/.local/bin:$PATH"'
           if ! grep -Fqx "$line" "$profile" 2>/dev/null; then printf '\n%s\n' "$line" >> "$profile"; fi
           echo "Gate will be on PATH in your next shell. In this shell use $bindir/gate."
       else echo "Launcher: $bindir/gate"; fi;;
esac
exec "$bindir/gate" "$@"
