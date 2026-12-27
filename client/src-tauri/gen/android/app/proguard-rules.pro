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
# 知识星球扫码登录插件：Rust 侧按固定类名反射注册，需保留类与 @InvokeArg 注解字段。
-keep class com.jt.workbench.ZsxqLoginPlugin { *; }
-keep class com.jt.workbench.ZsxqLoginArgs { *; }
