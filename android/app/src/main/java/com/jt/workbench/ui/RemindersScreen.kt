package com.jt.workbench.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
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
    var pendingDelete by remember { mutableStateOf<ReminderItem?>(null) }
    var headerMenuOpen by remember { mutableStateOf(false) }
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
    }

    fun toggleReminder(item: ReminderItem, enabled: Boolean) {
        scope.launch {
            try {
                api.toggleReminder(item.id, enabled)
                refreshKey++
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "操作失败"
            }
        }
    }

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "提醒") {
            FilledTonalButton(
                onClick = { creating = true },
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
            ) {
                Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text("新建")
            }
            Box {
                IconButton(onClick = { headerMenuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作")
                }
                DropdownMenu(expanded = headerMenuOpen, onDismissRequest = { headerMenuOpen = false }) {
                    DropdownMenuItem(
                        text = { Text("刷新") },
                        leadingIcon = { Icon(Icons.Filled.Refresh, contentDescription = null) },
                        enabled = !loading,
                        onClick = {
                            headerMenuOpen = false
                            refreshKey++
                        },
                    )
                }
            }
        }
        if (error != null) {
            StatusBanner(
                message = error ?: "",
                isError = true,
                actionLabel = "重试",
                onAction = { refreshKey++ },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }
        when {
            items.isEmpty() && loading -> LoadingState("正在加载提醒…")
            items.isEmpty() && !loading -> EmptyState(
                icon = Icons.Outlined.NotificationsActive,
                title = "还没有提醒",
                description = "创建生日、纪念日或待办提醒，支持农历与重复提醒",
                actionLabel = "新建提醒",
                onAction = { creating = true },
            )
            else -> LazyColumn(
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 20.dp),
            ) {
                items(items.size, key = { items[it].id }) { index ->
                    val item = items[index]
                    var menuOpen by remember(item.id) { mutableStateOf(false) }
                    Card(
                        modifier = Modifier.fillMaxWidth().clickable { editing = item },
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
                    ) {
                        Column(modifier = Modifier.padding(start = 14.dp, end = 4.dp, top = 10.dp, bottom = 10.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    item.title,
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Switch(
                                    checked = item.enabled,
                                    onCheckedChange = { enabled -> toggleReminder(item, enabled) },
                                )
                                Box {
                                    IconButton(onClick = { menuOpen = true }) {
                                        Icon(Icons.Filled.MoreVert, contentDescription = "提醒操作")
                                    }
                                    DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                        DropdownMenuItem(
                                            text = { Text("编辑提醒") },
                                            leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                                            onClick = {
                                                menuOpen = false
                                                editing = item
                                            },
                                        )
                                        DropdownMenuItem(
                                            text = { Text("删除提醒", color = MaterialTheme.colorScheme.error) },
                                            leadingIcon = {
                                                Icon(
                                                    Icons.Filled.DeleteOutline,
                                                    contentDescription = null,
                                                    tint = MaterialTheme.colorScheme.error,
                                                )
                                            },
                                            onClick = {
                                                menuOpen = false
                                                pendingDelete = item
                                            },
                                        )
                                    }
                                }
                            }
                            if (!item.description.isNullOrBlank()) {
                                Text(
                                    item.description,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(end = 12.dp),
                                )
                            }
                            Spacer(Modifier.height(4.dp))
                            val repeat = if (item.lunar) {
                                lunarDateLabel(item.lunarMonth, item.lunarDay, item.lunarLeap)
                            } else {
                                typeLabels[item.type ?: ""] ?: item.type ?: "单次"
                            }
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
                                color = if (item.enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(end = 12.dp),
                            )
                            if (!item.enabled) {
                                Text(
                                    "已停用，不会触发提醒",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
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
                if (item != null) payload.put("id", item.id)
                api.saveReminder(payload)
            },
            onSaved = {
                creating = false
                editing = null
                refreshKey++
            },
            onUnauthorized = onUnauthorized,
        )
    }

    val deleteTarget = pendingDelete
    if (deleteTarget != null) {
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("删除提醒") },
            text = { Text("确定删除「${deleteTarget.title}」吗？删除后无法恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    scope.launch {
                        try {
                            api.deleteReminder(deleteTarget.id)
                            refreshKey++
                        } catch (e: UnauthorizedException) {
                            onUnauthorized()
                        } catch (e: Throwable) {
                            error = e.message ?: "删除失败"
                        }
                    }
                }) { Text("删除", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = null }) { Text("取消") } },
        )
    }
}

