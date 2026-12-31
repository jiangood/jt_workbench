package com.jt.workbench

import android.os.Bundle
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.max
import org.json.JSONObject

class MainActivity : TauriActivity() {
  @Volatile
  private var insetsJson: String =
    "{\"ready\":false,\"top\":0,\"right\":0,\"bottom\":0,\"left\":0}"

  inner class InsetsBridge {
    @JavascriptInterface
    fun getInsets(): String = insetsJson
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    // Android 15+（targetSdk 35+）强制 edge-to-edge，WebView 会铺到状态栏、
    // 底部虚拟按键/手势条与输入法下面；WebView 的 CSS env(safe-area-inset-*)
    // 在多数机型上为 0，因此通过原生桥接把真实系统栏/刘海/输入法安全区传给前端。
    webView.addJavascriptInterface(InsetsBridge(), "jtAndroidInsets")

    val content = findViewById<ViewGroup>(android.R.id.content) ?: return
    ViewCompat.setOnApplyWindowInsetsListener(content) { _, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
      val json = JSONObject()
        .put("ready", true)
        .put("top", (bars.top / density).toDouble())
        .put("right", (bars.right / density).toDouble())
        .put("bottom", (max(bars.bottom, ime.bottom) / density).toDouble())
        .put("left", (bars.left / density).toDouble())
        .toString()
      if (json != insetsJson) {
        insetsJson = json
        webView.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('jt-insets'))",
          null
        )
      }
      insets
    }
    ViewCompat.requestApplyInsets(content)
  }
}
