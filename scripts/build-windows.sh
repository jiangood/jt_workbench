#!/usr/bin/env bash
# 构建 Windows 便携包：C# / .NET Framework 4.8 WinForms（单个发布目录 + zip）。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
VERSION="${VERSION:-$(tr -d '[:space:]' < VERSION)}"
DOTNET="${DOTNET:-$(command -v dotnet || true)}"
if [[ -z "$DOTNET" && -x "${HOME}/tools/dotnet/dotnet" ]]; then DOTNET="${HOME}/tools/dotnet/dotnet"; fi
if [[ -z "$DOTNET" && -x /root/tools/dotnet/dotnet ]]; then DOTNET=/root/tools/dotnet/dotnet; fi
if [[ -z "$DOTNET" || ! -x "$DOTNET" ]]; then
  echo "缺少 .NET 8 SDK：请安装 dotnet 或用 DOTNET=/path/to/dotnet 指定。" >&2
  exit 1
fi

DIST="$ROOT/dist"
NAME="JtWorkbench-$VERSION-windows-amd64"
EXE_NAME="JtWorkbench-$VERSION.exe"
OUT="$DIST/$NAME"
mkdir -p "$DIST"
rm -rf "$OUT" "$DIST/$NAME.zip"

echo "==> 发布 C# WinForms Windows 程序（.NET Framework 4.8，version=$VERSION）"
"$DOTNET" publish "$ROOT/windows/src/JtWorkbench.App/JtWorkbench.App.csproj" \
  -c Release --no-self-contained \
  -p:DebugType=none -p:DebugSymbols=false \
  -p:Version="$VERSION" \
  -p:InformationalVersion="$VERSION" \
  -p:IncludeSourceRevisionInInformationalVersion=false \
  --nologo -o "$OUT"

if [[ -f "$OUT/JtWorkbench.exe" ]]; then
  mv "$OUT/JtWorkbench.exe" "$OUT/$EXE_NAME"
  if [[ -f "$OUT/JtWorkbench.exe.config" ]]; then mv "$OUT/JtWorkbench.exe.config" "$OUT/$EXE_NAME.config"; fi
fi
if [[ ! -f "$OUT/$EXE_NAME" ]]; then echo "未找到发布产物: $OUT/$EXE_NAME" >&2; exit 1; fi
printf '%s\n' "$VERSION" > "$OUT/VERSION"

echo "==> 打包 Windows 归档"
if command -v zip >/dev/null 2>&1; then
  (cd "$OUT" && zip -qr "$DIST/$NAME.zip" *)
elif command -v python3 >/dev/null 2>&1; then
  python3 - "$DIST" "$NAME" <<'PY'
import os, sys, zipfile
dist, name = sys.argv[1], sys.argv[2]
root = os.path.join(dist, name)
out = os.path.join(dist, name + ".zip")
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for base, _, files in os.walk(root):
        for f in files:
            p = os.path.join(base, f)
            zf.write(p, os.path.relpath(p, root))
PY
else
  echo "缺少归档工具: 需要 zip 或 python3" >&2; exit 1
fi
ls -lh "$OUT/$EXE_NAME" "$DIST/$NAME.zip"
