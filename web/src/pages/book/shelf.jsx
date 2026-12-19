import BookOutlined from '@ant-design/icons/BookOutlined';
import CloudUploadOutlined from '@ant-design/icons/CloudUploadOutlined';
import DownloadOutlined from '@ant-design/icons/DownloadOutlined';
import EllipsisOutlined from '@ant-design/icons/EllipsisOutlined';
import InboxOutlined from '@ant-design/icons/InboxOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import StarFilled from '@ant-design/icons/StarFilled';
import {
    Button,
    Dropdown,
    Empty,
    Input,
    Modal,
    Pagination,
    Progress,
    Segmented,
    Select,
    Space,
    Tooltip,
    Upload,
    message,
} from 'antd'
import React from 'react'
import {HttpClient, Page, PermUtils, UrlUtils, getModalApi, history} from '@jiangood/open-admin'
import {coverSrc} from './cover'
import {downloadBook} from './download'
import './book.css'

export const pageMeta = {title: '书架'}

const PAGE_SIZE = 24

const STATUS = {
    unread: {label: '待读', tone: 'unread'},
    reading: {label: '阅读中', tone: 'reading'},
    read: {label: '已读', tone: 'read'},
}

const ORDER_OPTIONS = [
    {value: 'recent', label: '最近更新'},
    {value: 'lastRead', label: '最近阅读'},
    {value: 'title', label: '书名 A → Z'},
]

function clampProgress(v) {
    return Math.max(0, Math.min(100, Number(v) || 0))
}

function hasEditPerm() {
    return PermUtils.hasPermission('book:edit')
}

function BookCover({record, hasFile}) {
    const src = coverSrc(record.coverUrl)
    const [failed, setFailed] = React.useState(false)

    React.useEffect(() => {
        setFailed(false)
    }, [src])

    if (!src || failed) {
        return <div className='jt-book-cover jt-book-cover-placeholder' aria-label={`${record.title || '图书'}封面占位`}>
            {hasFile ? <BookOutlined/> : <CloudUploadOutlined/>}
        </div>
    }

    return <img
        className='jt-book-cover'
        src={src}
        alt={`${record.title || '图书'}封面`}
        loading='lazy'
        decoding='async'
        onError={() => setFailed(true)}
    />
}

/** 书架：封面卡片视图，支持按状态 / 分组 / 关键字筛选，卡片上直接续读或管理 */
export default class BookPage extends React.Component {

    state = {
        books: [],
        total: 0,
        page: 1,
        loading: true,
        firstLoad: true,
        keyword: '',
        status: null,
        order: 'recent',
        stats: {total: 0, unread: 0, reading: 0, read: 0},
        uploadTarget: null,
        uploadOpen: false,
        uploading: false,
        uploadPct: 0,
        uploadTotal: 0,
        uploadDone: 0,
        uploadCurrent: '',
    }

    loadSeq = 0
    searchTimer = null
    uploadQueue = []
    queueRunning = false

    componentDidMount() {
        this.loadStats()
        this.loadBooks()
    }

    componentWillUnmount() {
        clearTimeout(this.searchTimer)
    }

    loadStats = () => {
        HttpClient.get('book/stats')
            .then(rs => this.setState({stats: rs?.data || {total: 0, unread: 0, reading: 0, read: 0}}))
            .catch(() => {})
    }

    loadBooks = async () => {
        const seq = ++this.loadSeq
        const {page, keyword, status, order} = this.state
        const params = {page, size: PAGE_SIZE, order}
        const kw = keyword.trim()
        if (kw) params.keyword = kw
        if (status) params.status = status

        this.setState({loading: true})
        try {
            const rs = await HttpClient.post('book/page', null, params)
            if (seq !== this.loadSeq) return
            const data = rs?.data || {}
            const content = Array.isArray(data.content) ? data.content : []
            const totalElements = Number(data.totalElements) || 0
            // 删除 / 筛选后当前页可能越界，回落到最后一页
            if (!content.length && page > 1 && totalElements > 0) {
                this.setState({page: Math.max(1, Math.ceil(totalElements / PAGE_SIZE)), loading: false}, () => this.loadBooks())
                return
            }
            this.setState({
                books: content,
                total: totalElements,
                loading: false,
                firstLoad: false,
            })
        } catch (_) {
            if (seq !== this.loadSeq) return
            this.setState({loading: false, firstLoad: false})
        }
    }

