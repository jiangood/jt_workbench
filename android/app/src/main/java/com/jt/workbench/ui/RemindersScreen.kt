package com.jt.workbench.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.ReminderItem
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.launch
import org.json.JSONObject

private val lunarMonths = listOf("正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊")
private val lunarDays = listOf(
    "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
    "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
    "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
)

private fun lunarDateLabel(month: Int?, day: Int?, leap: Boolean): String {
    val m = month?.takeIf { it in 1..12 }?.let { lunarMonths[it - 1] } ?: "?"
    val d = day?.takeIf { it in 1..30 }?.let { lunarDays[it - 1] } ?: "?"
    return "农历${if (leap) "闰" else ""}${m}月${d}"
}

private val typeLabels = mapOf(
    "" to "单次",
    "daily" to "每天",
    "weekly" to "每周",
    "monthly" to "每月",
    "yearly" to "每年",
)

@Composable
fun RemindersScreen(api: JtApi, onUnauthorized: () -> Unit) {
    var items by remember { mutableStateOf<List<ReminderItem>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var editing by remember { mutableStateOf<ReminderItem?>(null) }
    var creating by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(refreshKey) {
        loading = true
        error = null
        try {
            items = api.remindersPage()
        } catch (e: UnauthorizedException) {
            onUnauthorized()
        } catch (e: Throwable) {
            error = e.message ?: "加载失败"
        } finally {
            loading = false
        }
        Unit
    }

    Column(modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 10.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "提醒",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = { refreshKey++ }) {
                Icon(Icons.Filled.Refresh, contentDescription = "刷新")
            }
            Button(onClick = { creating = true }) {
                Icon(Icons.Filled.Add, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text("新建")
            }
        }
        if (error != null) {
            Text(error ?: "", color = MaterialTheme.colorScheme.error)
        }
        if (items.isEmpty() && loading) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { Text("加载中…") }
        }
        if (items.isEmpty() && !loading && error == null) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("暂无提醒", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 16.dp),
        ) {
            items(items.size, key = { items[it].id }) { index ->
                val item = items[index]
                Card(modifier = Modifier.fillMaxWidth().clickable { editing = item }) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                item.title,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f),
                            )
                            Switch(
                                checked = item.enabled,
                                onCheckedChange = { enabled ->
                                    scope.launch {
                                        try {
                                            api.toggleReminder(item.id, enabled)
                                            refreshKey++
                                        } catch (e: UnauthorizedException) {
                                            onUnauthorized()
                                        } catch (e: Throwable) {
                                            error = e.message
                                        }
                                    }
                                },
                            )
                        }
                        if (!item.description.isNullOrBlank()) {
                            Text(
                                item.description,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 2,
                            )
                        }
                        Spacer(Modifier.height(4.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            val repeat = if (item.lunar)
                            lunarDateLabel(item.lunarMonth, item.lunarDay, item.lunarLeap)
                        else (typeLabels[item.type ?: ""] ?: item.type ?: "单次")
                            val next = item.nextOccurrenceDate?.let { date ->
                                val days = item.countdownDays
                                val suffix = when {
                                    days == null -> ""
                                    days == 0 -> " · 今天"
                                    days == 1 -> " · 明天"
                                    days > 0 -> " · $days 天后"
                                    else -> ""
                                }
                                "$date$suffix"
                            } ?: "已结束"
                            Text(
                                "$repeat · $next",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.weight(1f),
                            )
                            IconButton(onClick = { editing = item }) {
                                Icon(Icons.Filled.Edit, contentDescription = "编辑")
                            }
                            IconButton(onClick = {
                                scope.launch {
                                    try {
                                        api.deleteReminder(item.id)
                                        refreshKey++
                                    } catch (e: UnauthorizedException) {
                                        onUnauthorized()
                                    } catch (e: Throwable) {
                                        error = e.message
                                    }
                                }
                            }) {
                                Icon(Icons.Filled.Delete, contentDescription = "删除")
                            }
                        }
                    }
                }
            }
        }
    }

    if (creating || editing != null) {
        val item = editing
        ReminderEditorDialog(
            initial = item,
            onDismiss = { creating = false; editing = null },
            onSave = { payload ->
                scope.launch {
                    try {
                        if (item != null) payload.put("id", item.id)
                        api.saveReminder(payload)
                        creating = false
                        editing = null
                        refreshKey++
                    } catch (e: UnauthorizedException) {
                        onUnauthorized()
                    } catch (e: Throwable) {
                        error = e.message ?: "保存失败"
                    }
                }
            },
        )
    }
}

