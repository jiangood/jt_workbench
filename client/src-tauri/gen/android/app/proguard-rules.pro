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

# sherpa-onnx 的 Kotlin 配置/结果类由 JNI 按固定类名与字段名读写：
# Release 构建启用 R8 优化后，若字段/类被混淆或裁剪，native 侧 GetFieldID 返回 null，
# 听书加载离线模型时会在 libsherpa-onnx-jni.so 中直接触发 JNI 致命错误闪退。
-keep class com.k2fsa.sherpa.onnx.** { *; }