    reload = () => {
        this.loadStats()
        return this.loadBooks()
    }

    resetAndLoad = (patch) => {
        this.setState({...patch, page: 1}, () => this.loadBooks())
    }

    onKeywordChange = (e) => {
        const keyword = e.target.value
        this.setState({keyword})
        clearTimeout(this.searchTimer)
        this.searchTimer = setTimeout(() => this.resetAndLoad({keyword}), 320)
    }

    onKeywordSearch = (keyword) => {
        clearTimeout(this.searchTimer)
        this.resetAndLoad({keyword})
    }

    onPageChange = (page) => {
        this.setState({page}, () => {
            this.loadBooks()
            window.scrollTo({top: 0, behavior: 'smooth'})
        })
    }

    hasFilters() {
        const {keyword, status} = this.state
        return !!(keyword.trim() || status)
    }

    clearFilters = () => {
        clearTimeout(this.searchTimer)
        this.setState({keyword: '', status: null, page: 1}, () => this.loadBooks())
    }

    markStatus = async (record, status) => {
        await HttpClient.post('book/update', {id: record.id, status})
        message.success(status === 'read' ? '已标记为已读' : '已标记为待读')
        this.reload()
    }

    confirmDelete = (record) => {
        getModalApi().confirm({
            title: '删除书籍',
            content: `确定删除《${record.title || '未命名'}》？文件也会一并删除，操作不可恢复。`,
            okText: '删除',
            okButtonProps: {danger: true},
            cancelText: '取消',
            onOk: async () => {
                await HttpClient.post('book/delete', {id: record.id}, null)
                message.success('已删除')
                const {books, page} = this.state
                const nextPage = books.length === 1 && page > 1 ? page - 1 : page
                this.setState({page: nextPage}, () => this.reload())
            },
        })
    }

    openReader = (record) => {
        if (!record.r2Key) {
            this.openUpload(record)
            return
        }
        if (String(record.format || '').toLowerCase() === 'pdf') {
            history.push(`/book/pdf/${record.id}`)
            return
        }
        history.push(`/book/read/${record.id}`)
    }

    /** 打开发送书籍弹窗：传 record 为更换某本书的文件，不传则为直接上传到书架 */
    openUpload = (record) => {
        this.setState({
            uploadTarget: record || null,
            uploadOpen: true,
            uploading: false,
            uploadPct: 0,
            uploadTotal: 0,
            uploadDone: 0,
            uploadCurrent: '',
        })
    }

    closeUpload = () => {
        if (this.state.uploading) return
        this.setState({
            uploadOpen: false,
            uploadTarget: null,
            uploadPct: 0,
            uploadTotal: 0,
            uploadDone: 0,
            uploadCurrent: '',
        })
    }

    /** EPUB / PDF 走独立上传接口（直接写对象存储，避免临时文件被清理），XHR 上报进度；多文件按队列顺序上传 */
    uploadEpub = ({file, onSuccess, onError}) => {
        const name = String(file?.name || '').toLowerCase()
        if (!name.endsWith('.epub') && !name.endsWith('.pdf')) {
            message.error('仅支持 EPUB 或 PDF 文件')
            onError?.(new Error('仅支持 EPUB 或 PDF 文件'))
            return
        }
        this.uploadQueue.push({file, onSuccess, onError, bookId: this.state.uploadTarget?.id})
        this.setState(prev => ({uploadTotal: prev.uploadTotal + 1}))
        this.drainUploadQueue()
    }

