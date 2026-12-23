import React from 'react'
import LeftOutlined from '@ant-design/icons/LeftOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import RightOutlined from '@ant-design/icons/RightOutlined';
import {Button, Empty, Modal, Spin, message} from 'antd'
import {HttpClient, history} from '@jiangood/open-admin'
import TopicPost from '../TopicPost'
import {fmtTime} from '../media'
import BookReader from '../../../components/reader/BookReader'
import {
    FONT_STACKS,
    loadPrefs,
    readStorage,
    savePrefs,
    writeStorage,
} from '../../../components/reader/readerPrefs'
import '../../../components/reader/reader.css'
import {domToText, openSpeechSettings, splitSpeechText, SpeechPlayer} from '../../../components/reader/speech'
import {cancelScroll, clearSpeechHighlight, findTextRange, scrollRangeIntoView, setSpeechHighlight} from '../../../components/reader/readerFollow'
import '../zsxq.css'
import './reader.css'

export const pageMeta = {layout: 'blank', title: '专栏阅读'}

/** 记住每个专栏最近读到的文章，下次进入直接续读 */
const POS_PREFIX = 'zsxq:column:pos:'

function compactSpeechText(text) {
    return String(text || '')
        .replace(/[\s\u00a0]+/g, '')
        .replace(/[“”"'‘’《》〈〉【】\[\]（）()·•\-—–_:：,，.。!！?？;；、]/g, '')
}

/** 正文里已经出现文章标题（忽略空白、标点及「第X章」序号差异）时不再额外播报标题 */
function speechTitleInBody(title, body) {
    const key = compactSpeechText(title)
    if (!key) return true
    const bodyKey = compactSpeechText(body)
    if (bodyKey.includes(key)) return true
    const tail = key.replace(/^第[0-9一二三四五六七八九十百千零〇两]+[章节回卷部篇集]/, '')
    return tail.length >= 2 && bodyKey.includes(tail)
}

/**
 * 专栏阅读：像书籍一样按目录阅读。
 *
 * <p>文章标题构成目录；点击目录项在同一阅读页内切换文章。</p>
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
        speechStatus: 'idle',
    }

    articleSeq = 0
    columnSeq = 0
    tocSeq = 0
    scrollRef = React.createRef()
    tocRefs = new Map()
    followRef = {root: null, lastEnd: 0}
    /** 最近朗读的句子：回到前台时用它重新定位一次 */
    lastSpeechRef = {current: null}

    get columnId() {
        return this.props.params?.id || this.props.match?.params?.id || ''
    }

    componentDidMount() {
        this.speech = new SpeechPlayer({
            onState: status => {
                if (!this.unmounted) this.setState({speechStatus: status})
            },
            onDrained: () => {
                void this.speakNextArticle()
            },
            onNotice: msg => message.info(msg),
            onChunk: this.handleSpeechChunk,
            onError: (msg, code) => {
                if (code === 'no-engine' || code === 'no-voice') {
                    Modal.confirm({
                        title: code === 'no-engine' ? '未安装可用的语音引擎' : '缺少中文语音包',
                        content: msg,
                        okText: '去系统设置',
                        cancelText: '取消',
                        onOk: openSpeechSettings,
                    })
                } else {
                    message.error(msg)
                }
            },
        })
        this.loadColumn()
        this.loadToc()
        document.addEventListener('visibilitychange', this.onVisibilityChange)
    }

    /** 从后台回到前台：听书仍在继续时，把正文重新定位到当前句并滚动一次 */
    onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') return
        if (!this.speech?.active) return
        // 等前台布局稳定后再跟随，避免刚回到界面时尺寸/字体还在重排
        window.setTimeout(() => {
            if (!this.speech?.active) return
            const text = this.lastSpeechRef.current
            if (text) this.handleSpeechChunk(text)
        }, 120)
    }

    componentDidUpdate(prevProps, prevState) {
        const prevId = prevProps.params?.id || prevProps.match?.params?.id
        if (prevId !== this.columnId) {
            this.speech?.stop()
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
        this.unmounted = true
        document.removeEventListener('visibilitychange', this.onVisibilityChange)
        this.articleSeq += 1
        this.columnSeq += 1
        this.tocSeq += 1
        this.speech?.stop()
        this.speech = null
        clearSpeechHighlight(document)
    }

    syncTitle = () => {
        const {column, toc, currentIndex} = this.state
        const articleTitle = toc[currentIndex]?.title
        if (articleTitle) document.title = `${articleTitle} · ${column?.name || '专栏阅读'}`
        else document.title = column?.name ? `${column.name} · 阅读` : '专栏阅读'
    }

    goBack = () => {
        history.push('/zsxq?tab=columns')
    }

    loadColumn = async () => {
        const columnId = this.columnId
        if (!columnId) return
        const seq = ++this.columnSeq
        try {
            const rs = await HttpClient.get(`zsxq/column/${encodeURIComponent(columnId)}`)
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
            const rs = await HttpClient.get(`zsxq/column/${encodeURIComponent(columnId)}/toc`)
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
    selectArticle = async (index, persist = true, keepSpeech = false) => {
        const entry = this.state.toc[index]
        if (!entry) return
        if (!keepSpeech) this.speech?.stop()
        clearSpeechHighlight(document)
        this.followRef = {root: null, lastEnd: 0}

        this.setState({
            currentIndex: index,
            tocOpen: false,
            article: null,
            articleLoading: true,
            articleError: '',
            comments: [],
            files: [],
        })
        if (persist) writeStorage(POS_PREFIX + this.columnId, entry.id)
        const scroll = this.scrollRef.current
        if (scroll) scroll.scrollTo({top: 0})

        const seq = ++this.articleSeq
        try {
            const rs = await HttpClient.get(`zsxq/info/${encodeURIComponent(entry.id)}`)
            if (seq !== this.articleSeq) return
            const article = rs.data || null
            await new Promise(resolve => {
                this.setState({
                    article,
                    articleLoading: false,
                    articleError: article ? '' : '文章不存在或已删除',
                }, resolve)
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
            HttpClient.get('zsxq/comments', {topicIds: [topicId]}, {toastError: false, toastSuccess: false}),
            HttpClient.get('zsxq/files', {topicIds: [topicId]}, {toastError: false, toastSuccess: false}),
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

    /* ---------- 听书（Android 原生 TTS） ---------- */

    /** 当前文章的正文切块：去掉标题栏、图片、附件、评论等非正文内容 */
    articleSpeechChunks = () => {
        const view = this.scrollRef.current
        const post = view?.querySelector('.zsxq-post')
        if (!post) return []
        const clone = post.cloneNode(true)
        clone.querySelectorAll([
            '.zsxq-post-head',
            '.zsxq-post-meta',
            '.zsxq-post-toggle',
            '.zsxq-post-images',
            '.zsxq-post-files',
            '.zsxq-post-actions',
            '.zsxq-post-comments',
        ].join(',')).forEach(el => el.remove())

        const title = this.state.toc[this.state.currentIndex]?.title || ''
        const body = domToText(clone)
        const chunks = []
        if (title && !speechTitleInBody(title, body)) chunks.push(...splitSpeechText(title))
        chunks.push(...splitSpeechText(body))
        return chunks
    }

    startSpeech = () => {
        if (!this.speech?.supported) {
            message.warning('当前客户端不支持语音朗读')
            return
        }
        const chunks = this.articleSpeechChunks()
        if (!chunks.length) {
            message.info('当前文章没有可朗读的文字')
            return
        }
        const title = this.state.toc[this.state.currentIndex]?.title || ''
        this.speech.start(chunks, title)
    }

    toggleSpeech = () => {
        if (!this.speech) return
        if (this.speech.active) this.speech.toggle()
        else this.startSpeech()
    }

    stopSpeech = () => {
        this.speech?.stop()
    }

    /** 高亮正在朗读的句子，并把专栏正文滚到它附近 */
    handleSpeechChunk = (text) => {
        if (text) {
            this.lastSpeechRef.current = text
        } else {
            this.lastSpeechRef.current = null
        }
        const container = this.scrollRef.current
        if (!container) return
        if (!text) {
            cancelScroll(container)
            clearSpeechHighlight(document)
            this.followRef = {root: null, lastEnd: 0}
            return
        }
        const post = container.querySelector('.zsxq-post')
        if (!post) return
        if (this.followRef.root !== post) {
            this.followRef = {root: post, lastEnd: 0}
        }
        const from = Math.max(0, this.followRef.lastEnd - 40)
        const hit = findTextRange(document, post, text, from)
        if (!hit) return
        this.followRef.lastEnd = hit.end
        setSpeechHighlight(document, hit.range, container)
        scrollRangeIntoView(container, hit.range, null)
    }

    /** 一篇读完自动读下一篇，直到专栏末尾或被停止 */
    speakNextArticle = async () => {
        const player = this.speech
        if (!player?.active) return
        const index = this.state.currentIndex + 1
        if (index >= this.state.toc.length) {
            player.stop()
            message.info('已读完这个专栏')
            return
        }
        await this.selectArticle(index, true, true)
        if (!player.active) return
        const chunks = this.articleSpeechChunks()
        if (chunks.length) {
            player.append(chunks, this.state.toc[this.state.currentIndex]?.title || '')
        } else {
            void this.speakNextArticle()
        }
    }

    openToc = () => {
        this.setState({tocOpen: true}, () => {
            window.setTimeout(() => {
                const el = this.tocRefs.get(this.state.currentIndex)
                el?.scrollIntoView?.({block: 'nearest'})
            }, 60)
        })
    }

    /** 更多菜单：阅读设置 / 切换背景由 BookReader 提供，这里补充刷新 */
    renderMoreItems = () => [{
        key: 'refresh',
        label: '刷新',
        icon: <ReloadOutlined/>,
        onClick: this.refresh,
    }]

    renderTocContent() {
        const {toc, tocLoading, currentIndex} = this.state
        if (tocLoading && !toc.length) return <div className='zsxq-reader-drawer-state'><Spin/></div>
        if (toc.length === 0) {
            return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='该专栏暂无文章'/>
        }
        return <ol className='reader-toc-list'>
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
        </ol>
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
        const {column, toc, currentIndex, prefs, settingsOpen, tocOpen, speechStatus} = this.state
        const current = toc[currentIndex]
        const subtitle = current?.title || ''

        return <BookReader
            title={column?.name || '专栏阅读'}
            subtitle={subtitle || '专栏'}
            backTitle='返回专栏列表'
            onBack={this.goBack}
            rootClassName='zsxq-reader'
            rootStyle={{
                '--zsxq-reader-size': `${prefs.size}px`,
                '--zsxq-reader-family': FONT_STACKS[prefs.family] || 'inherit',
                '--zsxq-reader-weight': String(prefs.weight || 400),
            }}
            toc={toc}
            tocOpen={tocOpen}
            onOpenToc={this.openToc}
            onCloseToc={() => this.setState({tocOpen: false})}
            tocContent={() => this.renderTocContent()}
            menuItems={this.renderMoreItems()}
            prefs={prefs}
            onChangePrefs={this.changePrefs}
            settingsOpen={settingsOpen}
            onSettingsOpenChange={open => this.setState({settingsOpen: open})}
            settingsTip={<>
                点击目录中的文章标题即可切换阅读，左右按钮或目录可前后翻篇。<br/>
                字号、主题、宽度会保存在本机，下次进入继续生效。
            </>}
            speechStatus={speechStatus}
            onSpeechToggle={this.toggleSpeech}
            onSpeechStop={this.stopSpeech}
            onSpeechRateChange={rate => this.speech?.setRate(rate)}
            onSpeechVolumeChange={volume => this.speech?.setVolume(volume)}
        >
            <div className='reader-stage'>
                <div className='reader-view zsxq-reader-view' ref={this.scrollRef}>
                    {this.renderBody()}
                </div>
            </div>
        </BookReader>
    }
}
