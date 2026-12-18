#!/usr/bin/env bash
# 构建 Android Release APK（Kotlin + Jetpack Compose）。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${VERSION:-$(tr -d '[:space:]' < "$ROOT/VERSION")}"
ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
cd "$ROOT/android"
if [[ -z "$ANDROID_HOME" && -f local.properties ]]; then
  ANDROID_HOME="$(sed -n 's/^sdk\.dir=//p' local.properties | head -1)"
fi
if [[ -z "$ANDROID_HOME" ]]; then
  echo "未找到 Android SDK：请设置 ANDROID_HOME（或 ANDROID_SDK_ROOT），或写入 android/local.properties 的 sdk.dir。" >&2
  exit 1
fi
if [[ ! -d "$ANDROID_HOME" ]]; then echo "Android SDK 目录不存在: $ANDROID_HOME" >&2; exit 1; fi
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"
if [[ ! -f local.properties || "${FORCE_LOCAL_PROPERTIES:-0}" == "1" ]]; then
  echo "sdk.dir=$ANDROID_HOME" > local.properties
fi

echo "==> 构建 Android APK（version=$VERSION）"
GRADLE_ARGS=(":app:assembleRelease" "--console=plain" "-PversionName=$VERSION")
if [[ "${ANDROID_ONLINE:-0}" != "1" ]]; then
  if ./gradlew "${GRADLE_ARGS[@]}" --offline; then :; else
    echo "==> 离线构建失败，尝试联网解析 Gradle 依赖"
    ./gradlew "${GRADLE_ARGS[@]}"
  fi
else
  ./gradlew "${GRADLE_ARGS[@]}"
fi

APK_DIR="app/build/outputs/apk/release"
APK="$(find "$APK_DIR" -maxdepth 2 -name '*.apk' | head -1 || true)"
if [[ -z "$APK" || ! -f "$APK" ]]; then echo "未找到构建产物: $APK_DIR/*.apk" >&2; exit 1; fi
mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/jt-workbench-$VERSION.apk"
cp "$APK" "$OUT"
echo "Android APK: $OUT ($(du -h "$OUT" | cut -f1))"
