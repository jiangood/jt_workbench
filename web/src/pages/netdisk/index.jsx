import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined'
import CloudOutlined from '@ant-design/icons/CloudOutlined'
import DeleteOutlined from '@ant-design/icons/DeleteOutlined'
import DownloadOutlined from '@ant-design/icons/DownloadOutlined'
import EditOutlined from '@ant-design/icons/EditOutlined'
import EllipsisOutlined from '@ant-design/icons/EllipsisOutlined'
import FileOutlined from '@ant-design/icons/FileOutlined'
import FolderAddOutlined from '@ant-design/icons/FolderAddOutlined'
import FolderOutlined from '@ant-design/icons/FolderOutlined'
import ReloadOutlined from '@ant-design/icons/ReloadOutlined'
import UploadOutlined from '@ant-design/icons/UploadOutlined'
import {Breadcrumb, Button, Dropdown, Empty, Input, Modal, Space, Table, Tooltip, message} from 'antd'
import React from 'react'
import {HttpClient, Page, PermUtils, apiUrl} from '@jiangood/open-admin'

export const pageMeta = {title: '网盘'}

const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'ape'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'])
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'json', 'xml', 'csv', 'log', 'yml', 'yaml', 'ini', 'conf', 'py', 'js', 'ts', 'jsx', 'tsx', 'html', 'css', 'sh', 'bat', 'properties'])

function fileExt(name) {
    const value = String(name || '').trim()
    const idx = value.lastIndexOf('.')
    if (idx < 0 || idx === value.length - 1) return ''
    return value.slice(idx + 1).toLowerCase()
}

function fileKind(name) {
    const ext = fileExt(name)
    if (AUDIO_EXTS.has(ext)) return 'audio'
    if (VIDEO_EXTS.has(ext)) return 'video'
    if (IMAGE_EXTS.has(ext)) return 'image'
    if (ext === 'pdf') return 'pdf'
    if (TEXT_EXTS.has(ext)) return 'text'
    return 'file'
}