    drainUploadQueue = async () => {
        if (this.queueRunning) return
        this.queueRunning = true
        this.setState({uploading: true})

        let ok = 0
        let failed = 0
        let firstError = ''

        while (this.uploadQueue.length) {
            const item = this.uploadQueue.shift()
            this.setState({uploadPct: 0, uploadCurrent: item.file.name})
            try {
                await this.uploadOne(item.file, item.bookId, pct => this.setState({uploadPct: pct}))
                ok++
                item.onSuccess?.({})
            } catch (e) {
                failed++
                if (!firstError) firstError = e?.message || '上传失败'
                item.onError?.(e)
            }
            this.setState(prev => ({uploadDone: prev.uploadDone + 1}))
        }

        this.queueRunning = false
        const target = this.state.uploadTarget
        this.setState({uploading: false, uploadPct: 0, uploadCurrent: ''})

        if (ok) {
            message.success(target
                ? '书籍已上传，可以开始阅读'
                : (ok === 1 ? '已上传 1 本书' : `已上传 ${ok} 本书`))
            this.setState({uploadOpen: false, uploadTarget: null, uploadTotal: 0, uploadDone: 0})
            this.reload()
        }
        if (failed) {
            message.error(failed === 1 ? `上传失败：${firstError}` : `${failed} 个文件上传失败：${firstError}`)
            if (!ok) this.setState({uploadTotal: 0, uploadDone: 0, uploadPct: 0})
        }
    }

