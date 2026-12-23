#!/usr/bin/env bash
# 构建 Windows 安装包 + SHA256SUMS.txt。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
VERSION="${VERSION:-$(tr -d '[:space:]' < "$ROOT/VERSION")}"
DIST="$ROOT/dist"
mkdir -p "$DIST"

VERSION="$VERSION" "$ROOT/scripts/build-windows.sh"
(
  cd "$DIST"
  rm -f SHA256SUMS.txt
  FILES=()
  [[ -f "jt-workbench-$VERSION-windows-x64-setup.exe" ]] && FILES+=("jt-workbench-$VERSION-windows-x64-setup.exe")
  if [[ ${#FILES[@]} -gt 0 ]]; then
    sha256sum "${FILES[@]}" > SHA256SUMS.txt
    cat SHA256SUMS.txt
  fi
)
