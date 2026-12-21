package com.jt.workbench.ui

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UnauthorizedException
import com.jt.workbench.data.ZsxqColumnItem
import com.jt.workbench.data.ZsxqColumnTocItem
import com.jt.workbench.data.ZsxqTopicItem
import kotlinx.coroutines.launch
import org.jsoup.Jsoup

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

    // feed
    var feedLoading by remember { mutableStateOf(false) }
    var feedError by remember { mutableStateOf<String?>(null) }
    var feedItems by remember { mutableStateOf<List<ZsxqTopicItem>>(emptyList()) }
    var feedPage by remember { mutableIntStateOf(1) }
    var feedHasMore by remember { mutableStateOf(true) }
    var feedKeyword by rememberSaveable { mutableStateOf("") }
    var openedTopic by remember { mutableStateOf<ZsxqTopicItem?>(null) }

    // columns
    var columnsLoading by remember { mutableStateOf(false) }
    var columnsError by remember { mutableStateOf<String?>(null) }
    var columns by remember { mutableStateOf<List<ZsxqColumnItem>>(emptyList()) }
    var columnKeyword by rememberSaveable { mutableStateOf("") }
    var openedColumn by remember { mutableStateOf<ZsxqColumnItem?>(null) }
    var tocLoading by remember { mutableStateOf(false) }
    var tocError by remember { mutableStateOf<String?>(null) }
    var toc by remember { mutableStateOf<List<ZsxqColumnTocItem>>(emptyList()) }
    var openedArticle by remember { mutableStateOf<ZsxqTopicItem?>(null) }
    var articleLoading by remember { mutableStateOf(false) }

    val scope = rememberCoroutineScope()

    fun loadFeed(reset: Boolean) {
        if (feedLoading) return
        scope.launch {
            feedLoading = true
            feedError = null
            try {
                val p = if (reset) 1 else feedPage + 1
                val list = api.zsxqTopics(
                    page = p,
                    size = 20,
                    keyword = feedKeyword.trim().ifBlank { null },
                )
                feedItems = if (reset) list else feedItems + list
                feedPage = p
                feedHasMore = list.size >= 20
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Exception) {
                feedError = e.message ?: "加载失败"
            } finally {
                feedLoading = false
            }
        }
    }

    fun loadColumns() {
        if (columnsLoading) return
        scope.launch {
            columnsLoading = true
            columnsError = null
            try {
                columns = api.zsxqColumns()
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Exception) {
                columnsError = e.message ?: "加载失败"
            } finally {
                columnsLoading = false
            }
        }
    }

    fun openColumn(col: ZsxqColumnItem) {
        openedColumn = col
        openedArticle = null
        toc = emptyList()
        tocError = null
        scope.launch {
            tocLoading = true
            try {
                toc = api.zsxqColumnToc(col.columnId)
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Exception) {
                tocError = e.message ?: "加载失败"
            } finally {
                tocLoading = false
            }
        }
    }

    fun openArticle(rowId: String) {
        scope.launch {
            articleLoading = true
            try {
                openedArticle = api.zsxqTopicInfo(rowId)
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Exception) {
                openedArticle = ZsxqTopicItem(
                    id = rowId, topicId = "", groupId = null, author = null,
                    digest = "加载失败：${e.message}", articleTitle = "加载失败",
                    articleContent = null, sourceCreateTime = null, type = null,
                )
            } finally {
                articleLoading = false
            }
        }
    }

    LaunchedEffect(Unit) {
        if (feedItems.isEmpty()) loadFeed(reset = true)
        if (columns.isEmpty()) loadColumns()
    }

    // detail: article reader
    val article = openedArticle
    if (article != null) {
        BackHandler { openedArticle = null }
        ZsxqArticleScreen(
            title = article.articleTitle?.ifBlank { null } ?: article.digest?.take(40) ?: "详情",
            author = article.author,
            time = article.sourceCreateTime,
            html = article.articleContent,
            fallbackText = article.digest,
            onBack = { openedArticle = null },
        )
        return
    }

    // column toc view
    val col = openedColumn
    if (col != null) {
        BackHandler { openedColumn = null }
        Scaffold(
            topBar = {
                TopAppBar(
                    title = { Text(col.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    navigationIcon = {
                        IconButton(onClick = { openedColumn = null }) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                        }
                    },
                    actions = {
                        IconButton(onClick = { openColumn(col) }) {
                            Icon(Icons.Filled.Refresh, contentDescription = "刷新")
                        }
                    }
                )
            }
        ) { inner ->
            when {
                tocLoading -> Box(Modifier.fillMaxSize().padding(inner), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }
                tocError != null -> Box(Modifier.fillMaxSize().padding(inner), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(tocError ?: "加载失败", color = MaterialTheme.colorScheme.error)
                        Spacer(Modifier.height(8.dp))
                        TextButton(onClick = { openColumn(col) }) { Text("重试") }
                    }
                }
                toc.isEmpty() -> Box(Modifier.fillMaxSize().padding(inner), contentAlignment = Alignment.Center) {
                    Text("暂无文章", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                else -> LazyColumn(
                    modifier = Modifier.fillMaxSize().padding(inner),
                    contentPadding = PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(toc, key = { it.id }) { item ->
                        Surface(
                            modifier = Modifier.fillMaxWidth().clickable { openArticle(item.id) },
                            shape = RoundedCornerShape(12.dp),
                            tonalElevation = 1.dp,
                        ) {
                            Column(Modifier.padding(14.dp)) {
                                Text(
                                    item.title?.ifBlank { "无标题" } ?: "无标题",
                                    style = MaterialTheme.typography.bodyLarge,
                                    fontWeight = FontWeight.Medium,
                                )
                                val t = item.sourceCreateTime
                                if (!t.isNullOrBlank()) {
                                    Spacer(Modifier.height(4.dp))
                                    Text(t, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }
            }
        }
        if (articleLoading) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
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
        }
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
                    trailingIcon = {
                        TextButton(onClick = { loadFeed(reset = true) }) { Text("搜索") }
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
                        Text("暂无内容", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    else -> {
                        val listState = rememberLazyListState()
                        LazyColumn(
                            state = listState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            items(feedItems, key = { it.id }) { item ->
                                TopicCard(item = item, onClick = { openedTopic = item })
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

    // topic detail (feed)
    val topic = openedTopic
    if (topic != null) {
        BackHandler { openedTopic = null }
        ZsxqArticleScreen(
            title = topic.articleTitle?.ifBlank { null } ?: topic.author?.let { "$it 的动态" } ?: "动态详情",
            author = topic.author,
            time = topic.sourceCreateTime,
            html = topic.articleContent,
            fallbackText = topic.digest,
            onBack = { openedTopic = null },
        )
    }
}

@Composable
private fun TopicCard(item: ZsxqTopicItem, onClick: () -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
        shape = RoundedCornerShape(14.dp),
        tonalElevation = 1.dp,
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val author = item.author?.ifBlank { null } ?: "匿名"
                Text(author, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                val time = item.sourceCreateTime
                if (!time.isNullOrBlank()) {
                    Text(time.take(16).replace('T', ' '), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            val title = item.articleTitle?.ifBlank { null }
            if (title != null) {
                Spacer(Modifier.height(8.dp))
                Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Medium)
            }
            val digest = item.digest?.ifBlank { null }
            if (digest != null) {
                Spacer(Modifier.height(6.dp))
                Text(digest, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 4, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ZsxqArticleScreen(
    title: String,
    author: String?,
    time: String?,
    html: String?,
    fallbackText: String?,
    onBack: () -> Unit,
) {
    val content = remember(html, fallbackText) {
        val h = html?.trim().orEmpty()
        if (h.isNotEmpty()) {
            // 将 HTML 转为可读纯文本（保留段落/换行）
            val doc = Jsoup.parse(h)
            doc.select("br").append("\\n")
            doc.select("p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre").prepend("\\n\\n")
            doc.wholeText().replace("\\n", "\n").replace(Regex("\n{3,}"), "\n\n").trim()
        } else {
            fallbackText?.trim().orEmpty()
        }
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                }
            )
        }
    ) { inner ->
        Column(
            Modifier.fillMaxSize().padding(inner).verticalScroll(rememberScrollState()).padding(16.dp)
        ) {
            if (!author.isNullOrBlank() || !time.isNullOrBlank()) {
                Text(
                    listOfNotNull(author?.ifBlank { null }, time?.take(16)?.replace('T', ' ')).joinToString(" · "),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(8.dp))
                HorizontalDivider()
                Spacer(Modifier.height(12.dp))
            }
            if (content.isBlank()) {
                Text("暂无正文内容", color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                Text(content, style = MaterialTheme.typography.bodyLarge)
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}
