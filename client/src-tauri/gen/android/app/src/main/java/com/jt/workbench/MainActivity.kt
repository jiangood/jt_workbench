package com.jt.workbench

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ActionMode
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  companion object {
    @Volatile
    private var instance: MainActivity? = null

    fun setReaderSelectionSuppressed(enabled: Boolean) {
      instance?.updateReaderSelectionSuppressed(enabled)
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())

  @Volatile
  private var suppressReaderSelection = false

  private var selectionActionMode: ActionMode? = null

  private val hideSelectionMenuRunnable = object : Runnable {
    override fun run() {
      val mode = selectionActionMode ?: return
      if (!suppressReaderSelection) return
      hideSelectionMenu(mode)
      mainHandler.postDelayed(this, 80)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    instance = this
    super.onCreate(savedInstanceState)
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    mainHandler.removeCallbacks(hideSelectionMenuRunnable)
    selectionActionMode = null
    suppressReaderSelection = false
    super.onDestroy()
  }

  private fun updateReaderSelectionSuppressed(enabled: Boolean) {
    mainHandler.post {
      suppressReaderSelection = enabled
      val mode = selectionActionMode
      if (enabled && mode != null) {
        hideSelectionMenu(mode)
        startHidingSelectionMenu()
      } else {
        mainHandler.removeCallbacks(hideSelectionMenuRunnable)
      }
    }
  }

  override fun onActionModeStarted(mode: ActionMode?) {
    super.onActionModeStarted(mode)
    selectionActionMode = mode
    if (suppressReaderSelection && mode != null) {
      hideSelectionMenu(mode)
      startHidingSelectionMenu()
    }
  }

  override fun onActionModeFinished(mode: ActionMode?) {
    if (selectionActionMode === mode) {
      selectionActionMode = null
      mainHandler.removeCallbacks(hideSelectionMenuRunnable)
    }
    super.onActionModeFinished(mode)
  }

  private fun hideSelectionMenu(mode: ActionMode) {
    try {
      mode.hide(0)
    } catch (_: Exception) {
      // ActionMode 已结束或当前系统不支持隐藏
    }
  }

  private fun startHidingSelectionMenu() {
    mainHandler.removeCallbacks(hideSelectionMenuRunnable)
    mainHandler.post(hideSelectionMenuRunnable)
  }
}
