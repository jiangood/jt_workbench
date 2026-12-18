#!/usr/bin/env bash
# 构建 Windows 安装包：C# / .NET Framework 4.8 WinForms（发布目录 + Inno Setup setup.exe）。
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
SETUP_NAME="jt-workbench-$VERSION-windows-x64-setup.exe"
OUT="$DIST/$NAME"
mkdir -p "$DIST"
rm -rf "$OUT" "$DIST/$NAME.zip" "$DIST/$SETUP_NAME" "$DIST/$SETUP_NAME.sha256"

echo "==> 发布 C# WinForms Windows 程序（.NET Framework 4.8，version=$VERSION）"
"$DOTNET" publish "$ROOT/windows/src/JtWorkbench.App/JtWorkbench.App.csproj" \
  -c Release --no-self-contained \
  -p:DebugType=none -p:DebugSymbols=false \
  -p:Version="$VERSION" \
  -p:InformationalVersion="$VERSION" \
  -p:IncludeSourceRevisionInInformationalVersion=false \
  --nologo -o "$OUT"
if [[ ! -f "$OUT/JtWorkbench.exe" ]]; then echo "未找到发布产物: $OUT/JtWorkbench.exe" >&2; exit 1; fi
printf '%s\n' "$VERSION" > "$OUT/VERSION"

ISCC="${ISCC:-}"
if [[ -z "$ISCC" ]] || [[ ! -x "$ISCC" ]]; then
  ISCC=""
  for cand in \
    "$(command -v iscc 2>/dev/null || true)" \
    "$(command -v ISCC.exe 2>/dev/null || true)" \
    "/c/Program Files (x86)/Inno Setup 6/ISCC.exe" \
    "/c/Program Files/Inno Setup 6/ISCC.exe" \
    "/c/Program Files (x86)/Inno Setup 5/ISCC.exe"; do
    if [[ -n "$cand" && -x "$cand" ]]; then ISCC="$cand"; break; fi
  done
fi

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=1 ;;
  *) IS_WINDOWS=0 ;;
esac

if [[ -z "$ISCC" ]]; then
  if [[ "$IS_WINDOWS" == "1" || "${REQUIRE_INSTALLER:-0}" == "1" ]]; then
    echo "缺少 Inno Setup（ISCC.exe）：请安装 Inno Setup 6 或用 ISCC=/path/to/ISCC.exe 指定。" >&2
    exit 1
  fi
  echo "==> 未找到 Inno Setup，跳过安装包构建（仅生成发布目录 $OUT；Windows/CI 上会生成 $SETUP_NAME）"
  ls -lh "$OUT/JtWorkbench.exe"
  exit 0
fi

if command -v cygpath >/dev/null 2>&1; then
  STAGE_PATH="$(cygpath -w "$OUT")"
  DIST_PATH="$(cygpath -w "$DIST")"
  ISS_PATH="$(cygpath -w "$ROOT/windows/installer/JtWorkbench.iss")"
else
  STAGE_PATH="$OUT"
  DIST_PATH="$DIST"
  ISS_PATH="$ROOT/windows/installer/JtWorkbench.iss"
fi

echo "==> 生成 Windows 安装包（Inno Setup：$SETUP_NAME）"
MSYS2_ARG_CONV_EXCL='*' MSYS_NO_PATHCONV=1 "$ISCC" \
  "/DAppVersion=$VERSION" \
  "/DStageDir=$STAGE_PATH" \
  "/DOutputDir=$DIST_PATH" \
  "$ISS_PATH"

if [[ ! -f "$DIST/$SETUP_NAME" ]]; then
  echo "未找到安装包产物: $DIST/$SETUP_NAME" >&2
  exit 1
fi
(cd "$DIST" && sha256sum "$SETUP_NAME" > "$SETUP_NAME.sha256")
ls -lh "$DIST/$SETUP_NAME" "$DIST/$SETUP_NAME.sha256"