    uploadOne = (file, bookId, onProgress) => new Promise((resolve, reject) => {
        const form = new FormData()
        form.append('file', file)
        if (bookId) form.append('bookId', bookId)

        const xhr = new XMLHttpRequest()
        xhr.open('POST', UrlUtils.contextPath('/book/upload'))
        xhr.withCredentials = true
        xhr.upload.onprogress = e => {
            if (e.lengthComputable) {
                onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)))
            }
        }
        xhr.onload = () => {
            let body = null
            try {
                body = JSON.parse(xhr.responseText)
            } catch {
                /* 非 JSON 响应 */
            }
            if (xhr.status >= 200 && xhr.status < 300 && body?.success) {
                resolve(body)
            } else {
                reject(new Error(body?.message || `上传失败（HTTP ${xhr.status}）`))
            }
        }
        xhr.onerror = () => reject(new Error('上传失败：网络异常'))
        xhr.onabort = () => reject(new Error('上传已取消'))
        xhr.send(form)
    })

    buildCardMenu(record) {
        const hasFile = !!record.r2Key
        const canEdit = hasEditPerm()
        const items = [
            {
                key: 'read',
                icon: hasFile ? <BookOutlined/> : <CloudUploadOutlined/>,
                label: hasFile ? '阅读' : '上传电子书',
            },
        ]
        if (canEdit) {
            items.push({key: 'upload', icon: <InboxOutlined/>, label: hasFile ? '更换书籍文件' : '上传书籍文件'})
        }
        if (hasFile) {
            items.push({key: 'download', icon: <DownloadOutlined/>, label: '下载文件'})
        }
        if (canEdit) {
            items.push(
                {type: 'divider'},
                {
                    key: 'status',
                    label: record.status === 'read' ? '标记为待读' : '标记为已读',
                },
                {type: 'divider'},
                {key: 'delete', label: '删除', danger: true},
            )
        }
        return items
    }

    onCardMenu = (record, key) => {
        switch (key) {
            case 'read':
                this.openReader(record)
                break
            case 'upload':
                this.openUpload(record)
                break
            case 'download':
                downloadBook(record)
                break
            case 'status':
                this.markStatus(record, record.status === 'read' ? 'unread' : 'read')
                break
            case 'delete':
                this.confirmDelete(record)
                break
            default:
                break
        }
    }

    renderCard(record) {
        const status = STATUS[record.status] ? record.status : 'unread'
        const statusMeta = STATUS[status]
        const readable = !!record.r2Key
        const pct = status === 'read' ? 100 : clampProgress(record.progress)
        const canEdit = hasEditPerm()
        const subtitle = record.author || record.publisher || (record.format ? String(record.format).toUpperCase() : '')

        return <article
            key={record.id}
            className='jt-book-card'
            onClick={() => this.openReader(record)}
            title={readable ? '打开阅读' : '上传 EPUB / PDF 后可阅读'}
        >
            <div className='jt-book-cover-wrap'>
                <BookCover record={record} hasFile={readable}/>
                <span className={`jt-book-status jt-book-status-${statusMeta.tone}`}>{statusMeta.label}</span>
                <div className='jt-book-hover'>
                    <span className='jt-book-hover-read'>{readable
                        ? (status === 'reading' ? '继续阅读' : status === 'read' ? '再读一次' : '开始阅读')
                        : '上传电子书'}</span>
                    {(canEdit || readable) && <Dropdown
                        trigger={['click']}
                        placement='bottomRight'
                        menu={{
                            items: this.buildCardMenu(record),
                            onClick: ({key, domEvent}) => {
                                domEvent?.stopPropagation()
                                this.onCardMenu(record, key)
                            },
                        }}
                    >
                        <button
                            type='button'
                            className='jt-book-more'
                            aria-label='更多操作'
                            onClick={e => e.stopPropagation()}
                        >
                            <EllipsisOutlined/>
                        </button>
                    </Dropdown>}
                </div>
                {pct > 0 && <div className={`jt-book-progress ${status === 'read' ? 'is-done' : ''}`}>
                    <span style={{width: `${pct}%`}}/>
                </div>}
            </div>

            <div className='jt-book-info'>
                <div className='jt-book-title' title={record.title || '未命名'}>{record.title || '未命名'}</div>
                <div className='jt-book-subtitle' title={subtitle}>{subtitle || <span className='jt-book-muted'>未填写作者</span>}</div>
                <div className='jt-book-meta'>
                    <span className='jt-book-meta-left'>
                        {record.rating
                            ? <span className='jt-book-rating'><StarFilled/> {record.rating}</span>
                            : null}
                        {record.category
                            ? <span className='jt-book-category'>{record.category}</span>
                            : null}
                    </span>
                    {pct > 0 && <span className='jt-book-percent'>{status === 'read' ? '读完' : `${pct}%`}</span>}
                </div>
            </div>
        </article>
    }

    renderToolbar() {
        const {status, keyword, order, stats, loading} = this.state
        const statusOptions = [
            {value: 'all', label: `全部 ${stats.total || 0}`},
            {value: 'unread', label: `待读 ${stats.unread || 0}`},
            {value: 'reading', label: `阅读中 ${stats.reading || 0}`},
            {value: 'read', label: `已读 ${stats.read || 0}`},
        ]

        return <div className='jt-book-toolbar'>
            <Segmented
                className='jt-book-status-filter'
                value={status || 'all'}
                options={statusOptions}
                onChange={v => this.resetAndLoad({status: v === 'all' ? null : v})}
            />
            <div className='jt-book-filters'>
                <Input
                    className='jt-book-search'
                    allowClear
                    value={keyword}
                    prefix={<SearchOutlined/>}
                    placeholder='搜索书名'
                    onChange={this.onKeywordChange}
                    onPressEnter={() => this.onKeywordSearch(this.state.keyword)}
                />
                <Select
                    className='jt-book-select'
                    value={order}
                    options={ORDER_OPTIONS}
                    onChange={v => this.resetAndLoad({order: v})}
                />
                <Tooltip title='刷新书架'>
                    <Button icon={<ReloadOutlined/>} loading={loading} onClick={this.reload} aria-label='刷新书架'/>
                </Tooltip>
            </div>
        </div>
    }

    renderGrid() {
        const {books, loading, firstLoad} = this.state
        if (firstLoad && loading) {
            return <div className='jt-book-grid' aria-busy='true'>
                {Array.from({length: 12}).map((_, i) => <div className='jt-book-skeleton' key={i}>
                    <div className='jt-book-skeleton-cover'/>
                    <div className='jt-book-skeleton-line' style={{width: '82%'}}/>
                    <div className='jt-book-skeleton-line' style={{width: '55%'}}/>
                </div>)}
            </div>
        }

        if (!books.length) {
            const filtered = this.hasFilters()
            const canEdit = hasEditPerm()
            return <div className='jt-book-empty'>
                <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={filtered ? '没有符合条件的书' : '书架还是空的，上传 EPUB 或 PDF 开始阅读吧'}
                >
                    {filtered
                        ? <Button onClick={this.clearFilters}>清除筛选</Button>
                        : canEdit ? <Button type='primary' icon={<CloudUploadOutlined/>}
                                            onClick={() => this.openUpload()}>上传电子书</Button> : null}
                </Empty>
            </div>
        }

        return <div className={`jt-book-grid ${loading ? 'is-loading' : ''}`} aria-busy={loading}>
            {books.map(record => this.renderCard(record))}
        </div>
    }

    render() {
        const {total, page, loading, uploadOpen, uploadTarget, uploading, uploadPct,
            uploadTotal, uploadDone, uploadCurrent} = this.state
        const start = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1
        const end = Math.min(page * PAGE_SIZE, total)
        const overallPct = uploadTotal > 0
            ? Math.min(100, Math.round(((uploadDone + uploadPct / 100) / uploadTotal) * 100))
            : uploadPct
        const uploadTitle = uploadTarget
            ? `上传书籍 · ${uploadTarget.title || '未命名'}`
            : '上传书籍到书架'

        return <Page>
            <div className='jt-book-shelf'>
                <header className='jt-book-head'>
                    <div className='jt-book-heading'>
                        <h1>书架</h1>
                    </div>
                    {hasEditPerm() && <Space>
                        <Button type='primary' icon={<CloudUploadOutlined/>}
                                onClick={() => this.openUpload()}>上传电子书</Button>
                    </Space>}
                </header>

                {this.renderToolbar()}
                {this.renderGrid()}

                {total > PAGE_SIZE && <div className='jt-book-pagination'>
                    <Pagination
                        current={page}
                        pageSize={PAGE_SIZE}
                        total={total}
                        showSizeChanger={false}
                        showTotal={() => `第 ${start}–${end} 本，共 ${total} 本`}
                        onChange={this.onPageChange}
                    />
                </div>}
            </div>

            <Modal open={uploadOpen} title={uploadTitle}
                   footer={null} mask={{closable: !uploading}} closable={!uploading}
                   onCancel={this.closeUpload} destroyOnHidden>
                <Upload.Dragger accept='.epub,.pdf' multiple={!uploadTarget} showUploadList={false} disabled={uploading}
                                customRequest={this.uploadEpub}>
                    <p className='ant-upload-drag-icon'><InboxOutlined/></p>
                    <p className='ant-upload-text'>
                        {uploadTarget ? '点击或拖拽 EPUB / PDF 文件到此处' : '点击或拖拽 EPUB / PDF 文件到此处，可一次选择多个'}
                    </p>
                    <p className='ant-upload-hint'>
                        {uploadTarget
                            ? '支持 .epub / .pdf；同名文件将覆盖当前书籍并重置阅读位置，改名上传会移除旧文件'
                            : '支持 .epub / .pdf；书名取自文件名，文件直接写入百度网盘「书籍」目录；同名文件会被拒绝'}
                    </p>
                </Upload.Dragger>
                {uploading && <>
                    <Progress percent={overallPct} size='small' style={{marginTop: 16}}/>
                    <div style={{
                        marginTop: 6,
                        fontSize: 12,
                        color: 'var(--oa-color-text-secondary, #888)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                    }}>
                        {uploadTotal > 1 ? `正在上传 ${Math.min(uploadDone + 1, uploadTotal)}/${uploadTotal}：` : '正在上传：'}
                        {uploadCurrent}
                    </div>
                </>}
            </Modal>

        </Page>
    }
}