function formatSize(bytes) {
    const value = Number(bytes) || 0
    if (value < 1024) return `${value} B`
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatTime(item) {
    if (item?.updateTime) return item.updateTime
    if (!item?.mtime) return '—'
    try {
        return new Date(item.mtime).toLocaleString()
    } catch {
        return '—'
    }
}

export default class NetdiskPage extends React.Component {
    state = {
        dir: '',
        items: [],
        loading: false,
        uploading: false,
        nameModal: null,
        nameValue: '',
        deleting: null,
        previewItem: null,
    }

    loadSeq = 0
    fileInputRef = React.createRef()

    componentDidMount() {
        this.load()
    }

    get canEdit() {
        return PermUtils.hasPermission('netdisk:edit')
    }

    load = async () => {
        const seq = ++this.loadSeq
        const {dir} = this.state
        this.setState({loading: true})
        try {
            const rs = await HttpClient.get('netdisk/list', {dir})
            if (seq !== this.loadSeq) return
            this.setState({items: rs?.data || [], loading: false})
        } catch (e) {
            if (seq === this.loadSeq) {
                this.setState({items: [], loading: false})
                message.error(e?.message || '加载网盘目录失败')
            }
        }
    }

    enterDir = dir => {
        this.setState({dir}, () => this.load())
    }

    goUp = () => {
        const {dir} = this.state
        if (!dir) return
        const idx = dir.lastIndexOf('/')
        this.enterDir(idx < 0 ? '' : dir.slice(0, idx))
    }

    breadcrumbItems = () => {
        const {dir} = this.state
        const items = [{title: <a onClick={() => this.enterDir('')}>网盘</a>}]
        if (!dir) return items
        let acc = ''
        dir.split('/').filter(Boolean).forEach((segment, index) => {
            acc = acc ? `${acc}/${segment}` : segment
            const target = acc
            items.push({
                title: index === dir.split('/').filter(Boolean).length - 1
                    ? <span>{segment}</span>
                    : <a onClick={() => this.enterDir(target)}>{segment}</a>,
            })
        })
        return items
    }

    openNameModal = (type, item = null) => {
        if (!this.canEdit) return
        this.setState({
            nameModal: {type, item},
            nameValue: type === 'rename' ? item?.name || '' : '',
        })
    }

    submitNameModal = async () => {
        const {nameModal, nameValue, dir} = this.state
        const name = nameValue.trim()
        if (!nameModal) return
        if (!name) {
            message.warning('请输入名称')
            return
        }
        this.setState({nameModal: null})
        try {
            if (nameModal.type === 'mkdir') {
                await HttpClient.post('netdisk/mkdir', {dir, name})
                message.success('文件夹已创建')
            } else {
                await HttpClient.post('netdisk/rename', {path: nameModal.item.path, name})
                message.success('已重命名')
            }
            await this.load()
        } catch (e) {
            message.error(e?.message || '操作失败')
        }
    }

    confirmDelete = item => {
        if (!this.canEdit || !item) return
        Modal.confirm({
            title: item.isDir ? `删除文件夹「${item.name}」` : `删除文件「${item.name}」`,
            content: item.isDir ? '文件夹内的所有内容会一并删除，且无法恢复。' : '删除后无法恢复。',
            okText: '删除',
            okButtonProps: {danger: true},
            cancelText: '取消',
            onOk: async () => {
                try {
                    await HttpClient.post('netdisk/delete', {paths: [item.path]})
                    message.success('已删除')
                    this.setState(prev => ({items: prev.items.filter(row => row.path !== item.path)}))
                } catch (e) {
                    message.error(e?.message || '删除失败')
                }
            },
        })
    }

    fileUrl = (item, inline = false) => {
        if (!item?.path) return ''
        const base = apiUrl(`/netdisk/download?path=${encodeURIComponent(item.path)}`)
        return inline ? `${base}&inline=true` : base
    }

    downloadItem = item => {
        if (!item || item.isDir) return
        const link = document.createElement('a')
        link.href = this.fileUrl(item, false)
        link.rel = 'noreferrer'
        link.style.display = 'none'
        document.body.appendChild(link)
        link.click()
        link.remove()
    }

    openItem = item => {
        if (!item) return
        if (item.isDir) {
            this.enterDir(item.path)
            return
        }
        const kind = fileKind(item.name)
        if (kind === 'audio' || kind === 'video') {
            this.setState({previewItem: item})
            return
        }
        if (kind === 'image' || kind === 'pdf' || kind === 'text') {
            window.open(this.fileUrl(item, true), '_blank', 'noopener,noreferrer')
            return
        }
        // 其他类型默认下载
        this.downloadItem(item)
    }

    pickFiles = () => {
        if (!this.canEdit || this.state.uploading) return
        this.fileInputRef.current?.click()
    }

    uploadFiles = async event => {
        const files = Array.from(event.target.files || [])
        event.target.value = ''
        if (!files.length) return
        const {dir} = this.state
        this.setState({uploading: true})
        let ok = 0
        let failed = 0
        let firstError = ''
        for (let i = 0; i < files.length; i++) {
            const file = files[i]
            const key = 'netdisk-upload'
            message.loading({content: `正在上传 ${i + 1}/${files.length}：${file.name}`, key, duration: 0})
            let uploadId = null
            try {
                if (!file.size) throw new Error('不能上传空文件')
                const prepare = await HttpClient.post('netdisk/upload/prepare', {
                    dir,
                    filename: file.name,
                    size: file.size,
                }, null, {autoShowErrorMessage: false})
                const info = prepare?.data || {}
                uploadId = info.uploadId
                const chunkSize = Number(info.chunkSize) || 4 * 1024 * 1024
                const totalChunks = Number(info.totalChunks) || Math.max(1, Math.ceil(file.size / chunkSize))
                for (let index = 0; index < totalChunks; index++) {
                    const blob = file.slice(index * chunkSize, Math.min(file.size, (index + 1) * chunkSize))
                    const resp = await fetch(apiUrl(`/netdisk/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&index=${index}`), {
                        method: 'POST',
                        credentials: 'include',
                        headers: {'Content-Type': 'application/octet-stream'},
                        body: blob,
                    })
                    let body = null
                    try {
                        body = await resp.json()
                    } catch {
                        body = null
                    }
                    if (!resp.ok || !body?.success) throw new Error(body?.message || `分片上传失败（HTTP ${resp.status}）`)
                }
                await HttpClient.post('netdisk/upload/complete', {uploadId}, null, {autoShowErrorMessage: false})
                uploadId = null
                ok++
            } catch (e) {
                failed++
                if (!firstError) firstError = `${file.name}：${e?.message || '上传失败'}`
                if (uploadId) {
                    try {
                        await HttpClient.post('netdisk/upload/abort', {uploadId}, null, {autoShowErrorMessage: false})
                    } catch {
                        /* 忽略清理失败 */
                    }
                }
            }
        }
        message.destroy('netdisk-upload')
        this.setState({uploading: false})
        if (ok > 0) await this.load()
        if (failed === 0) message.success(`已上传 ${ok} 个文件`)
        else message.error(`上传完成：成功 ${ok} 个，失败 ${failed} 个${firstError ? `（${firstError}）` : ''}`)
    }

    renderRowActions = item => {
        const kind = item?.isDir ? 'dir' : fileKind(item?.name)
        const openLabel = item?.isDir ? '打开' : (kind === 'audio' ? '播放' : (kind === 'video' || kind === 'image' || kind === 'pdf' || kind === 'text' ? '查看' : '打开'))
        const menuItems = [
            {key: 'open', icon: item?.isDir ? <FolderOutlined /> : <FileOutlined />, label: openLabel},
        ]
        if (!item?.isDir) {
            menuItems.push({key: 'download', icon: <DownloadOutlined />, label: '下载'})
        }
        if (this.canEdit) {
            menuItems.push(
                {type: 'divider', key: 'divider'},
                {key: 'rename', icon: <EditOutlined />, label: '重命名'},
                {key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true},
            )
        }
        const onClick = ({key, domEvent}) => {
            domEvent.stopPropagation()
            if (key === 'open') this.openItem(item)
            else if (key === 'download') this.downloadItem(item)
            else if (key === 'rename') this.openNameModal('rename', item)
            else if (key === 'delete') this.confirmDelete(item)
        }
        return (
            <Dropdown menu={{items: menuItems, onClick}} trigger={['click']}>
                <Button type="text" size="small" icon={<EllipsisOutlined />} onClick={e => e.stopPropagation()} />
            </Dropdown>
        )
    }

    render() {
        const {dir, items, loading, uploading, nameModal, nameValue, previewItem} = this.state
        const previewKind = previewItem ? fileKind(previewItem.name) : null
        const previewUrl = previewItem ? this.fileUrl(previewItem, true) : ''
        const columns = [
            {
                title: '名称',
                dataIndex: 'name',
                render: (_, item) => (
                    <Space>
                        {item.isDir ? <FolderOutlined style={{color: '#c98a1e'}} /> : <FileOutlined />}
                        <a onClick={() => this.openItem(item)}>{item.name}</a>
                    </Space>
                ),
            },
            {
                title: '大小',
                dataIndex: 'size',
                width: 130,
                render: (value, item) => (item.isDir ? '—' : formatSize(value)),
            },
            {
                title: '修改时间',
                dataIndex: 'updateTime',
                width: 180,
                render: (_, item) => formatTime(item),
            },
            {
                title: '操作',
                width: 72,
                align: 'right',
                render: (_, item) => this.renderRowActions(item),
            },
        ]
        return (
            <Page title="网盘">
                <div style={{marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
                    <Tooltip title="返回上级">
                        <Button icon={<ArrowLeftOutlined />} disabled={!dir} onClick={this.goUp} />
                    </Tooltip>
                    <Breadcrumb items={this.breadcrumbItems()} style={{flex: 1, minWidth: 160}} />
                    <Space wrap>
                        <Button icon={<ReloadOutlined />} loading={loading} onClick={this.load}>刷新</Button>
                        {this.canEdit && (
                            <Button icon={<FolderAddOutlined />} disabled={uploading} onClick={() => this.openNameModal('mkdir')}>
                                新建文件夹
                            </Button>
                        )}
                        {this.canEdit && (
                            <Button type="primary" icon={<UploadOutlined />} loading={uploading} onClick={this.pickFiles}>
                                {uploading ? '上传中…' : '上传文件'}
                            </Button>
                        )}
                    </Space>
                    <input ref={this.fileInputRef} type="file" multiple hidden onChange={this.uploadFiles} />
                </div>
                <Table
                    rowKey="path"
                    size="middle"
                    loading={loading}
                    columns={columns}
                    dataSource={items}
                    pagination={false}
                    locale={{
                        emptyText: (
                            <Empty
                                image={<CloudOutlined style={{fontSize: 42, color: '#8a978d'}} />}
                                description={dir ? '这个文件夹是空的' : '网盘里还没有文件'}
                            />
                        ),
                    }}
                />
                <Modal
                    open={!!nameModal}
                    title={nameModal?.type === 'rename' ? '重命名' : '新建文件夹'}
                    onCancel={() => this.setState({nameModal: null})}
                    onOk={this.submitNameModal}
                    okText={nameModal?.type === 'rename' ? '保存' : '创建'}
                    cancelText="取消"
                    destroyOnHidden
                >
                    <Input
                        value={nameValue}
                        onChange={e => this.setState({nameValue: e.target.value})}
                        onPressEnter={this.submitNameModal}
                        placeholder={nameModal?.type === 'rename' ? '输入新名称' : '输入文件夹名称'}
                        maxLength={160}
                    />
                </Modal>
                <Modal
                    open={!!previewItem}
                    title={previewItem?.name || '预览'}
                    footer={previewItem ? <Button icon={<DownloadOutlined />} onClick={() => this.downloadItem(previewItem)}>下载</Button> : null}
                    onCancel={() => this.setState({previewItem: null})}
                    destroyOnHidden
                    width={previewKind === 'video' ? 860 : 560}
                >
                    {previewKind === 'audio' && previewUrl && (
                        <audio controls autoPlay preload="metadata" src={previewUrl} style={{width: '100%'}}>
                            当前浏览器不支持音频播放。
                        </audio>
                    )}
                    {previewKind === 'video' && previewUrl && (
                        <video controls autoPlay preload="metadata" src={previewUrl} style={{width: '100%', maxHeight: '70vh'}}>
                            当前浏览器不支持视频播放。
                        </video>
                    )}
                </Modal>
            </Page>
        )
    }
}
