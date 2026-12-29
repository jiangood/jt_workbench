package com.jt.workbench

import android.Manifest
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat

/**
 * 监听蓝牙音频输出设备连接。使用 AudioManager 音频设备回调检测新的 A2DP 输出，
 * 再通过 BluetoothClass 区分车机蓝牙（AUDIO_VIDEO_CAR_AUDIO）与普通蓝牙耳机；
 * 前端还会根据用户手动指定的蓝牙设备地址决定是否自动播放。
 */
object BluetoothAutoPlayMonitor {
  private const val DEBOUNCE_MS = 5000L
  private val mainHandler = Handler(Looper.getMainLooper())
  private var appContext: Context? = null
  private var audioManager: AudioManager? = null
  private var registered = false
  private val lastTriggeredAt = mutableMapOf<String, Long>()

  private val callback = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
      if (addedDevices.isNullOrEmpty()) return
      val bluetoothOutputs = addedDevices.filter { device ->
        device.isSink && device.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
      }
      if (bluetoothOutputs.isEmpty()) return
      val context = appContext ?: return
      if (!hasBluetoothConnectPermission(context)) return

      val addedAddresses = bluetoothOutputs.mapNotNull { info ->
        runCatching { info.address }.getOrNull()
          ?.trim()
          ?.uppercase()
          ?.takeIf { it.isNotEmpty() }
      }.toSet()
      val manager = context.getSystemService(BluetoothManager::class.java) ?: return
      val connected = runCatching {
        manager.getConnectedDevices(BluetoothProfile.A2DP)
      }.getOrNull().orEmpty()
      var targets = if (addedAddresses.isNotEmpty()) {
        connected.filter { device ->
          runCatching { device.address }.getOrNull()?.trim()?.uppercase() in addedAddresses
        }
      } else {
        connected
      }
      if (targets.isEmpty() && addedAddresses.isNotEmpty()) {
        val adapter = runCatching { manager.adapter }.getOrNull()
        targets = addedAddresses.mapNotNull { address ->
          runCatching { adapter?.getRemoteDevice(address) }.getOrNull()
        }
      }
      if (targets.isEmpty()) return

      val now = SystemClock.elapsedRealtime()
      for (device in targets) {
        emitIfNeeded(device, now)
      }
      if (lastTriggeredAt.size > 16) {
        lastTriggeredAt.entries.removeAll { now - it.value > DEBOUNCE_MS * 2 }
      }
    }
  }

  private fun emitIfNeeded(device: BluetoothDevice, now: Long) {
    val address = runCatching { device.address }.getOrNull()?.trim().orEmpty()
    val name = runCatching { device.name }.getOrNull()?.trim().orEmpty()
    val key = address.ifEmpty { name }
    if (key.isEmpty()) return
    val last = lastTriggeredAt[key] ?: 0L
    if (now - last < DEBOUNCE_MS) return
    lastTriggeredAt[key] = now
    val carAudio = runCatching {
      device.bluetoothClass?.deviceClass == BluetoothClass.Device.AUDIO_VIDEO_CAR_AUDIO
    }.getOrDefault(false)
    MusicServicePlugin.emitBluetoothAudio(
      action = "bluetooth-auto-play",
      address = address,
      name = name.ifEmpty { address },
      carAudio = carAudio,
    )
  }

  fun hasBluetoothConnectPermission(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    return ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.BLUETOOTH_CONNECT,
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun start(context: Context) {
    synchronized(this) {
      if (registered) return
      val app = context.applicationContext
      val manager = app.getSystemService(AudioManager::class.java) ?: return
      appContext = app
      audioManager = manager
      manager.registerAudioDeviceCallback(callback, mainHandler)
      registered = true
    }
  }

  fun stop() {
    synchronized(this) {
      if (!registered) return
      runCatching { audioManager?.unregisterAudioDeviceCallback(callback) }
      audioManager = null
      appContext = null
      registered = false
    }
  }
}
