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

# ONNX Runtime 的 Java 对象由 JNI 按固定类名与字段名（nativeHandle、closed、value、shape 等）读写：
# Release 构建启用 R8 优化后，若字段被混淆或裁剪，native 侧 GetFieldID 会失败，
# 加载离线语音模型时直接在 libonnxruntime4j_jni.so 中触发致命错误闪退。
-keep class ai.onnxruntime.** { *; }

# sherpa-onnx 的 Java/Kotlin 配置与结果对象由 libsherpa-onnx-jni.so 按固定类名、字段名读写：
# R8 混淆/裁剪后 native 侧 FindClass/GetFieldID 失败会直接触发致命错误闪退（加载模型/开始朗读时）。
-keep class com.k2fsa.sherpa.onnx.** { *; }
