import React from 'react'
import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import BgColorsOutlined from '@ant-design/icons/BgColorsOutlined';
import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import FontSizeOutlined from '@ant-design/icons/FontSizeOutlined';
import LeftOutlined from '@ant-design/icons/LeftOutlined';
import MenuOutlined from '@ant-design/icons/MenuOutlined';
import MoreOutlined from '@ant-design/icons/MoreOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import RightOutlined from '@ant-design/icons/RightOutlined';
import {Button, Drawer, Dropdown, Empty, message, Modal, Spin, Tooltip} from 'antd'
import {HttpClient, PermUtils, history} from '@jiangood/open-admin'
import TopicPost from '../TopicPost'
import {fmtTime} from '../media'
import ReaderSettingsDrawer from '../../../components/reader/ReaderSettingsDrawer'
import {
    FONT_STACKS,
    THEMES,
    loadPrefs,
    readStorage,
    readerDrawerStyles,
    readerRootStyle,
    savePrefs,
    writeStorage,
} from '../../../components/reader/readerPrefs'
import {chapterPosition, chapterProgress} from '../../../components/reader/progress'
import '../../../components/reader/reader.css'
import '../zsxq.css'
import './reader.css'

export const pageMeta = {layout: 'blank', title: '专栏阅读'}

/** 记住每个专栏最近读到的文章，下次进入直接续读 */
const POS_PREFIX = 'zsxq:column:pos:'

/**
 * 专栏阅读：像书籍一样按目录阅读。
 *
 * <p>文章标题构成目录；点击目录项在同一阅读页内切换文章，顶部/设置/主题沿用书籍阅读页的交互。</p>
 */
export default class ZsxqColumnReaderPage extends React.Component {
    state = {
        column: null,
        toc: [],
        tocLoading: true,
        tocError: '',
        currentIndex: -1,
        article: null,
        articleLoading: false,
        articleError: '',
        comments: [],
        files: [],
        prefs: loadPrefs(),
        tocOpen: false,
        settingsOpen: false,
        readFraction: 0,
    }

    articleSeq = 0
    columnSeq = 0
    tocSeq = 0
    scrollRaf = 0
    scrollRef = React.createRef()
    tocRefs = new Map()

    get columnId() {
        return this.props.params?.id || this.props.match?.params?.id || ''
    }

    componentDidMount() {
        this.loadColumn()
        this.loadToc()
        this.scrollRef.current?.addEventListener('scroll', this.onScroll, {passive: true})
    }

    /** 记录当前文章的章内滚动比例，供「第 x / y 篇 · p%」计算 */
    onScroll = () => {
        if (this.scrollRaf) return
        this.scrollRaf = window.requestAnimationFrame(() => {
            this.scrollRaf = 0
            const el = this.scrollRef.current
            if (!el) return
            const max = el.scrollHeight - el.clientHeight
            const fraction = max > 0 ? Math.max(0, Math.min(1, el.scrollTop / max)) : 0
            if (Math.abs(fraction - this.state.readFraction) >= 0.002) this.setState({readFraction: fraction})
        })
    }

    componentDidUpdate(prevProps, prevState) {
        const prevId = prevProps.params?.id || prevProps.match?.params?.id
        if (prevId !== this.columnId) {
            this.articleSeq += 1
            this.tocRefs.clear()
            this.loadColumn()
            this.loadToc()
            return
        }
        // 标题以「当前文章 · 专栏」为准：专栏与文章异步返回时都重新对齐一次
        if (prevState.column !== this.state.column || prevState.currentIndex !== this.state.currentIndex) {
            this.syncTitle()
        }
    }

    componentWillUnmount() {
        this.articleSeq += 1
        this.columnSeq += 1
        this.tocSeq += 1
        this.scrollRef.current?.removeEventListener('scroll', this.onScroll)
        if (this.scrollRaf) window.cancelAnimationFrame(this.scrollRaf)
    }

    syncTitle = () => {
        const {column, toc, currentIndex} = this.state
        const articleTitle = toc[currentIndex]?.title
        if (articleTitle) document.title = `${articleTitle} · ${column?.name || '专栏阅读'}`
        else document.title = column?.name ? `${column.name} · 阅读` : '专栏阅读'
    }

