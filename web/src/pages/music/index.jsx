import ClearOutlined from '@ant-design/icons/ClearOutlined'
import CloudUploadOutlined from '@ant-design/icons/CloudUploadOutlined'
import CustomerServiceOutlined from '@ant-design/icons/CustomerServiceOutlined'
import DeleteOutlined from '@ant-design/icons/DeleteOutlined'
import DownloadOutlined from '@ant-design/icons/DownloadOutlined'
import EllipsisOutlined from '@ant-design/icons/EllipsisOutlined'
import FileTextOutlined from '@ant-design/icons/FileTextOutlined'
import HddOutlined from '@ant-design/icons/HddOutlined'
import InboxOutlined from '@ant-design/icons/InboxOutlined'
import ReloadOutlined from '@ant-design/icons/ReloadOutlined'
import SearchOutlined from '@ant-design/icons/SearchOutlined'
import TagsOutlined from '@ant-design/icons/TagsOutlined'
import {
    Button,
    Dropdown,
    Empty,
    Input,
    Modal,
    Progress,
    Select,
    Space,
    Table,
    Tag,
    Tooltip,
    Typography,
    Upload,
    message,
} from 'antd'
import React from 'react'
import {HttpClient, Page, PermUtils, getModalApi} from '@jiangood/open-admin'
import {downloadMusic} from './download'
import {uploadAudioFile} from './upload'
import './music.css'

export const pageMeta = {title: '音乐'}

const PAGE_SIZE = 50
const ACCEPT = '.mp3,.flac,.wav,.m4a,.aac,.ogg,.opus,.wma,.ape,.aif,.aiff,audio/*'
const AUDIO_EXT_RE = /\.(mp3|flac|wav|m4a|aac|ogg|opus|wma|ape|aif|aiff)$/i
const SUPPORTED_FORMATS = ['MP3', 'FLAC', 'WAV', 'M4A', 'AAC', 'OGG', 'OPUS', 'WMA', 'APE', 'AIFF']

const ORDER_OPTIONS = [
    {value: 'recent', label: '最近更新'},
    {value: 'title', label: '歌名 A → Z'},
    {value: 'artist', label: '歌手 A → Z'},
    {value: 'created', label: '最近上传'},
]

function hasEditPerm() {
    return PermUtils.hasPermission('music:edit')
}

function formatDuration(seconds) {
    const total = Number(seconds)
    if (!Number.isFinite(total) || total <= 0) return '—'
    const s = Math.round(total)
    const m = Math.floor(s / 60)
    return `${m}:${String(s % 60).padStart(2, '0')}`
}

function formatSize(bytes) {
    const value = Number(bytes)
    if (!Number.isFinite(value) || value <= 0) return '—'
    if (value < 1024) return `${value} B`
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
    return `${(value / 1024 / 1024).toFixed(1)} MB`
}

/** 音乐管理：Web 端负责管理、上传（大文件分片直传）和下载，播放仅在原生客户端同步下载后进行。 */
export default class MusicPage extends React.Component {
    state = {
        tracks: [],
        total: 0,
        page: 1,
        loading: true,
        firstLoad: true,
        keyword: '',
        order: 'recent',
        stats: {total: 0, size: 0},
        uploadOpen: false,
        uploadTarget: null,
        uploading: false,
        uploadPct: 0,
        uploadTotal: 0,
        uploadDone: 0,
        uploadCurrent: '',
        autoLrcRunning: false,
        autoMetaRunning: false,
    }

    loadSeq = 0
    searchTimer = null
    uploadQueue = []
    queueRunning = false
    lrcInputRef = React.createRef()
    batchLrcInputRef = React.createRef()
    lrcTarget = null

    componentDidMount() {
        this.loadStats()
        this.loadTracks()
    }

    componentWillUnmount() {
        clearTimeout(this.searchTimer)
    }

    loadStats = () => {
        HttpClient.get('music/stats')
            .then(rs => this.setState({stats: rs?.data || {total: 0, size: 0}}))
            .catch(() => {})
    }

