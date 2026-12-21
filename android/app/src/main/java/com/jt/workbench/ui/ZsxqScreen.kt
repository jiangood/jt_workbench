package com.jt.workbench.ui

import android.content.Intent
import android.graphics.BitmapFactory
import android.webkit.MimeTypeMap
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Article
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UnauthorizedException
import com.jt.workbench.data.ZsxqArticleContent
import com.jt.workbench.data.ZsxqColumnItem
import com.jt.workbench.data.ZsxqColumnTocItem
import com.jt.workbench.data.ZsxqCommentItem
import com.jt.workbench.data.ZsxqContent
import com.jt.workbench.data.ZsxqFileItem
import com.jt.workbench.data.ZsxqTopicItem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

private enum class ZsxqTab { FEED, COLUMNS }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ZsxqScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
    onBack: () -> Unit,
) {
    var tab by rememberSaveable { mutableStateOf(ZsxqTab.FEED.name) }
    val currentTab = runCatching { ZsxqTab.valueOf(tab) }.getOrDefault(ZsxqTab.FEED)
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }
    val focusManager = LocalFocusManager.current

    fun showMessage(message: String) {
        scope.launch { snackbarHostState.showSnackbar(message) }
    }

    // feed
    var feedLoading by remember { mutableStateOf(false) }
    var feedError by remember { mutableStateOf<String?>(null) }
    var feedItems by remember { mutableStateOf<List<ZsxqTopicItem>>(emptyList()) }
    var feedPage by remember { mutableIntStateOf(1) }
    var feedHasMore by remember { mutableStateOf(true) }
    var feedKeyword by rememberSaveable { mutableStateOf("") }
    var feedLoadedKeyword by remember { mutableStateOf<String?>(null) }
    var feedJob by remember { mutableStateOf<Job?>(null) }
    var feedSeq by remember { mutableIntStateOf(0) }
    val feedListState = rememberLazyListState()

    // columns
    var columnsLoading by remember { mutableStateOf(false) }
    var columnsError by remember { mutableStateOf<String?>(null) }
    var columns by remember { mutableStateOf<List<ZsxqColumnItem>>(emptyList()) }
    var columnKeyword by rememberSaveable { mutableStateOf("") }
    var columnsJob by remember { mutableStateOf<Job?>(null) }
    var columnsSeq by remember { mutableIntStateOf(0) }
    var openedColumn by remember { mutableStateOf<ZsxqColumnItem?>(null) }
    var tocLoading by remember { mutableStateOf(false) }
    var tocError by remember { mutableStateOf<String?>(null) }
    var toc by remember { mutableStateOf<List<ZsxqColumnTocItem>>(emptyList()) }
    var tocColumnId by remember { mutableStateOf<String?>(null) }
    var tocJob by remember { mutableStateOf<Job?>(null) }
    var tocSeq by remember { mutableIntStateOf(0) }

    // unified article/detail view (from feed or column toc)
    var detailTopic by remember { mutableStateOf<ZsxqTopicItem?>(null) }
    var detailLoading by remember { mutableStateOf(false) }
    var detailJob by remember { mutableStateOf<Job?>(null) }
    var detailSeq by remember { mutableIntStateOf(0) }

    fun closeDetail() {
        detailSeq += 1
        detailJob?.cancel()
        detailJob = null
        detailLoading = false
        detailTopic = null
    }

    fun closeColumn() {
        tocSeq += 1
        tocJob?.cancel()
        tocJob = null
        tocLoading = false
        tocError = null
        openedColumn = null
        toc = emptyList()
        tocColumnId = null
        closeDetail()
    }

    fun loadFeed(reset: Boolean) {
        if (!reset && (feedLoading || !feedHasMore)) return
        val keyword = feedKeyword.trim().ifBlank { null }
        val seq = ++feedSeq
        feedJob?.cancel()
        feedLoading = true
        feedError = null
        if (reset && keyword != feedLoadedKeyword) {
            feedItems = emptyList()
            feedPage = 1
            feedHasMore = true
        }
        val targetPage = if (reset) 1 else feedPage + 1
        feedJob = scope.launch {
            try {
                val result = api.zsxqTopics(
                    page = targetPage,
                    size = 20,
                    keyword = keyword,
                )
                if (seq != feedSeq) return@launch
                if (reset) {
                    feedItems = result.items.distinctBy { it.id }
                    feedPage = 1
                    feedLoadedKeyword = keyword
                } else {
                    feedItems = (feedItems + result.items).distinctBy { it.id }
                    feedPage = targetPage
                }
                feedHasMore = result.hasMore
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                if (seq == feedSeq) onUnauthorized()
            } catch (e: Exception) {
                if (seq != feedSeq) return@launch
                val msg = e.message ?: "加载失败"
                if (feedItems.isEmpty()) feedError = msg else showMessage("加载失败：$msg")
            } finally {
                if (seq == feedSeq) feedLoading = false
            }
        }
    }

    fun loadColumns() {
        val seq = ++columnsSeq
        columnsJob?.cancel()
        columnsLoading = true
        columnsError = null
        columnsJob = scope.launch {
            try {
                val list = api.zsxqColumns()
                if (seq != columnsSeq) return@launch
                columns = list
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                if (seq == columnsSeq) onUnauthorized()
            } catch (e: Exception) {
                if (seq != columnsSeq) return@launch
                val msg = e.message ?: "加载失败"
                if (columns.isEmpty()) columnsError = msg else showMessage("加载失败：$msg")
            } finally {
                if (seq == columnsSeq) columnsLoading = false
            }
        }
    }

    fun openColumn(col: ZsxqColumnItem) {
        val sameColumn = openedColumn?.columnId == col.columnId && tocColumnId == col.columnId
        closeDetail()
        openedColumn = col
        tocError = null
        if (!sameColumn) {
            toc = emptyList()
            tocColumnId = null
        }
        val seq = ++tocSeq
        tocJob?.cancel()
        tocLoading = true
        tocJob = scope.launch {
            try {
                val list = api.zsxqColumnToc(col.columnId)
                if (seq != tocSeq || openedColumn?.columnId != col.columnId) return@launch
                toc = list.distinctBy { it.id }
                tocColumnId = col.columnId
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                if (seq == tocSeq) onUnauthorized()
            } catch (e: Exception) {
                if (seq != tocSeq || openedColumn?.columnId != col.columnId) return@launch
                val msg = e.message ?: "加载失败"
                if (toc.isEmpty()) tocError = msg else showMessage("加载失败：$msg")
            } finally {
                if (seq == tocSeq) tocLoading = false
            }
        }
    }

    fun openArticle(rowId: String) {
        if (detailLoading) return
        val colId = openedColumn?.columnId ?: return
        val seq = ++detailSeq
        detailJob?.cancel()
        detailLoading = true
        detailJob = scope.launch {
            try {
                val item = api.zsxqTopicInfo(rowId)
                if (seq != detailSeq || openedColumn?.columnId != colId) return@launch
                if (item == null) {
                    showMessage("文章不存在或已删除")
                } else {
                    detailTopic = item
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                if (seq == detailSeq) onUnauthorized()
            } catch (e: Exception) {
                if (seq == detailSeq) showMessage("加载失败：${e.message ?: "未知错误"}")
            } finally {
                if (seq == detailSeq) detailLoading = false
            }
        }
    }

    fun openTopic(item: ZsxqTopicItem) {
        val seq = ++detailSeq
        detailJob?.cancel()
        detailLoading = false
        detailTopic = item
        detailJob = scope.launch {
            try {
                val fresh = api.zsxqTopicInfo(item.id)
                if (seq != detailSeq) return@launch
                if (fresh != null && detailTopic?.id == item.id) detailTopic = fresh
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                if (seq == detailSeq) onUnauthorized()
            } catch (_: Exception) {
                // 保留列表中的数据，详情页仍可阅读
            }
        }
    }

    LaunchedEffect(Unit) {
        if (feedItems.isEmpty() && !feedLoading) loadFeed(reset = true)
        if (columns.isEmpty() && !columnsLoading) loadColumns()
    }

    // detail: article / topic reader (takes over the whole content area)
    val detail = detailTopic
    if (detail != null) {
        BackHandler { closeDetail() }
        ZsxqArticleScreen(
            api = api,
            topic = detail,
            onUnauthorized = onUnauthorized,
            onBack = { closeDetail() },
        )
        return
    }

    // column toc view
    val col = openedColumn
    if (col != null) {
        BackHandler { closeColumn() }
        Scaffold(
            topBar = {
                TopAppBar(
                    title = { Text(col.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    navigationIcon = {
                        IconButton(onClick = { closeColumn() }) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                        }
                    },
                    actions = {
                        IconButton(onClick = { openColumn(col) }, enabled = !tocLoading) {
                            Icon(Icons.Filled.Refresh, contentDescription = "刷新")
                        }
                    }
                )
            },
            snackbarHost = { SnackbarHost(snackbarHostState) },
        ) { inner ->
            Box(Modifier.fillMaxSize().padding(inner)) {
                when {
                    tocLoading && toc.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                    tocError != null && toc.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(tocError ?: "加载失败", color = MaterialTheme.colorScheme.error)
                            Spacer(Modifier.height(8.dp))
                            TextButton(onClick = { openColumn(col) }) { Text("重试") }
                        }
                    }
                    toc.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("暂无文章", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    else -> LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (tocLoading) {
                            item {
                                Box(Modifier.fillMaxWidth().padding(4.dp), contentAlignment = Alignment.Center) {
                                    CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                                }
                            }
                        }
                        items(toc, key = { it.id }) { item ->
                            Surface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(enabled = !detailLoading) { openArticle(item.id) },
                                shape = RoundedCornerShape(12.dp),
                                tonalElevation = 1.dp,
                            ) {
                                Column(Modifier.padding(14.dp)) {
                                    Text(
                                        item.title?.ifBlank { null } ?: "无标题",
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    val t = formatZsxqTime(item.sourceCreateTime)
                                    if (t.isNotBlank()) {
                                        Spacer(Modifier.height(4.dp))
                                        Text(t, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                }
                            }
                        }
                    }
                }
                if (detailLoading) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(MaterialTheme.colorScheme.background.copy(alpha = 0.65f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator()
                    }
                }
            }
        }
        return
    }

    // main list
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("知识星球") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    IconButton(onClick = {
                        if (currentTab == ZsxqTab.FEED) loadFeed(reset = true) else loadColumns()
                    }) {
                        Icon(Icons.Filled.Refresh, contentDescription = "刷新")
                    }
                }
            )
        },
        snackbarHost = { SnackbarHost(snackbarHostState) },
    ) { inner ->
        Column(Modifier.fillMaxSize().padding(inner)) {
            Row(
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    selected = currentTab == ZsxqTab.FEED,
                    onClick = { tab = ZsxqTab.FEED.name },
                    label = { Text("动态") },
                    leadingIcon = { Icon(Icons.Outlined.Forum, null, modifier = Modifier.size(18.dp)) },
                )
                FilterChip(
                    selected = currentTab == ZsxqTab.COLUMNS,
                    onClick = { tab = ZsxqTab.COLUMNS.name },
                    label = { Text("专栏") },
                    leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Article, null, modifier = Modifier.size(18.dp)) },
                )
            }

            if (currentTab == ZsxqTab.FEED) {
                OutlinedTextField(
                    value = feedKeyword,
                    onValueChange = { feedKeyword = it },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    placeholder = { Text("搜索帖子内容") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = {
                        focusManager.clearFocus()
                        loadFeed(reset = true)
                    }),
                    trailingIcon = {
                        TextButton(onClick = {
                            focusManager.clearFocus()
                            loadFeed(reset = true)
                        }) { Text("搜索") }
                    }
                )
                when {
                    feedLoading && feedItems.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                    feedError != null && feedItems.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(feedError ?: "加载失败", color = MaterialTheme.colorScheme.error)
                            Spacer(Modifier.height(8.dp))
                            TextButton(onClick = { loadFeed(reset = true) }) { Text("重试") }
                        }
                    }
                    feedItems.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(
                            if (feedKeyword.isNotBlank()) "没有匹配的内容" else "暂无内容",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    else -> {
                        LazyColumn(
                            state = feedListState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            items(feedItems, key = { it.id.ifBlank { it.topicId } }) { item ->
                                TopicCard(
                                    item = item,
                                    api = api,
                                    onUnauthorized = onUnauthorized,
                                    onClick = { openTopic(item) },
                                )
                            }
                            item {
                                Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                                    when {
                                        feedLoading -> CircularProgressIndicator(modifier = Modifier.size(24.dp))
                                        feedHasMore -> TextButton(onClick = { loadFeed(reset = false) }) { Text("加载更多") }
                                        else -> Text("已加载全部", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                OutlinedTextField(
                    value = columnKeyword,
                    onValueChange = { columnKeyword = it },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    placeholder = { Text("搜索专栏名称 / 简介") },
                    singleLine = true,
                )
                val filtered = remember(columns, columnKeyword) {
                    val kw = columnKeyword.trim().lowercase()
                    if (kw.isEmpty()) columns else columns.filter {
                        listOfNotNull(it.name, it.description).joinToString(" ").lowercase().contains(kw)
                    }
                }
                when {
                    columnsLoading && columns.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                    columnsError != null && columns.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(columnsError ?: "加载失败", color = MaterialTheme.colorScheme.error)
                            Spacer(Modifier.height(8.dp))
                            TextButton(onClick = { loadColumns() }) { Text("重试") }
                        }
                    }
                    filtered.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(if (columnKeyword.isNotBlank()) "没有符合条件的专栏" else "暂无专栏", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    else -> LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(filtered, key = { it.id.ifBlank { it.columnId } }) { colItem ->
                            Surface(
                                modifier = Modifier.fillMaxWidth().clickable { openColumn(colItem) },
                                shape = RoundedCornerShape(12.dp),
                                tonalElevation = 1.dp,
                            ) {
                                Column(Modifier.padding(14.dp)) {
                                    Text(colItem.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                                    val desc = colItem.description
                                    if (!desc.isNullOrBlank()) {
                                        Spacer(Modifier.height(4.dp))
                                        Text(desc, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                    }
                                    Spacer(Modifier.height(6.dp))
                                    Text("${colItem.topicsCount} 篇", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TopicCard(
    item: ZsxqTopicItem,
    api: JtApi,
    onUnauthorized: () -> Unit,
    onClick: () -> Unit,
) {
    val images = remember(item.images, item.cover) { ZsxqContent.topicImages(item.images, item.cover) }
    val digest = remember(item.digest) { ZsxqContent.decodeRichText(item.digest) }
    val question = remember(item.questionText) { ZsxqContent.decodeRichText(item.questionText) }
    val isQa = item.type.equals("q&a", ignoreCase = true)
    Surface(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
        shape = RoundedCornerShape(14.dp),
        tonalElevation = 1.dp,
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                val author = item.author?.ifBlank { null } ?: "匿名"
                Text(author, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                if (isQa) ZsxqTag("问答", MaterialTheme.colorScheme.secondaryContainer, MaterialTheme.colorScheme.onSecondaryContainer)
                if (item.digested) ZsxqTag("精华", MaterialTheme.colorScheme.tertiaryContainer, MaterialTheme.colorScheme.onTertiaryContainer)
                if (item.hasOwnerComment) ZsxqTag("星主评论", MaterialTheme.colorScheme.primaryContainer, MaterialTheme.colorScheme.onPrimaryContainer)
                Spacer(Modifier.weight(1f))
                val time = formatZsxqTime(item.sourceCreateTime)
                if (time.isNotBlank()) {
                    Text(time, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            val title = item.articleTitle?.ifBlank { null }
            if (title != null) {
                Spacer(Modifier.height(8.dp))
                Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Medium)
            }
            val preview = if (isQa) question.ifBlank { digest } else digest
            if (preview.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    preview,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (images.isNotEmpty()) {
                Spacer(Modifier.height(10.dp))
                ZsxqImageRow(api, images, onUnauthorized)
            }
            if (item.likesCount > 0 || item.commentCount > 0) {
                Spacer(Modifier.height(8.dp))
                Text(
                    listOfNotNull(
                        item.likesCount.takeIf { it > 0 }?.let { "赞 $it" },
                        item.commentCount.takeIf { it > 0 }?.let { "评论 $it" },
                    ).joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ZsxqArticleScreen(
    api: JtApi,
    topic: ZsxqTopicItem,
    onUnauthorized: () -> Unit,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }
    val article by produceState(initialValue = ZsxqArticleContent("", emptyList()), topic.articleContent) {
        value = withContext(Dispatchers.Default) { ZsxqContent.parseArticle(topic.articleContent) }
    }
    val topicImages = remember(topic.images, topic.cover) { ZsxqContent.topicImages(topic.images, topic.cover) }
    val digest = remember(topic.digest) { ZsxqContent.decodeRichText(topic.digest) }
    val question = remember(topic.questionText) { ZsxqContent.decodeRichText(topic.questionText) }
    val answer = remember(topic.answerText) { ZsxqContent.decodeRichText(topic.answerText) }
    val isQa = topic.type.equals("q&a", ignoreCase = true)

    var comments by remember(topic.id) { mutableStateOf<List<ZsxqCommentItem>>(emptyList()) }
    var files by remember(topic.id) { mutableStateOf<List<ZsxqFileItem>>(emptyList()) }
    var extrasLoading by remember(topic.id) { mutableStateOf(false) }
    var downloadingFileId by remember(topic.id) { mutableStateOf<String?>(null) }

    LaunchedEffect(topic.id, topic.topicId) {
        val tid = topic.topicId.trim()
        if (tid.isEmpty()) return@LaunchedEffect
        extrasLoading = true
        try {
            val commentsMap = api.zsxqComments(listOf(tid))
            val filesMap = api.zsxqFiles(listOf(tid))
            comments = commentsMap[tid].orEmpty()
            files = filesMap[tid].orEmpty()
        } catch (e: CancellationException) {
            throw e
        } catch (e: UnauthorizedException) {
            onUnauthorized()
        } catch (_: Exception) {
            // 评论/附件加载失败不阻塞正文阅读
        } finally {
            extrasLoading = false
        }
    }

    fun downloadFile(file: ZsxqFileItem) {
        if (downloadingFileId != null) return
        val topicId = topic.topicId.trim()
        if (topicId.isEmpty() || file.fileId.isBlank()) return
        downloadingFileId = file.fileId
        scope.launch {
            try {
                val rawName = file.name?.trim().orEmpty().ifBlank { "附件" }
                val safeName = rawName.map { ch ->
                    if (ch.code < 128 && ch != '"' && ch != '\\' && ch != '/' && ch != ':' &&
                        ch != '*' && ch != '?' && ch != '<' && ch != '>' && ch != '|'
                    ) ch else '_'
                }.joinToString("").ifBlank { "attachment.bin" }
                val dir = File(context.cacheDir, "zsxq").apply { mkdirs() }
                val target = File(dir, "${topicId.hashCode()}_${file.fileId.hashCode()}_$safeName")
                api.downloadZsxqFile(topicId, file.fileId, target)
                val ext = safeName.substringAfterLast('.', "").lowercase()
                val mime = file.contentType?.takeIf { it.isNotBlank() }
                    ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                    ?: "*/*"
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", target)
                val intent = Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                context.startActivity(Intent.createChooser(intent, "打开附件"))
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Exception) {
                snackbarHostState.showSnackbar("下载失败：${e.message ?: "未知错误"}")
            } finally {
                downloadingFileId = null
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(topicDetailTitle(topic), maxLines = 1, overflow = TextOverflow.Ellipsis)
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                }
            )
        },
        snackbarHost = { SnackbarHost(snackbarHostState) },
    ) { inner ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(inner),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            listOfNotNull(
                                topic.author?.ifBlank { null } ?: "匿名",
                                formatZsxqTime(topic.sourceCreateTime).ifBlank { null },
                            ).joinToString(" · "),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (isQa) ZsxqTag("问答", MaterialTheme.colorScheme.secondaryContainer, MaterialTheme.colorScheme.onSecondaryContainer)
                        if (topic.digested) ZsxqTag("精华", MaterialTheme.colorScheme.tertiaryContainer, MaterialTheme.colorScheme.onTertiaryContainer)
                    }
                    val meta = listOfNotNull(
                        topic.likesCount.takeIf { it > 0 }?.let { "赞 $it" },
                        topic.commentCount.takeIf { it > 0 }?.let { "评论 $it" },
                        topic.hasOwnerComment.takeIf { it }?.let { "星主评论过" },
                    ).joinToString(" · ")
                    if (meta.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(meta, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Spacer(Modifier.height(10.dp))
                    HorizontalDivider()
                }
            }

            if (isQa) {
                item {
                    QaBlock(
                        topic = topic,
                        question = question.ifBlank { digest },
                        answer = answer,
                    )
                }
            }

            val bodyText = when {
                article.text.isNotBlank() -> article.text
                !isQa -> digest
                else -> ""
            }
            if (bodyText.isNotBlank()) {
                item {
                    Text(bodyText, style = MaterialTheme.typography.bodyLarge)
                }
            } else if (!isQa && article.images.isEmpty() && topicImages.isEmpty()) {
                item {
                    Text("暂无正文内容", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }

            if (article.images.isNotEmpty()) {
                items(article.images, key = { "article-img:$it" }) { img ->
                    ZsxqImage(
                        api = api,
                        value = img,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp),
                        onUnauthorized = onUnauthorized,
                    )
                }
            }

            if (topicImages.isNotEmpty()) {
                items(topicImages, key = { "topic-img:$it" }) { img ->
                    ZsxqImage(
                        api = api,
                        value = img,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp),
                        onUnauthorized = onUnauthorized,
                    )
                }
            }

            if (files.isNotEmpty()) {
                item {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        tonalElevation = 1.dp,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(12.dp)) {
                            Text(
                                "附件 ${files.size}",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Spacer(Modifier.height(6.dp))
                            files.forEach { file ->
                                val downloading = downloadingFileId == file.fileId
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable(enabled = downloadingFileId == null) { downloadFile(file) }
                                        .padding(vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text(
                                            file.name?.ifBlank { null } ?: "附件",
                                            style = MaterialTheme.typography.bodyMedium,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        val size = formatFileSize(file.size)
                                        if (size.isNotBlank()) {
                                            Text(size, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                        }
                                    }
                                    if (downloading) {
                                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                                    } else {
                                        Text("下载", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (comments.isNotEmpty()) {
                item {
                    CommentsSection(
                        comments = comments,
                        api = api,
                        onUnauthorized = onUnauthorized,
                    )
                }
            } else if (extrasLoading) {
                item {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        Text("加载评论...", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }

            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
private fun QaBlock(
    topic: ZsxqTopicItem,
    question: String,
    answer: String,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        tonalElevation = 1.dp,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text(
                "问答",
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.primary,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                "提问人 ${topic.author?.ifBlank { null } ?: "匿名"}" +
                    (topic.questionee?.ifBlank { null }?.let { " · 被提问人 $it" } ?: ""),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (question.isNotBlank()) {
                Spacer(Modifier.height(8.dp))
                Text(question, style = MaterialTheme.typography.bodyLarge)
            }
            if (topic.answered && (topic.answerOwner?.isNotBlank() == true || answer.isNotBlank())) {
                Spacer(Modifier.height(12.dp))
                HorizontalDivider()
                Spacer(Modifier.height(10.dp))
                Text(
                    "回答" + (topic.answerOwner?.ifBlank { null }?.let { " · $it" } ?: ""),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.primary,
                )
                if (answer.isNotBlank()) {
                    Spacer(Modifier.height(6.dp))
                    Text(answer, style = MaterialTheme.typography.bodyLarge)
                }
            } else {
                Spacer(Modifier.height(8.dp))
                Text("等待回答", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun CommentsSection(
    comments: List<ZsxqCommentItem>,
    api: JtApi,
    onUnauthorized: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        tonalElevation = 1.dp,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text(
                "评论 ${comments.size}",
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
            )
            comments.take(200).forEach { c ->
                val nested = !c.parent.isNullOrBlank()
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = if (nested) 16.dp else 0.dp, top = 10.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            c.author?.ifBlank { null } ?: "匿名",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (c.owner) ZsxqTag("星主", MaterialTheme.colorScheme.primaryContainer, MaterialTheme.colorScheme.onPrimaryContainer)
                        if (!c.replyTo.isNullOrBlank()) {
                            Text("回复 ${c.replyTo}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Spacer(Modifier.weight(1f))
                        val t = formatZsxqTime(c.time)
                        if (t.isNotBlank()) {
                            Text(t, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    val text = ZsxqContent.decodeRichText(c.text)
                    if (text.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(text, style = MaterialTheme.typography.bodyMedium)
                    }
                    if (c.images.isNotEmpty()) {
                        Spacer(Modifier.height(6.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            c.images.take(3).forEach { img ->
                                ZsxqImage(
                                    api = api,
                                    value = img,
                                    modifier = Modifier.size(72.dp),
                                    onUnauthorized = onUnauthorized,
                                    contentScale = ContentScale.Crop,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ZsxqImageRow(
    api: JtApi,
    images: List<String>,
    onUnauthorized: () -> Unit,
) {
    val shown = images.take(3)
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        shown.forEach { img ->
            ZsxqImage(
                api = api,
                value = img,
                modifier = Modifier.weight(1f).height(110.dp),
                onUnauthorized = onUnauthorized,
                contentScale = ContentScale.Crop,
            )
        }
        repeat(3 - shown.size) {
            Spacer(Modifier.weight(1f))
        }
    }
}

@Composable
private fun ZsxqImage(
    api: JtApi,
    value: String,
    modifier: Modifier = Modifier,
    onUnauthorized: () -> Unit,
    contentScale: ContentScale = ContentScale.FillWidth,
) {
    val path = remember(value) { ZsxqContent.imagePath(value) }
    var bitmap by remember(path) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(path) { mutableStateOf(false) }
    LaunchedEffect(path) {
        bitmap = null
        failed = false
        if (path.isBlank()) {
            failed = true
            return@LaunchedEffect
        }
        try {
            val bytes = api.fetchImageBytes(path)
            val decoded = bytes?.let {
                withContext(Dispatchers.Default) {
                    runCatching { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() }.getOrNull()
                }
            }
            if (decoded == null) failed = true else bitmap = decoded
        } catch (e: CancellationException) {
            throw e
        } catch (e: UnauthorizedException) {
            onUnauthorized()
        } catch (_: Throwable) {
            failed = true
        }
    }
    val image = bitmap
    if (image != null) {
        Image(
            bitmap = image,
            contentDescription = "星球图片",
            contentScale = contentScale,
            modifier = modifier,
        )
    } else {
        Box(
            modifier = modifier.background(
                MaterialTheme.colorScheme.surfaceVariant,
                RoundedCornerShape(10.dp),
            ),
            contentAlignment = Alignment.Center,
        ) {
            if (failed) {
                Text(
                    "图片加载失败",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
            }
        }
    }
}

@Composable
private fun ZsxqTag(
    text: String,
    container: Color,
    content: Color,
) {
    Surface(shape = RoundedCornerShape(6.dp), color = container) {
        Text(
            text,
            style = MaterialTheme.typography.labelSmall,
            color = content,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

private fun topicDetailTitle(topic: ZsxqTopicItem): String =
    topic.articleTitle?.ifBlank { null }
        ?: topic.digest?.let { ZsxqContent.decodeRichText(it).take(40).ifBlank { null } }
        ?: topic.author?.let { "$it 的动态" }
        ?: "动态详情"

private fun formatZsxqTime(raw: String?): String {
    val v = raw?.trim().orEmpty()
    if (v.isEmpty() || v.equals("null", ignoreCase = true)) return ""
    return v.take(16).replace('T', ' ')
}

private fun formatFileSize(bytes: Long?): String {
    if (bytes == null || bytes <= 0L) return ""
    val units = arrayOf("B", "KB", "MB", "GB", "TB")
    var value = bytes.toDouble()
    var index = 0
    while (value >= 1024 && index < units.lastIndex) {
        value /= 1024
        index++
    }
    return if (index == 0) "${value.toLong()} ${units[index]}"
    else String.format(java.util.Locale.US, "%.1f %s", value, units[index])
}
