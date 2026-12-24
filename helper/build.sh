#!/usr/bin/env bash
# Cross-compile snmp-helper for every VS Code platform target into
# ../bin/<platform>/snmp-helper(.exe).
#
# Usage: ./build.sh [platform ...]   (default: all platforms)
#        GO=/path/to/go ./build.sh linux-x64
set -euo pipefail
cd "$(dirname "$0")"

GO="${GO:-go}"
BIN_DIR="${BIN_DIR:-../bin}"

# platform:GOOS:GOARCH:exe-suffix
ALL=(
  "linux-x64:linux:amd64:"
  "linux-arm64:linux:arm64:"
  "darwin-x64:darwin:amd64:"
  "darwin-arm64:darwin:arm64:"
  "win32-x64:windows:amd64:.exe"
)

want=("$@")
for entry in "${ALL[@]}"; do
  IFS=: read -r platform goos goarch suffix <<<"$entry"
  if [ "${#want[@]}" -gt 0 ]; then
    skip=1
    for w in "${want[@]}"; do [ "$w" = "$platform" ] && skip=0; done
    [ "$skip" -eq 1 ] && continue
  fi
  out="$BIN_DIR/$platform/snmp-helper$suffix"
  mkdir -p "$(dirname "$out")"
  echo "building $platform -> $out"
  CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    "$GO" build -trimpath -ldflags "-s -w" -o "$out" .
done
echo "done"