    loadTracks = async () => {
        const seq = ++this.loadSeq
        const {page, keyword, order} = this.state
        const params = {page, size: PAGE_SIZE, order}
        const kw = keyword.trim()
        if (kw) params.keyword = kw
        this.setState({loading: true})
        try {
            const rs = await HttpClient.post('music/page', null, params)
            if (seq !== this.loadSeq) return
            const data = rs?.data || {}
            const content = Array.isArray(data.content) ? data.content : []
            const totalElements = Number(data.totalElements) || 0
            if (!content.length && page > 1 && totalElements > 0) {
                this.setState({page: Math.max(1, Math.ceil(totalElements / PAGE_SIZE)), loading: false}, () => this.loadTracks())
                return
            }
            this.setState({
                tracks: content,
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
        return this.loadTracks()
    }

    resetAndLoad = (patch) => {
        this.setState({...patch, page: 1}, () => this.loadTracks())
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

    confirmDelete = (record) => {
        getModalApi().confirm({
            title: '删除音乐',
            content: `确定删除《${record.title || record.filename || '未命名'}》？音频文件也会一并删除，客户端已同步的本地缓存需重新同步。操作不可恢复。`,
            okText: '删除',
            okButtonProps: {danger: true},
            cancelText: '取消',
            onOk: async () => {
                await HttpClient.post('music/delete', {id: record.id}, null)
                message.success('已删除')
                const {tracks, page} = this.state
                const nextPage = tracks.length === 1 && page > 1 ? page - 1 : page
                this.setState({page: nextPage}, () => this.reload())
            },
        })
    }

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

    uploadAudio = ({file, onSuccess, onError}) => {
        const name = String(file?.name || '')
        if (!AUDIO_EXT_RE.test(name)) {
            message.error('仅支持常见音频格式（MP3/FLAC/WAV/M4A/AAC/OGG/OPUS/WMA/APE/AIFF）')
            onError?.(new Error('不支持的音频格式'))
            return
        }
        this.uploadQueue.push({file, onSuccess, onError, targetId: this.state.uploadTarget?.id})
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
                const uploadResult = await uploadAudioFile(
                    item.file,
                    pct => this.setState({uploadPct: pct}),
                    item.targetId,
                )
                const imported = uploadResult && typeof uploadResult === 'object' && uploadResult.imported
                if (!imported) {
                    const objectName = typeof uploadResult === 'string'
                        ? uploadResult
                        : uploadResult?.objectName
                    const payload = {objectName, filename: item.file.name}
                    if (item.targetId) payload.id = item.targetId
                    await HttpClient.post('music/import', payload, null)
                }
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
                ? '音频已更换'
                : (ok === 1 ? '已上传 1 首音乐' : `已上传 ${ok} 首音乐`))
            this.setState({uploadOpen: false, uploadTarget: null, uploadTotal: 0, uploadDone: 0})
            this.reload()
        }
        if (failed) {
            message.error(failed === 1 ? `上传失败：${firstError}` : `${failed} 个文件上传失败：${firstError}`)
            if (!ok) this.setState({uploadTotal: 0, uploadDone: 0, uploadPct: 0})
        }
    }

    buildRowMenu(record) {
        const canEdit = hasEditPerm()
        if (!canEdit) return []
        return [
            {key: 'replace', icon: <CloudUploadOutlined/>, label: '更换音频文件'},
            {key: 'lrc', icon: <FileTextOutlined/>, label: record.hasLrc ? '更换歌词' : '上传歌词'},
            {key: 'lrc-auto', icon: <SearchOutlined/>, label: record.hasLrc ? '自动重新搜索歌词' : '自动搜索歌词'},
            {key: 'meta-auto', icon: <TagsOutlined/>, label: '自动编辑元数据'},
            ...(record.hasLrc ? [{key: 'lrc-delete', icon: <DeleteOutlined/>, label: '删除歌词'}] : []),
            {type: 'divider'},
            {key: 'delete', icon: <DeleteOutlined/>, label: '删除', danger: true},
        ]
    }

    onRowMenu = (record, key) => {
        if (key === 'replace') this.openUpload(record)
        else if (key === 'lrc') {
            this.lrcTarget = record
            this.lrcInputRef.current?.click()
        } else if (key === 'lrc-auto') this.runAutoLyrics(record)
        else if (key === 'meta-auto') this.runAutoMetadata(record)
        else if (key === 'lrc-delete') this.confirmDeleteLrc(record)
        else if (key === 'delete') this.confirmDelete(record)
    }

    showAutoFailures = (label, data) => {
        const failed = (Array.isArray(data.results) ? data.results : []).filter(item => !item.ok)
        if (!failed.length) return
        Modal.warning({
            title: `${label}完成：成功 ${data.success || 0} 首，失败 ${failed.length} 首`,
            width: 560,
            content: <div style={{maxHeight: 280, overflow: 'auto'}}>
                {failed.slice(0, 100).map(item => <div key={item.id} style={{marginBottom: 4}}>
                    {item.artist ? `${item.artist} - ` : ''}{item.title || item.id}：{item.message || '处理失败'}
                </div>)}
                {failed.length > 100 ? <div>……其余 {failed.length - 100} 首未列出</div> : null}
            </div>,
        })
    }

    runAutoLyrics = async (record) => {
        if (this.state.autoLrcRunning || this.state.autoMetaRunning) return
        const target = record || null
        const payload = target ? {id: target.id, overwrite: true} : {overwrite: false}
        this.setState({autoLrcRunning: true})
        try {
            const rs = await HttpClient.post('music/lrc/auto', payload, null, {autoShowErrorMessage: false})
            const data = rs?.data || {}
            const failed = (Array.isArray(data.results) ? data.results : []).filter(item => !item.ok)
            if (failed.length) {
                this.showAutoFailures('自动搜索歌词', data)
            } else if (target) {
                message.success(target.hasLrc ? '歌词已重新搜索并更新' : '已自动搜索并保存歌词')
            } else if (data.skipped && !data.success) {
                message.info(`全部 ${data.skipped} 首歌曲已有歌词，无需匹配`)
            } else {
                message.success(`自动匹配歌词完成：成功 ${data.success || 0} 首${data.skipped ? `，跳过已有歌词 ${data.skipped} 首` : ''}`)
            }
            this.reload()
        } catch (err) {
            message.error(err?.message || '自动搜索歌词失败')
        } finally {
            this.setState({autoLrcRunning: false})
        }
    }

    runAutoMetadata = (record) => {
        if (this.state.autoLrcRunning || this.state.autoMetaRunning) return
        const target = record || null
        getModalApi().confirm({
            title: target ? '自动编辑元数据' : '批量自动编辑元数据',
            content: target
                ? `将在线匹配《${target.title || target.filename || '未命名'}》的歌名、歌手、专辑与歌词，并重写音频文件标签后上传回网盘，是否继续？`
                : '将逐首在线匹配曲目信息并重写音频标签、上传回网盘，已有元数据的曲目会跳过；歌曲较多或文件较大时耗时较长，是否继续？',
            okText: '开始',
            cancelText: '取消',
            onOk: async () => {
                this.setState({autoMetaRunning: true})
                try {
                    const payload = target ? {id: target.id, overwrite: true} : {overwrite: false}
                    const rs = await HttpClient.post('music/metadata/auto', payload, null, {autoShowErrorMessage: false})
                    const data = rs?.data || {}
                    const failed = (Array.isArray(data.results) ? data.results : []).filter(item => !item.ok)
                    if (failed.length) {
                        this.showAutoFailures('自动编辑元数据', data)
                    } else if (target) {
                        message.success('已自动编辑并写入音乐元数据')
                    } else if (data.skipped && !data.success) {
                        message.info(`全部 ${data.skipped} 首歌曲已有元数据，无需编辑`)
                    } else {
                        message.success(`自动编辑元数据完成：成功 ${data.success || 0} 首${data.skipped ? `，跳过已有元数据 ${data.skipped} 首` : ''}`)
                    }
                    this.reload()
                } catch (err) {
                    message.error(err?.message || '自动编辑元数据失败')
                } finally {
                    this.setState({autoMetaRunning: false})
                }
            },
        })
    }

    confirmDeleteLrc = (record) => {
        getModalApi().confirm({
            title: '删除歌词',
            content: `确定删除《${record.title || record.filename || '未命名'}》的歌词吗？`,
            okText: '删除',
            okButtonProps: {danger: true},
            cancelText: '取消',
            onOk: async () => {
                await HttpClient.post('music/lrc/delete', {id: record.id}, null)
                message.success('歌词已删除')
                this.reload()
            },
        })
    }

    handleLrcSelected = async (e) => {
        const file = e.target.files?.[0]
        const target = this.lrcTarget
        this.lrcTarget = null
        e.target.value = ''
        if (!file || !target) return
        if (!/\.lrc$/i.test(file.name)) {
            message.error('仅支持 .lrc 歌词文件')
            return
        }
        const form = new FormData()
        form.append('id', target.id)
        form.append('file', file)
        try {
            await HttpClient.post('music/lrc/upload', form, null, {autoShowErrorMessage: false})
            message.success('歌词已上传')
            this.reload()
        } catch (err) {
            message.error(err?.message || '歌词上传失败')
        }
    }

    handleBatchLrcSelected = async (e) => {
        const files = Array.from(e.target.files || [])
        e.target.value = ''
        if (!files.length) return
        const form = new FormData()
        files.forEach(file => form.append('files', file))
        try {
            const rs = await HttpClient.post('music/lrc/batch-upload', form, null, {autoShowErrorMessage: false})
            const data = rs?.data || {}
            const failed = Array.isArray(data.failed) ? data.failed : []
            if (failed.length) {
                Modal.warning({
                    title: `部分歌词未上传（成功 ${data.success || 0} 个，失败 ${failed.length} 个）`,
                    width: 520,
                    content: <div style={{maxHeight: 280, overflow: 'auto'}}>
                        {failed.map((item, index) => <div key={index} style={{marginBottom: 4}}>
                            {item.filename}：{item.message}
                        </div>)}
                    </div>,
                })
            } else {
                message.success(`已上传 ${data.success || files.length} 个歌词`)
            }
            this.reload()
        } catch (err) {
            message.error(err?.message || '批量上传歌词失败')
        }
    }

    renderEmpty() {
        const {keyword, loading} = this.state
        const canEdit = hasEditPerm()
        const kw = keyword.trim()
        if (kw) {
            return <Empty
                className='jt-music-empty'
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={<div>
                    <div className='jt-music-empty-title'>没有找到匹配「{kw}」的音乐</div>
                    <div className='jt-music-empty-hint'>试试更换关键词，或清除搜索查看全部曲目</div>
                </div>}
            >
                <Button icon={<ClearOutlined/>} disabled={loading} onClick={() => this.onKeywordSearch('')}>
                    清除搜索
                </Button>
            </Empty>
        }
        return <Empty
            className='jt-music-empty'
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={<div>
                <div className='jt-music-empty-title'>音乐库还是空的</div>
                <div className='jt-music-empty-hint'>
                    {canEdit ? '上传音频文件后，即可在 Windows / Android 客户端同步下载播放' : '暂无音乐，请等待管理员上传音频文件'}
                </div>
            </div>}
        >
            {canEdit ? <Button type='primary' icon={<CloudUploadOutlined/>} onClick={() => this.openUpload()}>
                上传音乐
            </Button> : null}
        </Empty>
    }

    renderSkeleton() {
        return <div className='jt-music-skeleton' role='status' aria-label='正在加载音乐列表'>
            {[0, 1, 2, 3, 4, 5].map(i => <div className='jt-music-skeleton-row' key={i}>
                <div className='jt-music-skeleton-badge'/>
                <div className='jt-music-skeleton-main'>
                    <div className='jt-music-skeleton-line is-title'/>
                    <div className='jt-music-skeleton-line is-sub'/>
                </div>
                <div className='jt-music-skeleton-line is-meta'/>
                <div className='jt-music-skeleton-line is-short'/>
            </div>)}
        </div>
    }

    renderToolbar() {
        const {keyword, order, total, loading} = this.state
        return <div className='jt-music-toolbar'>
            <div className='jt-music-toolbar-left'>
                <Input
                    className='jt-music-search'
                    allowClear
                    value={keyword}
                    prefix={<SearchOutlined aria-hidden='true'/>}
                    placeholder='搜索歌名 / 歌手 / 专辑'
                    aria-label='搜索音乐'
                    onChange={this.onKeywordChange}
                    onPressEnter={() => this.onKeywordSearch(this.state.keyword)}
                />
                <Select
                    className='jt-music-select'
                    value={order}
                    options={ORDER_OPTIONS}
                    aria-label='排序方式'
                    onChange={v => this.resetAndLoad({order: v})}
                />
                <Tooltip title='刷新列表'>
                    <Button icon={<ReloadOutlined/>} loading={loading} onClick={this.reload} aria-label='刷新列表'/>
                </Tooltip>
            </div>
            <Typography.Text type='secondary' className='jt-music-stats'>
                {keyword.trim() ? `筛选出 ${total} 首` : `共 ${total} 首`}
            </Typography.Text>
        </div>
    }

    render() {
        const {
            tracks, total, page, loading, firstLoad, stats, keyword,
            uploadOpen, uploadTarget, uploading, uploadPct, uploadTotal, uploadDone, uploadCurrent,
            autoLrcRunning, autoMetaRunning,
        } = this.state
        const canEdit = hasEditPerm()
        const columns = [
            {
                title: '歌名',
                dataIndex: 'title',
                key: 'title',
                render: (_, record) => <div className='jt-music-title-cell'>
                    <div className={`jt-music-badge${record.r2Key ? '' : ' is-missing'}`} aria-hidden='true'>
                        <CustomerServiceOutlined/>
                    </div>
                    <div className='jt-music-title-main'>
                        <div className='jt-music-title' title={record.title || '未命名音乐'}>
                            {record.title || '未命名音乐'}
                            {record.hasLrc ? <Tag color='green' style={{marginLeft: 6, verticalAlign: 'middle'}}>LRC</Tag> : null}
                        </div>
                        {record.filename
                            ? <div className='jt-music-filename' title={record.filename}>{record.filename}</div>
                            : null}
                    </div>
                </div>,
            },
            {
                title: '歌手',
                dataIndex: 'artist',
                key: 'artist',
                width: 150,
                render: v => v || <span className='jt-music-muted'>—</span>,
            },
            {
                title: '专辑',
                dataIndex: 'album',
                key: 'album',
                width: 150,
                render: v => v || <span className='jt-music-muted'>—</span>,
            },
            {
                title: '时长',
                dataIndex: 'duration',
                key: 'duration',
                width: 76,
                render: v => <span className='jt-music-duration'>{formatDuration(v)}</span>,
            },
            {
                title: '格式',
                dataIndex: 'format',
                key: 'format',
                width: 80,
                render: v => <span className='jt-music-format'>{v ? String(v).toUpperCase() : '—'}</span>,
            },
            {
                title: '大小',
                dataIndex: 'size',
                key: 'size',
                width: 92,
                render: v => <span className='jt-music-size'>{formatSize(v)}</span>,
            },
            {
                title: '状态',
                key: 'status',
                width: 92,
                render: (_, record) => <span className={`jt-music-status ${record.r2Key ? 'is-ready' : 'is-missing'}`}>
                    {record.r2Key ? '可下载' : '待上传'}
                </span>,
            },
            {
                title: '操作',
                key: 'actions',
                width: 140,
                fixed: 'right',
                render: (_, record) => <div className='jt-music-actions'>
                    <Button
                        size='small'
                        type='link'
                        className='jt-music-download'
                        icon={<DownloadOutlined/>}
                        disabled={!record.r2Key}
                        onClick={() => downloadMusic(record)}
                    >
                        下载
                    </Button>
                    {canEdit ? <Dropdown
                        trigger={['click']}
                        menu={{items: this.buildRowMenu(record), onClick: ({key}) => this.onRowMenu(record, key)}}
                    >
                        <Button size='small' type='text' icon={<EllipsisOutlined/>} aria-label={`更多操作：${record.title || record.filename || '未命名音乐'}`}/>
                    </Dropdown> : null}
                </div>,
            },
        ]
        const overallPct = uploadTotal > 0
            ? Math.min(100, Math.round(((uploadDone + uploadPct / 100) / uploadTotal) * 100))
            : uploadPct
        const uploadTitle = uploadTarget
            ? `更换音频文件 · ${uploadTarget.title || '未命名音乐'}`
            : '上传音乐'

        return <Page>
            <div className='jt-music-page'>
                <header className='jt-music-head'>
                    <div className='jt-music-heading'>
                        <h1>音乐</h1>
                        <div className='jt-music-desc'>曲库直接读取百度网盘「音乐」目录：可直接在网盘 App 增删文件；文件名建议「歌手 - 歌名.mp3」，同名 .lrc 自动配对歌词，也可自动搜索歌词并回写音频标签元数据。</div>
                    </div>
                    {canEdit && <Space wrap>
                        <Button
                            icon={<SearchOutlined/>}
                            loading={autoLrcRunning}
                            disabled={autoMetaRunning}
                            onClick={() => this.runAutoLyrics()}
                        >
                            自动匹配歌词
                        </Button>
                        <Button
                            icon={<TagsOutlined/>}
                            loading={autoMetaRunning}
                            disabled={autoLrcRunning}
                            onClick={() => this.runAutoMetadata()}
                        >
                            自动编辑元数据
                        </Button>
                        <Button
                            icon={<FileTextOutlined/>}
                            disabled={autoLrcRunning || autoMetaRunning}
                            onClick={() => this.batchLrcInputRef.current?.click()}
                        >
                            批量上传歌词
                        </Button>
                        <Button type='primary' icon={<CloudUploadOutlined/>} disabled={autoLrcRunning || autoMetaRunning} onClick={() => this.openUpload()}>
                            上传音乐
                        </Button>
                    </Space>}
                </header>

                <div className='jt-music-overview'>
                    <div className='jt-music-stat'>
                        <div className='jt-music-stat-icon' aria-hidden='true'><CustomerServiceOutlined/></div>
                        <div className='jt-music-stat-body'>
                            <div className='jt-music-stat-label'>曲库曲目</div>
                            <div className='jt-music-stat-value'>{stats.total || 0}<span>首</span></div>
                        </div>
                    </div>
                    <div className='jt-music-stat is-storage'>
                        <div className='jt-music-stat-icon' aria-hidden='true'><HddOutlined/></div>
                        <div className='jt-music-stat-body'>
                            <div className='jt-music-stat-label'>存储占用</div>
                            <div className='jt-music-stat-value'>{formatSize(stats.size)}</div>
                        </div>
                    </div>
                </div>

                {this.renderToolbar()}

                {firstLoad && loading ? this.renderSkeleton() : (
                    <Table
                        rowKey='id'
                        size='middle'
                        className='jt-music-table'
                        loading={loading && !firstLoad}
                        columns={columns}
                        dataSource={tracks}
                        scroll={{x: 980}}
                        locale={{emptyText: this.renderEmpty()}}
                        pagination={total > PAGE_SIZE ? {
                            current: page,
                            pageSize: PAGE_SIZE,
                            total,
                            showSizeChanger: false,
                            showTotal: () => `共 ${total} 首`,
                            onChange: nextPage => this.setState({page: nextPage}, () => this.loadTracks()),
                        } : false}
                    />
                )}
            </div>

            <Modal
                open={uploadOpen}
                title={uploadTitle}
                footer={null}
                mask={{closable: !uploading}}
                closable={!uploading}
                onCancel={this.closeUpload}
                destroyOnHidden
            >
                <Upload.Dragger
                    className='jt-music-dragger'
                    accept={ACCEPT}
                    multiple={!uploadTarget}
                    showUploadList={false}
                    disabled={uploading}
                    customRequest={this.uploadAudio}
                >
                    <p className='ant-upload-drag-icon jt-music-drag-icon' aria-hidden='true'><InboxOutlined/></p>
                    <p className='ant-upload-text'>
                        {uploadTarget ? '点击或拖拽音频文件到此处' : '点击或拖拽音频文件到此处，可一次选择多个'}
                    </p>
                    <p className='ant-upload-hint'>
                        {uploadTarget ? '新文件会替换当前音频，歌名与歌手等信息保持不变' : '大文件自动走对象存储分片直传，上传后由客户端同步下载播放'}
                    </p>
                </Upload.Dragger>
                <div className='jt-music-format-hints' aria-label='支持的音频格式'>
                    {SUPPORTED_FORMATS.map(fmt => <span className='jt-music-format-chip' key={fmt}>{fmt}</span>)}
                </div>
                {uploading && <div className='jt-music-upload-panel' role='status' aria-live='polite'>
                    <div className='jt-music-upload-line'>
                        <span className='jt-music-upload-name' title={uploadCurrent}>{uploadCurrent}</span>
                        <span className='jt-music-upload-count'>
                            {uploadTotal > 1
                                ? `${Math.min(uploadDone + 1, uploadTotal)}/${uploadTotal} · ${overallPct}%`
                                : `${overallPct}%`}
                        </span>
                    </div>
                    <Progress percent={overallPct} size='small' showInfo={false}/>
                </div>}
            </Modal>

            <input
                ref={this.lrcInputRef}
                type='file'
                accept='.lrc,text/plain'
                style={{display: 'none'}}
                onChange={this.handleLrcSelected}
            />
            <input
                ref={this.batchLrcInputRef}
                type='file'
                accept='.lrc,text/plain'
                multiple
                style={{display: 'none'}}
                onChange={this.handleBatchLrcSelected}
            />
        </Page>
    }
}