    goBack = () => {
        history.push('/zsxq/columns')
    }

    loadColumn = async () => {
        const columnId = this.columnId
        if (!columnId) return
        const seq = ++this.columnSeq
        try {
            const rs = await HttpClient.get(`admin/zsxq/column/${encodeURIComponent(columnId)}`)
            if (seq !== this.columnSeq) return
            this.setState({column: rs.data || null})
        } catch (_) {
            if (seq === this.columnSeq) this.setState({column: null})
        }
    }

    loadToc = async () => {
        const columnId = this.columnId
        if (!columnId) {
            this.setState({tocLoading: false})
            return
        }
        const seq = ++this.tocSeq
        this.setState({tocLoading: true, tocError: ''})
        try {
            const rs = await HttpClient.get(`admin/zsxq/column/${encodeURIComponent(columnId)}/toc`)
            if (seq !== this.tocSeq) return
            const toc = Array.isArray(rs.data) ? rs.data : []
            this.tocRefs.clear()
            const saved = readStorage(POS_PREFIX + columnId)
            const savedIndex = toc.findIndex(item => item.id === saved)
            const index = savedIndex >= 0 ? savedIndex : 0
            this.setState({toc, tocLoading: false}, () => {
                if (toc.length) this.selectArticle(index, false)
            })
        } catch (e) {
            if (seq !== this.tocSeq) return
            this.setState({tocLoading: false, tocError: e?.message || '目录加载失败'})
        }
    }

    /** 选中一篇文章：目录高亮、记住位置，并按需加载正文/评论/附件 */
    selectArticle = async (index, persist = true) => {
        const entry = this.state.toc[index]
        if (!entry) return

        this.setState({
            currentIndex: index,
            tocOpen: false,
            article: null,
            articleLoading: true,
            articleError: '',
            comments: [],
            files: [],
            readFraction: 0,
        })
        if (persist) writeStorage(POS_PREFIX + this.columnId, entry.id)
        const scroll = this.scrollRef.current
        if (scroll) scroll.scrollTo({top: 0})

        const seq = ++this.articleSeq
        try {
            const rs = await HttpClient.get(`admin/zsxq/info/${encodeURIComponent(entry.id)}`)
            if (seq !== this.articleSeq) return
            const article = rs.data || null
            this.setState({
                article,
                articleLoading: false,
                articleError: article ? '' : '文章不存在或已删除',
            })
            if (article) this.loadTopicExtras(article, seq)
        } catch (e) {
            if (seq !== this.articleSeq) return
            this.setState({articleLoading: false, articleError: e?.message || '文章加载失败'})
        }
    }

    /** 评论与附件按 topicId 批量取值；失败不影响正文阅读 */
    loadTopicExtras = async (article, seq) => {
        const topicId = String(article?.topicId || '').trim()
        if (!topicId) return
        const [commentsRs, filesRs] = await Promise.allSettled([
            HttpClient.get('admin/zsxq/comments', {topicIds: [topicId]}, {toastError: false, toastSuccess: false}),
            HttpClient.get('admin/zsxq/files', {topicIds: [topicId]}, {toastError: false, toastSuccess: false}),
        ])
        if (seq !== this.articleSeq) return
        const comments = commentsRs.status === 'fulfilled' ? commentsRs.value?.data?.[topicId] : null
        const files = filesRs.status === 'fulfilled' ? filesRs.value?.data?.[topicId] : null
        this.setState({
            comments: Array.isArray(comments) ? comments : [],
            files: Array.isArray(files) ? files : [],
        })
    }

    reloadArticle = () => {
        if (this.state.currentIndex >= 0) this.selectArticle(this.state.currentIndex, false)
    }

    refresh = () => {
        this.loadColumn()
        this.loadToc()
    }

    /** 帖子被软删除：从目录移除并顺势读下一篇 */
    onTopicDeleted = (id) => {
        const index = this.state.currentIndex
        this.setState(prev => ({toc: prev.toc.filter(item => item.id !== id)}), () => {
            const {toc} = this.state
            if (!toc.length) {
                this.setState({article: null, currentIndex: -1})
                return
            }
            this.selectArticle(Math.max(0, Math.min(index, toc.length - 1)))
        })
    }

