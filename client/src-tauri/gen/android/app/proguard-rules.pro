# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# 听书已改用系统 TextToSpeech，不再需要保留 ONNX Runtime / sherpa-onnx 原生类；
# 后续新增 JNI/native 依赖时，仍须为按固定类名、字段名、方法名访问的类补充 -keep 规则。
# 音乐播放引擎由 Tauri 通过反射按类名注册/调用，需保留类名与命令方法。
-keep class com.jt.workbench.AudioEnginePlugin { *; }
-keep class com.jt.workbench.ExoPlayerEngine { *; }
-keep class com.jt.workbench.Audio*Args { *; }
# WebView JS 桥接：前端通过固定方法名 getInsets 读取系统栏安全区
-keepclassmembers class com.jt.workbench.MainActivity$InsetsBridge {
  @android.webkit.JavascriptInterface <methods>;
}
