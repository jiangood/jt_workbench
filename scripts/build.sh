#!/usr/bin/env bash
# 构建 Windows 便携 zip + Android APK + SHA256SUMS.txt。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
VERSION="${VERSION:-$(tr -d '[:space:]' < VERSION)}"
DIST="$ROOT/dist"
mkdir -p "$DIST"

VERSION="$VERSION" "$ROOT/scripts/build-windows.sh"
if [[ "${SKIP_ANDROID:-0}" != "1" ]]; then
  VERSION="$VERSION" "$ROOT/scripts/build-android.sh"
fi
(
  cd "$DIST"
  rm -f SHA256SUMS.txt
  FILES=("JtWorkbench-$VERSION-windows-amd64.zip")
  [[ -f "jt-workbench-$VERSION.apk" ]] && FILES+=("jt-workbench-$VERSION.apk")
  sha256sum "${FILES[@]}" > SHA256SUMS.txt
  cat SHA256SUMS.txt
)
