package com.jt.workbench.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CloudQueue
import androidx.compose.material.icons.filled.MenuBook
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.outlined.CloudQueue
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.MenuBook
import androidx.compose.material.icons.outlined.MusicNote
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import com.jt.workbench.MusicPlayback
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UserInfo

private data class TabItem(
    val label: String,
    val selectedIcon: ImageVector,
    val unselectedIcon: ImageVector,
)

private val tabs = listOf(
    TabItem("笔记", Icons.Filled.Edit, Icons.Outlined.Edit),
    TabItem("书籍", Icons.Filled.MenuBook, Icons.Outlined.MenuBook),
    TabItem("音乐", Icons.Filled.MusicNote, Icons.Outlined.MusicNote),
    TabItem("网盘", Icons.Filled.CloudQueue, Icons.Outlined.CloudQueue),
    TabItem("提醒", Icons.Filled.Notifications, Icons.Outlined.Notifications),
    TabItem("设置", Icons.Filled.Settings, Icons.Outlined.Settings),
)

@Composable
fun HomeScreen(
    api: JtApi,
    user: UserInfo,
    onLogout: () -> Unit,
) {
    var tab by rememberSaveable { mutableStateOf(0) }
    var readingBook by remember { mutableStateOf<BookItem?>(null) }
    var notesEditing by remember { mutableStateOf(false) }
    var nowPlayingOpen by rememberSaveable { mutableStateOf(false) }
    val activeTrack = MusicPlayback.currentTrack

    LaunchedEffect(activeTrack?.id) {
        if (activeTrack == null) nowPlayingOpen = false
    }

    val currentReader = readingBook
    if (currentReader != null) {
        if (currentReader.isPdf) {
            PdfReaderScreen(
                api = api,
                book = currentReader,
                onBack = { readingBook = null },
                onUnauthorized = onLogout,
            )
        } else {
            ReaderScreen(
                api = api,
                book = currentReader,
                onBack = { readingBook = null },
                onUnauthorized = onLogout,
            )
        }
        return
    }

    Box(modifier = Modifier.fillMaxSize()) {
        Scaffold(
            modifier = Modifier.fillMaxSize(),
            bottomBar = {
                if (!notesEditing) {
                    Column {
                        MusicMiniPlayerBar(onOpen = { nowPlayingOpen = true })
                        NavigationBar(tonalElevation = 2.dp) {
                            tabs.forEachIndexed { index, item ->
                                val selected = tab == index
                                NavigationBarItem(
                                    selected = selected,
                                    onClick = { tab = index },
                                    icon = {
                                        Icon(
                                            imageVector = if (selected) item.selectedIcon else item.unselectedIcon,
                                            contentDescription = item.label,
                                        )
                                    },
                                    label = { Text(item.label) },
                                )
                            }
                        }
                    }
                }
            },
        ) { innerPadding ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .consumeWindowInsets(innerPadding)
            ) {
                when (tab) {
                    0 -> NotesScreen(
                        api = api,
                        onUnauthorized = onLogout,
                        onEditorOpenChange = { notesEditing = it },
                    )
                    1 -> BooksScreen(
                        api = api,
                        onOpenBook = { readingBook = it },
                        onUnauthorized = onLogout,
                    )
                    2 -> MusicScreen(
                        api = api,
                        canEdit = user.hasPermission("music:edit"),
                        onUnauthorized = onLogout,
                        onOpenPlayer = { nowPlayingOpen = true },
                    )
                    3 -> NetdiskScreen(
                        api = api,
                        canEdit = user.hasPermission("netdisk:edit"),
                        onUnauthorized = onLogout,
                    )
                    4 -> RemindersScreen(api = api, onUnauthorized = onLogout)
                    else -> SettingsScreen(api = api, user = user, onLogout = onLogout)
                }
            }
        }
        if (nowPlayingOpen && activeTrack != null) {
            NowPlayingScreen(onBack = { nowPlayingOpen = false })
        }
    }
}
