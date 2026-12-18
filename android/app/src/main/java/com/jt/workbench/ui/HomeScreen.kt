package com.jt.workbench.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MenuBook
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UserInfo

private data class TabItem(val label: String, val icon: ImageVector)

private val tabs = listOf(
    TabItem("笔记", Icons.Outlined.Edit),
    TabItem("书籍", Icons.Filled.MenuBook),
    TabItem("音乐", Icons.Filled.MusicNote),
    TabItem("提醒", Icons.Filled.Notifications),
    TabItem("设置", Icons.Filled.Settings),
)

@Composable
fun HomeScreen(
    api: JtApi,
    user: UserInfo,
    onLogout: () -> Unit,
) {
    var tab by remember { mutableStateOf(0) }
    var readingBook by remember { mutableStateOf<BookItem?>(null) }

    val currentReader = readingBook
    if (currentReader != null) {
        ReaderScreen(
            api = api,
            book = currentReader,
            onBack = { readingBook = null },
            onUnauthorized = onLogout,
        )
        return
    }

    Scaffold(
        modifier = Modifier.fillMaxSize().safeDrawingPadding(),
        bottomBar = {
            NavigationBar {
                tabs.forEachIndexed { index, item ->
                    NavigationBarItem(
                        selected = tab == index,
                        onClick = { tab = index },
                        icon = { Icon(item.icon, contentDescription = item.label) },
                        label = { Text(item.label) },
                    )
                }
            }
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            when (tab) {
                0 -> NotesScreen(api = api, onUnauthorized = onLogout)
                1 -> BooksScreen(
                    api = api,
                    onOpenBook = { readingBook = it },
                    onUnauthorized = onLogout,
                )
                2 -> MusicScreen(api = api, onUnauthorized = onLogout)
                3 -> RemindersScreen(api = api, onUnauthorized = onLogout)
                else -> SettingsScreen(api = api, user = user, onLogout = onLogout)
            }
        }
    }
}
