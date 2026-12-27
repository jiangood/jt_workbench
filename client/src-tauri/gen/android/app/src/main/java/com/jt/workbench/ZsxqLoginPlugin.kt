package com.jt.workbench

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class ZsxqLoginArgs {
  var url: String = ""
}

/**
 * Android 内嵌 WebView 微信扫码登录窗口。
 * 加载微信 qrconnect 页面，拦截跳转至 `https://wx.zsxq.com/load?code=...`，
 * 返回授权 code 给 Rust 侧换取知识星球 Token。
 */
@TauriPlugin
class ZsxqLoginPlugin(private val activity: Activity) : Plugin(activity) {
  private val main = Handler(Looper.getMainLooper())

  @Command
  fun openQrLogin(invoke: Invoke) {
    val args = try {
      invoke.parseArgs(ZsxqLoginArgs::class.java)
    } catch (ex: Exception) {
      invoke.reject(ex.message ?: "扫码登录参数错误")
      return
    }
    main.post { showLoginDialog(invoke, args.url) }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun showLoginDialog(invoke: Invoke, url: String) {
    var finished = false

    fun finishOk(code: String, state: String) {
      if (finished) return
      finished = true
      val ret = JSObject()
      ret.put("code", code)
      ret.put("state", state)
      invoke.resolve(ret)
    }

    fun finishErr(message: String) {
      if (finished) return
      finished = true
      invoke.reject(message)
    }

    val d = Dialog(activity)
    d.setOnCancelListener { finishErr("已取消扫码登录") }
    d.setOnDismissListener { finishErr("已取消扫码登录") }

    val root = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(Color.WHITE)
    }
    val header = LinearLayout(activity).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = android.view.Gravity.CENTER_VERTICAL
      setPadding(dp(16), dp(10), dp(16), dp(10))
    }
    val title = TextView(activity).apply {
      text = "知识星球扫码登录"
      textSize = 16f
      setTextColor(Color.parseColor("#1f2329"))
    }
    val close = TextView(activity).apply {
      text = "关闭"
      textSize = 14f
      setTextColor(Color.parseColor("#666666"))
      setPadding(dp(12), dp(6), 0, dp(6))
      setOnClickListener { d.dismiss() }
    }
    header.addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    header.addView(close, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))

    val web = WebView(activity)
    web.settings.javaScriptEnabled = true
    web.settings.domStorageEnabled = true
    web.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val target = request?.url?.toString() ?: return false
        return handleUrl(target)
      }

      override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
        if (url == null) return false
        return handleUrl(url)
      }

      override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
        super.onPageStarted(view, url, favicon)
        if (url != null && isLoadCallback(url)) {
          view?.stopLoading()
          handleUrl(url)
        }
      }

      private fun isLoadCallback(target: String): Boolean {
        val uri = Uri.parse(target)
        return uri.host == "wx.zsxq.com" && uri.path == "/load"
      }

      private fun handleUrl(target: String): Boolean {
        val uri = Uri.parse(target)
        if (isLoadCallback(target)) {
          val code = uri.getQueryParameter("code") ?: ""
          val state = uri.getQueryParameter("state") ?: ""
          if (code.isNotEmpty()) {
            finishOk(code, state)
          } else {
            finishErr("登录未返回授权码，请重新扫码")
          }
          d.dismiss()
          return true
        }
        val scheme = uri.scheme?.lowercase() ?: return true
        return scheme != "http" && scheme != "https"
      }
    }
    web.loadUrl(url)

    root.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    root.addView(web, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
    d.setContentView(root)
    d.show()
    val height = (activity.resources.displayMetrics.heightPixels * 0.88).toInt()
    d.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, height)
  }

  private fun dp(value: Int): Int =
    (value * activity.resources.displayMetrics.density).toInt()
}