@Composable
private fun ReminderEditorDialog(
    initial: ReminderItem?,
    onDismiss: () -> Unit,
    onSave: (JSONObject) -> Unit,
) {
    var title by remember { mutableStateOf(initial?.title ?: "") }
    var description by remember { mutableStateOf(initial?.description ?: "") }
    var type by remember { mutableStateOf(initial?.type ?: "") }
    var lunar by remember { mutableStateOf(initial?.lunar ?: false) }
    var lunarMonth by remember { mutableStateOf(initial?.lunarMonth ?: 1) }
    var lunarDay by remember { mutableStateOf(initial?.lunarDay ?: 1) }
    var lunarLeap by remember { mutableStateOf(initial?.lunarLeap ?: false) }
    var monthMenu by remember { mutableStateOf(false) }
    var dayMenu by remember { mutableStateOf(false) }
    var eventDate by remember { mutableStateOf(initial?.eventDate ?: "") }
    var remindAt by remember { mutableStateOf(initial?.remindAt ?: "09:00") }
    var offsets by remember { mutableStateOf(initial?.remindOffsetsJson ?: "0") }
    var enabled by remember { mutableStateOf(initial?.enabled ?: true) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (initial == null) "新建提醒" else "编辑提醒") },
        text = {
            Column {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it; error = null },
                    label = { Text("标题") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                OutlinedTextField(
                    value = description,
                    onValueChange = { description = it },
                    label = { Text("备注") },
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    typeLabels.forEach { (value, label) ->
                        FilterChip(
                            selected = !lunar && type == value,
                            onClick = { lunar = false; type = value },
                            label = { Text(label) },
                        )
                    }
                    FilterChip(
                        selected = lunar,
                        onClick = { lunar = !lunar; error = null },
                        label = { Text("农历每年") },
                    )
                }
                Spacer(Modifier.height(8.dp))
                if (lunar) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box {
                            OutlinedButton(onClick = { monthMenu = true }) { Text("农历${lunarMonths[lunarMonth - 1]}月") }
                            DropdownMenu(expanded = monthMenu, onDismissRequest = { monthMenu = false }) {
                                lunarMonths.forEachIndexed { index, label ->
                                    DropdownMenuItem(
                                        text = { Text("${label}月") },
                                        onClick = { lunarMonth = index + 1; monthMenu = false },
                                    )
                                }
                            }
                        }
                        Box {
                            OutlinedButton(onClick = { dayMenu = true }) { Text(lunarDays[lunarDay - 1]) }
                            DropdownMenu(expanded = dayMenu, onDismissRequest = { dayMenu = false }) {
                                lunarDays.forEachIndexed { index, label ->
                                    DropdownMenuItem(
                                        text = { Text(label) },
                                        onClick = { lunarDay = index + 1; dayMenu = false },
                                    )
                                }
                            }
                        }
                        FilterChip(
                            selected = lunarLeap,
                            onClick = { lunarLeap = !lunarLeap },
                            label = { Text("闰月") },
                        )
                    }
                } else {
                    OutlinedTextField(
                        value = eventDate,
                        onValueChange = { eventDate = it; error = null },
                        label = { Text("日期（YYYY-MM-DD）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = remindAt,
                        onValueChange = { remindAt = it },
                        label = { Text("提醒时间") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        value = offsets,
                        onValueChange = { offsets = it; error = null },
                        label = { Text("提前天数，逗号分隔") },
                        singleLine = true,
                        modifier = Modifier.weight(1.4f),
                    )
                }
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("启用", modifier = Modifier.weight(1f))
                    Switch(checked = enabled, onCheckedChange = { enabled = it })
                }
                if (error != null) {
                    Text(error ?: "", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                if (title.isBlank()) {
                    error = "请输入标题"
                    return@TextButton
                }
                val datePattern = Regex("^\\d{4}-\\d{2}-\\d{2}$")
                if (eventDate.isNotBlank() && !datePattern.matches(eventDate.trim())) {
                    error = "日期格式应为 YYYY-MM-DD"
                    return@TextButton
                }
                if (!lunar && type == "" && eventDate.isBlank()) {
                    error = "单次提醒请选择日期"
                    return@TextButton
                }
                val offsetList = offsets.split(',', '，').mapNotNull { it.trim().toIntOrNull() }
                    .filter { it >= 0 }.distinct().sortedDescending().ifEmpty { listOf(0) }
                val payload = JSONObject()
                    .put("title", title.trim())
                    .put("description", description.trim().ifBlank { JSONObject.NULL })
                    .put("type", if (lunar) "yearly" else type.ifBlank { JSONObject.NULL })
                    .put("lunar", lunar)
                    .put("lunarMonth", if (lunar) lunarMonth else JSONObject.NULL)
                    .put("lunarDay", if (lunar) lunarDay else JSONObject.NULL)
                    .put("lunarLeap", if (lunar) lunarLeap else JSONObject.NULL)
                    .put("remindOffsets", offsetList.max())
                    .put("remindOffsetsJson", offsetList.joinToString(","))
                    .put("remindAt", remindAt.trim().ifBlank { "09:00" })
                    .put("eventDate", if (lunar) JSONObject.NULL else eventDate.trim().ifBlank { JSONObject.NULL })
                    .put("enabled", enabled)
                onSave(payload)
            }) { Text("保存") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}
