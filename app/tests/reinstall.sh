#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/../.."
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT
repo="$sandbox/local checkout"
mkdir -p "$repo" "$sandbox/bin"
cp install.sh "Reinstall Tokamaq.command" "$repo/"
cd "$repo"

export TMPDIR="$sandbox" TOKAMAQ_INSTALL_DIR="$sandbox/Apps"
export TOKAMAQ_TRASH_DIR="$sandbox/Trash" TOKAMAQ_BUILT_APP="$sandbox/build.app"
export PATH="$sandbox/bin:$PATH"
app="$TOKAMAQ_INSTALL_DIR/Tokamaq.app"
mkdir -p "$app/Contents" "$TOKAMAQ_BUILT_APP/Contents"
touch "$app/Contents/old" "$TOKAMAQ_BUILT_APP/Contents/new" "$sandbox/running"

for tool in pgrep osascript open; do
  cat > "$sandbox/bin/$tool" <<'STUB'
#!/bin/bash
case "${0##*/}" in
  pgrep) test -f "$TMPDIR/running" ;;
  osascript) unlink "$TMPDIR/running" ;;
  open) echo "$1" > "$TMPDIR/reopened" ;;
esac
STUB
  chmod +x "$sandbox/bin/$tool"
done

launcher="./Reinstall Tokamaq.command"
if TOKAMAQ_BUILD_COMMAND=false "$launcher"; then exit 1; fi
test -f "$app/Contents/old"
test -f "$sandbox/running"

shlock -p $$ -f "$sandbox/tokamaq-install-$UID.lock"
if TOKAMAQ_BUILD_COMMAND=true "$launcher"; then exit 1; fi
test -f "$sandbox/running"
unlink "$sandbox/tokamaq-install-$UID.lock"

TOKAMAQ_BUILD_COMMAND=true "$launcher"
test -f "$app/Contents/new"
test -f "$TOKAMAQ_TRASH_DIR"/*/Contents/old
test "$(cat "$sandbox/reopened")" = "$app"