@Composable
private fun ReminderEditorDialog(
    initial: ReminderItem?,
    onDismiss: () -> Unit,
    onSave: suspend (JSONObject) -> Unit,
    onSaved: () -> Unit,
    onUnauthorized: () -> Unit,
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
    var saving by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Dialog(
        onDismissRequest = { if (!saving) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .imePadding()
                .padding(horizontal = 16.dp, vertical = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                color = MaterialTheme.colorScheme.surface,
                tonalElevation = 4.dp,
            ) {
                Column(
                    modifier = Modifier
                        .verticalScroll(rememberScrollState())
                        .padding(20.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            if (initial == null) "新建提醒" else "编辑提醒",
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = title,
                        onValueChange = { title = it; error = null },
                        label = { Text("标题") },
                        singleLine = true,
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = description,
                        onValueChange = { description = it },
                        label = { Text("备注（可选）") },
                        enabled = !saving,
                        minLines = 2,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(12.dp))
                    Text(
                        "重复方式",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(4.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        typeLabels.forEach { (value, label) ->
                            FilterChip(
                                selected = !lunar && type == value,
                                onClick = { lunar = false; type = value },
                                enabled = !saving,
                                label = { Text(label) },
                            )
                        }
                        FilterChip(
                            selected = lunar,
                            onClick = { lunar = !lunar; error = null },
                            enabled = !saving,
                            label = { Text("农历每年") },
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    if (lunar) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box {
                                OutlinedButton(onClick = { monthMenu = true }, enabled = !saving) {
                                    Text("农历${lunarMonths[lunarMonth - 1]}月")
                                }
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
                                OutlinedButton(onClick = { dayMenu = true }, enabled = !saving) {
                                    Text(lunarDays[lunarDay - 1])
                                }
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
                                enabled = !saving,
                                label = { Text("闰月") },
                            )
                        }
                    } else {
                        OutlinedTextField(
                            value = eventDate,
                            onValueChange = { eventDate = it; error = null },
                            label = { Text("日期") },
                            placeholder = { Text("例如 2026-12-18") },
                            supportingText = { Text("格式：YYYY-MM-DD；周期提醒可留空") },
                            singleLine = true,
                            enabled = !saving,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = remindAt,
                            onValueChange = { remindAt = it },
                            label = { Text("提醒时间") },
                            placeholder = { Text("09:00") },
                            singleLine = true,
                            enabled = !saving,
                            modifier = Modifier.weight(1f),
                        )
                        OutlinedTextField(
                            value = offsets,
                            onValueChange = { offsets = it; error = null },
                            label = { Text("提前天数") },
                            placeholder = { Text("0 或 1,3") },
                            singleLine = true,
                            enabled = !saving,
                            modifier = Modifier.weight(1.2f),
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("启用提醒", style = MaterialTheme.typography.bodyMedium)
                            Text(
                                "关闭后保留设置但不会触发通知",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Switch(checked = enabled, onCheckedChange = { enabled = it }, enabled = !saving)
                    }
                    if (error != null) {
                        Spacer(Modifier.height(10.dp))
                        StatusBanner(message = error ?: "", isError = true)
                    }
                    Spacer(Modifier.height(16.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TextButton(onClick = onDismiss, enabled = !saving) { Text("取消") }
                        Spacer(Modifier.width(8.dp))
                        Button(
                            enabled = !saving,
                            onClick = {
                                if (title.isBlank()) {
                                    error = "请输入标题"
                                    return@Button
                                }
                                val datePattern = Regex("^\\d{4}-\\d{2}-\\d{2}$")
                                if (eventDate.isNotBlank() && !datePattern.matches(eventDate.trim())) {
                                    error = "日期格式应为 YYYY-MM-DD"
                                    return@Button
                                }
                                if (!lunar && type == "" && eventDate.isBlank()) {
                                    error = "单次提醒请选择日期"
                                    return@Button
                                }
                                val timePattern = Regex("^\\d{1,2}:\\d{2}$")
                                if (remindAt.isNotBlank() && !timePattern.matches(remindAt.trim())) {
                                    error = "提醒时间格式应为 HH:mm"
                                    return@Button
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
                                saving = true
                                error = null
                                scope.launch {
                                    try {
                                        onSave(payload)
                                        onSaved()
                                    } catch (e: UnauthorizedException) {
                                        onUnauthorized()
                                    } catch (e: ApiException) {
                                        error = e.message ?: "保存失败"
                                    } catch (e: Throwable) {
                                        error = e.message ?: "保存失败"
                                    } finally {
                                        saving = false
                                    }
                                }
                            },
                        ) { Text(if (saving) "保存中…" else "保存") }
                    }
                }
            }
        }
    }
}