    changePrefs = (prefs) => {
        this.setState({prefs})
        savePrefs(prefs)
    }

    cycleTheme = () => {
        const order = Object.keys(THEMES)
        const next = order[(order.indexOf(this.state.prefs.theme) + 1) % order.length]
        this.changePrefs({...this.state.prefs, theme: next})
    }

    openToc = () => {
        this.setState({tocOpen: true}, () => {
            window.setTimeout(() => {
                const el = this.tocRefs.get(this.state.currentIndex)
                el?.scrollIntoView?.({block: 'nearest'})
            }, 60)
        })
    }

    /** 软删除专栏：专栏与文章不再显示，同步与回填默认跳过 */
    deleteColumn = () => {
        const {column} = this.state
        if (!column?.id) return
        Modal.confirm({
            title: '删除专栏',
            content: `确定删除专栏「${column.name || column.columnId || ''}」？删除后专栏及其文章不再显示，`
                + '定时同步与回填也会跳过。数据保留在库中。',
            okText: '删除',
            okButtonProps: {danger: true},
            onOk: async () => {
                await HttpClient.post('admin/zsxq/column/delete', {id: column.id})
                message.success('已删除专栏')
                history.push('/zsxq/columns')
            },
        })
    }

    renderMoreMenu = () => {
        const items = [{
            key: 'refresh',
            label: '刷新',
            icon: <ReloadOutlined/>,
            onClick: this.refresh,
        }]
        if (PermUtils.isPermitted('zsxq:manage') && this.state.column?.id) {
            items.push({type: 'divider'}, {
                key: 'delete',
                label: '删除专栏',
                danger: true,
                icon: <DeleteOutlined/>,
                onClick: this.deleteColumn,
            })
        }
        return <Dropdown trigger={['click']} menu={{items}}>
            <Button type='text' icon={<MoreOutlined/>} aria-label='更多操作'/>
        </Dropdown>
    }

    renderToc() {
        const {toc, tocLoading, currentIndex, prefs} = this.state
        return <Drawer title='目录' placement='left' size={Math.min(window.innerWidth * 0.9, 380)}
                       open={this.state.tocOpen} onClose={() => this.setState({tocOpen: false})}
                       styles={readerDrawerStyles(prefs)}>
            {tocLoading && !toc.length
                ? <div className='zsxq-reader-drawer-state'><Spin/></div>
                : toc.length === 0
                    ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                             description='该专栏暂无文章'/>
                    : <ol className='reader-toc-list'>
                        {toc.map((item, index) => <li key={item.id}>
                            <button
                                ref={el => {
                                    if (el) this.tocRefs.set(index, el)
                                    else this.tocRefs.delete(index)
                                }}
                                type='button'
                                className='reader-toc-btn zsxq-toc-btn'
                                aria-current={index === currentIndex ? 'true' : undefined}
                                onClick={() => this.selectArticle(index)}>
                                <span className='zsxq-toc-title'>{item.title || `第 ${index + 1} 篇`}</span>
                                <span className='zsxq-toc-meta'>
                                    {[fmtTime(item.sourceCreateTime)].filter(Boolean).join(' · ') || '—'}
                                </span>
                            </button>
                        </li>)}
                    </ol>}
        </Drawer>
    }

    renderBody() {
        const {article, articleLoading, articleError, tocError, toc, tocLoading, comments, files} = this.state
        if (tocLoading && !toc.length) {
            return <div className='reader-mask'>
                <Spin/>
                <div className='reader-mask-text'>正在加载目录…</div>
            </div>
        }
        if (tocError && !article && !toc.length) {
            return <div className='reader-mask'>
                <div className='reader-error-box'>
                    <h2>无法打开目录</h2>
                    <p>{tocError}</p>
                    <Button type='primary' onClick={this.refresh}>重试</Button>
                    <Button style={{marginLeft: 8}} onClick={this.goBack}>返回专栏列表</Button>
                </div>
            </div>
        }
        if (!article) {
            return <div className='reader-mask'>
                {articleLoading ? <><Spin/><div className='reader-mask-text'>正在加载文章…</div></>
                    : toc.length === 0
                        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='该专栏暂无文章'>
                            <Button onClick={this.goBack}>返回专栏列表</Button>
                        </Empty>
                        : <div className='reader-error-box'>
                            <h2>无法打开文章</h2>
                            <p>{articleError || '文章不存在或已删除'}</p>
                            <Button type='primary' onClick={this.reloadArticle}>重试</Button>
                            <Button style={{marginLeft: 8}} onClick={this.goBack}>返回专栏列表</Button>
                        </div>}
            </div>
        }
        return <div className='zsxq-reader-article'>
            <TopicPost key={article.id} item={article} comments={comments} files={files}
                       distinguishOwner={false} showSourceLink
                       onDeleted={this.onTopicDeleted}
                       onSynced={this.refresh}/>
            {this.renderNav()}
        </div>
    }

