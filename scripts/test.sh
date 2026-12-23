#!/usr/bin/env bash
# 原生客户端检查：Windows C# Core 单元测试 + WinForms 编译。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
VERSION="$(tr -d '[:space:]' < VERSION)"
DOTNET="${DOTNET:-$(command -v dotnet || true)}"
if [[ -z "$DOTNET" && -x "${HOME}/tools/dotnet/dotnet" ]]; then DOTNET="${HOME}/tools/dotnet/dotnet"; fi
if [[ -z "$DOTNET" && -x /root/tools/dotnet/dotnet ]]; then DOTNET=/root/tools/dotnet/dotnet; fi
if [[ -z "$DOTNET" || ! -x "$DOTNET" ]]; then
  echo "缺少 .NET 8 SDK：请安装 dotnet 或用 DOTNET=/path/to/dotnet 指定。" >&2
  exit 1
fi

echo "==> dotnet test (JtWorkbench.Core, net8.0)"
"$DOTNET" test "$ROOT/windows/tests/JtWorkbench.Core.Tests/JtWorkbench.Core.Tests.csproj" \
  -c Release -f net8.0 --nologo -p:Version="$VERSION"

echo "==> dotnet build (WinForms, net48)"
"$DOTNET" build "$ROOT/windows/src/JtWorkbench.App/JtWorkbench.App.csproj" \
  -c Release --nologo -p:Version="$VERSION"

echo "全部检查通过。"
