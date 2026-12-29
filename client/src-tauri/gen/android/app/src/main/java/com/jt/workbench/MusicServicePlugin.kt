package com.jt.workbench

import android.Manifest
import android.app.Activity
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.ActivityCompat
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray

@InvokeArg
class MusicPlaybackArgs {
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var playing: Boolean = false
  var durationMs: Long = 0
  var positionMs: Long = 0
  var speed: Float = 1f
}

/**
 * 桥接 Rust 侧命令与 Android 前台播放服务 / 媒体通知。
 * 通知栏或锁屏上的控制操作通过 `music-control` 事件回传给前端播放器。
 */
@TauriPlugin(
  permissions = [
    Permission(
      strings = [Manifest.permission.BLUETOOTH_CONNECT],
      alias = "bluetoothConnect",
    ),
  ],
)
class MusicServicePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    @Volatile
    private var instance: MusicServicePlugin? = null

    fun emitControl(action: String) {
      val plugin = instance ?: return
      val payload = JSObject()
      payload.put("action", action)
      plugin.trigger("music-control", payload)
    }

    fun emitBluetoothAudio(action: String, address: String, name: String, carAudio: Boolean) {
      val plugin = instance ?: return
      val payload = JSObject()
      payload.put("action", action)
      payload.put("address", address)
      payload.put("name", name)
      payload.put("carAudio", carAudio)
      plugin.trigger("music-control", payload)
    }
  }

  private var notificationPermissionRequested = false

  init {
    instance = this
    BluetoothAutoPlayMonitor.start(activity.applicationContext)
  }

  @Command
  fun sync(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(MusicPlaybackArgs::class.java)
      requestNotificationPermission()
      MusicPlaybackService.update(activity.applicationContext, args)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "同步音乐播放状态失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    try {
      MusicPlaybackService.stop(activity.applicationContext)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "停止音乐播放服务失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun ensureBluetoothPermission(invoke: Invoke) {
    try {
      if (BluetoothAutoPlayMonitor.hasBluetoothConnectPermission(activity)) {
        invoke.resolve(JSObject().apply { put("granted", true) })
        return
      }
      requestPermissionForAlias("bluetoothConnect", invoke, "onBluetoothPermissionResult")
    } catch (ex: Exception) {
      val message = ex.message ?: "请求蓝牙权限失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @PermissionCallback
  fun onBluetoothPermissionResult(invoke: Invoke) {
    invoke.resolve(
      JSObject().apply {
        put("granted", BluetoothAutoPlayMonitor.hasBluetoothConnectPermission(activity))
      },
    )
  }

  @Command
  fun bluetoothDevices(invoke: Invoke) {
    try {
      val result = JSObject()
      if (!BluetoothAutoPlayMonitor.hasBluetoothConnectPermission(activity)) {
        result.put("granted", false)
        result.put("enabled", false)
        result.put("devices", JSONArray())
        invoke.resolve(result)
        return
      }
      val manager = activity.applicationContext.getSystemService(BluetoothManager::class.java)
      val adapter = manager?.adapter
      if (manager == null || adapter == null) {
        result.put("granted", true)
        result.put("enabled", false)
        result.put("devices", JSONArray())
        invoke.resolve(result)
        return
      }
      val enabled = runCatching { adapter.isEnabled }.getOrDefault(false)
      val connectedDevices = if (enabled) {
        runCatching { manager.getConnectedDevices(BluetoothProfile.A2DP) }.getOrDefault(emptyList())
      } else {
        emptyList()
      }
      val connectedAddresses = connectedDevices.mapNotNull { device ->
        runCatching { device.address }.getOrNull()?.trim()?.uppercase()
      }.toSet()
      val rows = mutableListOf<BluetoothDeviceRow>()
      val seen = mutableSetOf<String>()
      fun addDevice(device: BluetoothDevice) {
        val address = runCatching { device.address }.getOrNull()?.trim().orEmpty()
        if (address.isEmpty()) return
        val key = address.uppercase()
        if (!seen.add(key)) return
        val name = runCatching { device.name }.getOrNull()?.trim().orEmpty()
        val carAudio = runCatching {
          device.bluetoothClass?.deviceClass == BluetoothClass.Device.AUDIO_VIDEO_CAR_AUDIO
        }.getOrDefault(false)
        rows += BluetoothDeviceRow(
          address = address,
          name = name.ifEmpty { address },
          carAudio = carAudio,
          connected = key in connectedAddresses,
        )
      }
      connectedDevices.forEach(::addDevice)
      if (enabled) {
        val bonded = runCatching { adapter.bondedDevices }.getOrNull().orEmpty()
        bonded.forEach(::addDevice)
      }
      rows.sortWith(
        compareByDescending<BluetoothDeviceRow> { it.connected }
          .thenByDescending { it.carAudio }
          .thenBy { it.name.lowercase() },
      )
      val array = JSONArray()
      rows.forEach { row ->
        array.put(
          JSObject().apply {
            put("address", row.address)
            put("name", row.name)
            put("carAudio", row.carAudio)
            put("connected", row.connected)
          },
        )
      }
      result.put("granted", true)
      result.put("enabled", enabled)
      result.put("devices", array)
      invoke.resolve(result)
    } catch (ex: Exception) {
      val message = ex.message ?: "读取蓝牙设备失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  private data class BluetoothDeviceRow(
    val address: String,
    val name: String,
    val carAudio: Boolean,
    val connected: Boolean,
  )

  private fun requestNotificationPermission() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (notificationPermissionRequested) return
    if (ActivityCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
      == PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    notificationPermissionRequested = true
    try {
      ActivityCompat.requestPermissions(
        activity,
        arrayOf(Manifest.permission.POST_NOTIFICATIONS),
        4102,
      )
    } catch (_: Exception) {
      // 权限申请失败不影响前台服务启动
    }
  }
}