    renderNav() {
        const {currentIndex, toc} = this.state
        if (toc.length <= 1) return null
        return <nav className='zsxq-reader-nav'>
            <Button type='text' icon={<LeftOutlined/>} disabled={currentIndex <= 0}
                    onClick={() => this.selectArticle(currentIndex - 1)}>上一篇</Button>
            <span className='zsxq-reader-nav-count'>{currentIndex + 1} / {toc.length}</span>
            <Button type='text' disabled={currentIndex >= toc.length - 1}
                    onClick={() => this.selectArticle(currentIndex + 1)}>下一篇<RightOutlined/></Button>
        </nav>
    }

    render() {
        const {column, toc, currentIndex, prefs, settingsOpen, readFraction} = this.state
        const current = toc[currentIndex]
        const subtitle = [column?.groupName, current?.title].filter(Boolean).join(' · ')
        const pct = chapterProgress(currentIndex, readFraction, toc.length)
        const position = toc.length
            ? `${chapterPosition(currentIndex, toc.length, '篇')} · ${pct}%`
            : '— / — 篇'
        const rootStyle = {
            ...readerRootStyle(prefs),
            '--zsxq-reader-size': `${prefs.size}px`,
            '--zsxq-reader-family': FONT_STACKS[prefs.family] || 'inherit',
            '--zsxq-reader-weight': String(prefs.weight || 400),
        }

        return <div className='reader-root zsxq-reader' style={rootStyle}>
            <header className='reader-topbar'>
                <div className='reader-topbar-left'>
                    <Tooltip title='返回专栏列表'>
                        <Button type='text' icon={<ArrowLeftOutlined/>} onClick={this.goBack}/>
                    </Tooltip>
                    <div className='reader-book-meta'>
                        <div className='reader-book-title'>{column?.name || '专栏阅读'}</div>
                        <div className='reader-book-sub'>{subtitle || '专栏'}</div>
                    </div>
                </div>
                <div className='reader-topbar-right'>
                    <span className='reader-percent' title='当前篇 / 总篇数 · 阅读进度'
                          aria-label={toc.length
                              ? `第 ${Math.max(0, currentIndex) + 1} 篇，共 ${toc.length} 篇，进度 ${pct}%`
                              : '该专栏暂无文章'}>
                        {position}
                    </span>
                    <Tooltip title='目录'>
                        <Button type='text' icon={<MenuOutlined/>} onClick={this.openToc}/>
                    </Tooltip>
                    <Tooltip title='阅读设置'>
                        <Button type='text' icon={<FontSizeOutlined/>}
                                onClick={() => this.setState({settingsOpen: true})}/>
                    </Tooltip>
                    <Tooltip title='切换背景'>
                        <Button type='text' icon={<BgColorsOutlined/>} onClick={this.cycleTheme}/>
                    </Tooltip>
                    {this.renderMoreMenu()}
                </div>
            </header>

            <div className='reader-stage'>
                <div className='reader-view zsxq-reader-view' ref={this.scrollRef}>
                    {this.renderBody()}
                </div>
            </div>

            {this.renderToc()}

            <ReaderSettingsDrawer
                open={settingsOpen}
                onClose={() => this.setState({settingsOpen: false})}
                prefs={prefs}
                onChange={this.changePrefs}
                tip={<>
                    点击目录中的文章标题即可切换阅读，左右按钮或目录可前后翻篇。<br/>
                    阅读设置与书籍阅读共用：字号、主题、宽度改一次，两边都生效。
                </>}
            />
        </div>
    }
}
