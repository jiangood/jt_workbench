package com.jt.workbench.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.MenuBook
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import com.jt.workbench.MusicPlayback
import com.jt.workbench.data.BaiduMusicRepository
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UserInfo
import com.jt.workbench.data.netdiskEpubBook

private enum class HomeSection {
    HOME,
    MUSIC,
    BOOKS,
    NOTES,
    REMINDERS,
    ZSXQ,
    SETTINGS,
}

private data class FunctionItem(
    val label: String,
    val icon: ImageVector,
    val section: HomeSection,
)

private val functionItems = listOf(
    FunctionItem("音乐", Icons.Filled.MusicNote, HomeSection.MUSIC),
    FunctionItem("书籍", Icons.AutoMirrored.Filled.MenuBook, HomeSection.BOOKS),
    FunctionItem("笔记", Icons.Filled.Edit, HomeSection.NOTES),
    FunctionItem("提醒", Icons.Filled.Notifications, HomeSection.REMINDERS),
    FunctionItem("知识星球", Icons.Filled.Public, HomeSection.ZSXQ),
    FunctionItem("设置", Icons.Filled.Settings, HomeSection.SETTINGS),
)

@Composable
private fun FunctionArea(items: List<FunctionItem>, onOpen: (HomeSection) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 2.dp),
    ) {
        Text(
            text = "功能区",
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(start = 4.dp, bottom = 6.dp),
        )
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(18.dp),
            color = MaterialTheme.colorScheme.surface,
            tonalElevation = 1.dp,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items.forEach { item ->
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .clickable { onOpen(item.section) }
                            .padding(vertical = 2.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .background(MaterialTheme.colorScheme.primaryContainer, CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = item.icon,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onPrimaryContainer,
                                modifier = Modifier.size(21.dp),
                            )
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = item.label,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun HomeScreen(
    api: JtApi,
    user: UserInfo,
    musicRepository: BaiduMusicRepository,
    onLogout: () -> Unit,
) {
    var sectionKey by rememberSaveable { mutableStateOf(HomeSection.HOME.name) }
    val section = HomeSection.entries.firstOrNull { it.name == sectionKey } ?: HomeSection.HOME
    var netdiskDir by rememberSaveable { mutableStateOf("") }
    var readingBook by remember { mutableStateOf<BookItem?>(null) }
    var notesEditing by remember { mutableStateOf(false) }
    var nowPlayingOpen by rememberSaveable { mutableStateOf(false) }
    val activeTrack = MusicPlayback.currentTrack

    fun goHome() {
        sectionKey = HomeSection.HOME.name
    }

    fun openSection(target: HomeSection) {
        notesEditing = false
        sectionKey = target.name
    }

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

    BackHandler(enabled = section != HomeSection.HOME) {
        goHome()
    }

    Box(modifier = Modifier.fillMaxSize()) {
        Scaffold(
            modifier = Modifier.fillMaxSize(),
            bottomBar = {
                if (!(section == HomeSection.NOTES && notesEditing)) {
                    MusicMiniPlayerBar(onOpen = { nowPlayingOpen = true })
                }
            },
        ) { innerPadding ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .consumeWindowInsets(innerPadding)
            ) {
                when (section) {
                    HomeSection.HOME -> Column(modifier = Modifier.fillMaxSize()) {
                        FunctionArea(
                            items = functionItems.filter {
                                it.section != HomeSection.ZSXQ || user.hasPermission("zsxq:read")
                            },
                            onOpen = { openSection(it) },
                        )
                        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                            NetdiskScreen(
                                api = api,
                                canEdit = user.hasPermission("netdisk:edit"),
                                currentDir = netdiskDir,
                                onCurrentDirChange = { netdiskDir = it },
                                onOpenEpub = { readingBook = netdiskEpubBook(it) },
                                onUnauthorized = onLogout,
                            )
                        }
                    }
                    HomeSection.MUSIC -> MusicScreen(
                        repository = musicRepository,
                        canEdit = user.hasPermission("music:edit"),
                        onUnauthorized = onLogout,
                        onOpenPlayer = { nowPlayingOpen = true },
                        onBack = { goHome() },
                    )
                    HomeSection.BOOKS -> BooksScreen(
                        api = api,
                        onOpenBook = { readingBook = it },
                        onUnauthorized = onLogout,
                        onBack = { goHome() },
                    )
                    HomeSection.NOTES -> NotesScreen(
                        api = api,
                        onUnauthorized = onLogout,
                        onEditorOpenChange = { notesEditing = it },
                        onBack = { goHome() },
                    )
                    HomeSection.REMINDERS -> RemindersScreen(
                        api = api,
                        onUnauthorized = onLogout,
                        onBack = { goHome() },
                    )
                    HomeSection.ZSXQ -> ZsxqScreen(
                        api = api,
                        onUnauthorized = onLogout,
                        onBack = { goHome() },
                    )
                    HomeSection.SETTINGS -> SettingsScreen(
                        api = api,
                        user = user,
                        onLogout = onLogout,
                        onBack = { goHome() },
                    )
                }
            }
        }
        if (nowPlayingOpen && activeTrack != null) {
            NowPlayingScreen(onBack = { nowPlayingOpen = false })
        }
    }
}
