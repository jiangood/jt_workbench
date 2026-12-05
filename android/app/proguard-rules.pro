# 目前通过 WebMessageListener 的 JSON 字符串通信，不依赖反射；
# 保留 JavascriptInterface 规则，防止后续新增桥方法被裁剪。
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
