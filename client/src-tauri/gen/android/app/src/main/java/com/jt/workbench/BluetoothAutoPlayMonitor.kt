package com.jt.workbench

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/**
 * 监听蓝牙音频输出设备连接。使用 AudioManager 音频设备回调，无需蓝牙运行时权限；
 * 检测到新的 A2DP 蓝牙音频输出时通知前端尝试自动续播音乐。
 */
object BluetoothAutoPlayMonitor {
  private const val DEBOUNCE_MS = 5000L
  private val mainHandler = Handler(Looper.getMainLooper())
  private val audioManagers = mutableMapOf<Context, AudioManager>()
  private var lastTriggerAt = 0L
  private var registered = false

  private val callback = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
      if (addedDevices.isNullOrEmpty()) return
      val hasBluetoothAudio = addedDevices.any { device ->
        device.isSink && device.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
      }
      if (!hasBluetoothAudio) return
      val now = SystemClock.elapsedRealtime()
      if (now - lastTriggerAt < DEBOUNCE_MS) return
      lastTriggerAt = now
      MusicServicePlugin.emitControl("bluetooth-auto-play")
    }
  }

  fun start(context: Context) {
    val appContext = context.applicationContext
    synchronized(this) {
      if (registered) return
      val manager = appContext.getSystemService(AudioManager::class.java) ?: return
      manager.registerAudioDeviceCallback(callback, mainHandler)
      audioManagers[appContext] = manager
      registered = true
    }
  }

  fun stop() {
    synchronized(this) {
      if (!registered) return
      audioManagers.forEach { (_, manager) ->
        runCatching { manager.unregisterAudioDeviceCallback(callback) }
      }
      audioManagers.clear()
      registered = false
    }
  }
}
