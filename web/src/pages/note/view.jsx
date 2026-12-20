import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import CopyOutlined from '@ant-design/icons/CopyOutlined';
import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import DownloadOutlined from '@ant-design/icons/DownloadOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import EllipsisOutlined from '@ant-design/icons/EllipsisOutlined';
import LockOutlined from '@ant-design/icons/LockOutlined';
import PaperClipOutlined from '@ant-design/icons/PaperClipOutlined';
import StarFilled from '@ant-design/icons/StarFilled';
import StarOutlined from '@ant-design/icons/StarOutlined';
import UnlockOutlined from '@ant-design/icons/UnlockOutlined';
import {Button, Card, Dropdown, Empty, Input, Modal, Space, Spin, Tag, Tooltip, Typography, message} from 'antd'
import React from 'react'
import {HttpClient, Page, PageUtils, Perm, UrlUtils, history} from '@jiangood/open-admin'
import {safeExternalUrl} from './html'
import {renderMarkdown} from './markdown'
import {forgetPassword, getRememberedPassword, rememberPassword} from './unlock-store'
import './note.css'

export const pageMeta = {title: '笔记详情'}

function readQueryParams() {
    const params = (PageUtils && typeof PageUtils.currentParams === 'function' && PageUtils.currentParams()) || {}
    const out = {...params}
    const hash = window.location.hash || ''
    const q = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : ''
    if (q) {
        const sp = new URLSearchParams(q)
        sp.forEach((v, k) => {
            if (out[k] == null || out[k] === '') out[k] = v
        })
    }
    return out
}

export function fmtTime(v) {
    if (!v) return ''
    const s = String(v)
    if (s.includes('T')) return s.replace('T', ' ').slice(0, 16).replace(/-/g, '/')
    return s.slice(0, 16)
}

export function fmtSize(bytes) {
    const n = Number(bytes)
    if (!Number.isFinite(n) || n <= 0) return ''
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let value = n
    let i = 0
    while (value >= 1024 && i < units.length - 1) {
        value /= 1024
        i += 1
    }
    return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`
}

/** 笔记详情：只读展示 Markdown 正文与附件，编辑入口返回 Markdown 编辑页；加密笔记需先解锁 */
export default class NoteViewPage extends React.Component {

    state = {
        id: null,
        loading: true,
        note: null,
        unlocked: false,
        password: '',
        unlocking: false,
    }

    componentDidMount() {
        const params = readQueryParams()
        const id = params.id ? String(params.id) : null
        this.setState({id})
        if (id) {
            this.loadDetail(id)
        } else {
            this.setState({loading: false})
        }
    }

    loadDetail = async (id) => {
        this.setState({loading: true})
        try {
            const rs = await HttpClient.get(`note/info/${id}`)
            const data = rs.data
            if (!data) {
                message.error('笔记不存在或已删除')
                return
            }
            if (data.encrypted) {
                const remembered = getRememberedPassword(id)
                if (remembered) {
                    try {
                        const ur = await HttpClient.post('note/unlock', {id, password: remembered},
                            {autoShowErrorMessage: false})
                        if (ur.data) {
                            this.setState({note: ur.data, unlocked: true})
                            return
                        }
                    } catch {
                        forgetPassword(id)
                    }
                }
                this.setState({note: data, unlocked: false})
            } else {
                this.setState({note: data, unlocked: true})
            }
        } catch {
            // HttpClient 已提示错误
        } finally {
            this.setState({loading: false})
        }
    }

    handleUnlock = () => {
        const {id, password, unlocking} = this.state
        if (unlocking) return
        if (!password) {
            message.warning('请输入笔记密码')
            return
        }
        this.setState({unlocking: true})
        HttpClient.post('note/unlock', {id, password}).then(rs => {
            if (!rs.data) {
                message.error('笔记不存在或已删除')
                return
            }
            rememberPassword(id, password)
            this.setState({note: rs.data, unlocked: true, password: ''})
        }).finally(() => this.setState({unlocking: false}))
    }

    handleBack = () => {
        history.push('/note')
    }

    handleEdit = () => {
        const {id} = this.state
        if (id) history.push(`/note/edit?id=${encodeURIComponent(id)}`)
    }

    handleToggleStar = () => {
        const {note} = this.state
        if (!note?.id) return
        const next = !note.starred
        HttpClient.post('note/star', {id: note.id, starred: next}).then(rs => {
            if (!rs.data) return
            message.success(rs.data.starred ? '已加星' : '已取消加星')
            this.setState(prev => ({note: prev.note ? {...prev.note, starred: !!rs.data.starred} : prev.note}))
        })
    }

    copyContent = async () => {
        const {note, unlocked} = this.state
        if (!note || (note.encrypted && !unlocked)) return
        const content = String(note.content || '')
        if (!content.trim()) {
            message.info('正文为空')
            return
        }
        try {
            if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
            await navigator.clipboard.writeText(content)
            message.success('已复制正文')
        } catch {
            const textarea = document.createElement('textarea')
            textarea.value = content
            textarea.setAttribute('readonly', '')
            textarea.style.position = 'fixed'
            textarea.style.opacity = '0'
            document.body.appendChild(textarea)
            textarea.select()
            try {
                if (document.execCommand('copy')) message.success('已复制正文')
                else message.error('复制失败，请手动选择复制')
            } finally {
                textarea.remove()
            }
        }
    }

    exportMarkdown = () => {
        const {note, unlocked} = this.state
        if (!note || (note.encrypted && !unlocked)) return
        const content = String(note.content || '')
        const safeName = (note.title || '笔记').replace(/[\\/:*?"<>|]/g, '_').trim() || '笔记'
        const blob = new Blob([content], {type: 'text/markdown;charset=utf-8'})
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = `${safeName}.md`
        link.style.display = 'none'
        document.body.appendChild(link)
        link.click()
        link.remove()
        URL.revokeObjectURL(url)
        message.success('已导出 Markdown')
    }

    handleDelete = () => {
        const {id} = this.state
        if (!id) return
        HttpClient.post('note/delete', {id}, null).then(() => {
            message.success('已移入回收站')
            history.push('/note')
        })
    }

    /** 详情页操作：加星/编辑用图标按钮直出，复制/导出/删除收进独立的「...」下拉 */
    renderActions(note) {
        const locked = !!(note.encrypted && !this.state.unlocked)
        const items = [
            {
                key: 'copy',
                label: '复制正文',
                icon: <CopyOutlined/>,
                disabled: locked,
                onClick: this.copyContent,
            },
            {
                key: 'export',
                label: '导出 Markdown',
                icon: <DownloadOutlined/>,
                disabled: locked,
                onClick: this.exportMarkdown,
            },
            {type: 'divider'},
            {
                key: 'delete',
                label: '移入回收站',
                icon: <DeleteOutlined/>,
                danger: true,
                onClick: () => Modal.confirm({
                    title: '移入回收站',
                    content: `确定将「${note.title || '无标题'}」移入回收站？可在回收站中恢复。`,
                    okText: '移入回收站',
                    okButtonProps: {danger: true},
                    onOk: this.handleDelete,
                }),
            },
        ]
        return <Perm code='note:edit'>
            <Space>
                <Tooltip title={note.starred ? '取消加星' : '加星'}>
                    <Button
                        type='text'
                        icon={note.starred ? <StarFilled className='note-star-active'/> : <StarOutlined/>}
                        aria-label={note.starred ? '取消加星' : '加星'}
                        onClick={this.handleToggleStar}
                    />
                </Tooltip>
                <Tooltip title='编辑'>
                    <Button type='text' icon={<EditOutlined/>} aria-label='编辑' onClick={this.handleEdit}/>
                </Tooltip>
                <Dropdown menu={{items}} placement='bottomRight'>
                    <Button type='text' icon={<EllipsisOutlined/>} aria-label='更多操作'/>
                </Dropdown>
            </Space>
        </Perm>
    }

    renderLocked() {
        const {password, unlocking} = this.state
        return <div className='note-unlock'>
            <LockOutlined className='note-unlock-icon'/>
            <div className='note-unlock-title'>正文已加密</div>
            <Typography.Text type='secondary'>输入密码后查看正文，密码仅用于本次解锁，不会保存。</Typography.Text>
            <Space.Compact className='note-unlock-form'>
                <Input.Password
                    value={password}
                    onChange={e => this.setState({password: e.target.value})}
                    onPressEnter={this.handleUnlock}
                    placeholder='请输入笔记密码'
                    autoComplete='off'
                    autoFocus
                />
                <Button type='primary' icon={<UnlockOutlined/>} loading={unlocking}
                        onClick={this.handleUnlock}>解锁</Button>
            </Space.Compact>
        </div>
    }

    renderAttachments(note) {
        const files = Array.isArray(note?.attachmentFiles) ? note.attachmentFiles : []
        if (!files.length) return null
        return <div className='note-view-attachments'>
            <div className='note-view-attachments-head'>
                <PaperClipOutlined/>
                <span>附件 {files.length}</span>
            </div>
            <ul className='note-view-attachment-list'>
                {files.map(file => {
                    const href = UrlUtils.contextPath(`/api/note/download/${encodeURI(file.objectName)}`)
                    const preview = UrlUtils.contextPath(`/api/note/file/${encodeURI(file.objectName)}`)
                    const size = fmtSize(file.size)
                    return <li key={file.objectName}>
                        <a href={preview} target='_blank' rel='noreferrer' className='note-view-attachment'>
                            <PaperClipOutlined/>
                            <span className='note-view-attachment-name'>{file.name || file.objectName}</span>
                            {size ? <span className='note-view-attachment-size'>{size}</span> : null}
                        </a>
                        <a href={href} className='note-view-attachment-download' aria-label={`下载 ${file.name || ''}`}>
                            <DownloadOutlined/>
                        </a>
                    </li>
                })}
            </ul>
        </div>
    }

    render() {
        const {id, loading, note, unlocked} = this.state
        const markdown = note && unlocked ? String(note.content || '') : ''
        const html = markdown.trim() ? renderMarkdown(markdown) : ''
        const hasContent = !!html
        const folderName = note?.folderName || (note?.folderId ? '已删除目录' : '未分类')
        const sourceUrl = safeExternalUrl(note?.sourceUrl)
        const locked = !!note && !!note.encrypted && !unlocked

        return <Page padding={false}>
            <div className='note-view-page'>
                <Card
                    className='note-view-card'
                    title={(
                        <Space>
                            <Button type='text' icon={<ArrowLeftOutlined/>} onClick={this.handleBack} aria-label='返回笔记列表'/>
                            <span>笔记详情</span>
                            {note?.encrypted ? <Tag icon={<LockOutlined/>} bordered={false} color='gold'>加密</Tag> : null}
                        </Space>
                    )}
                    extra={note ? this.renderActions(note) : null}
                >
                    <Spin spinning={loading}>
                        {!note && !loading
                            ? <Empty description={id ? '笔记不存在或已删除' : '缺少笔记参数'}/>
                            : note ? <>
                                <h1 className='note-view-title'>{note.title || '无标题'}</h1>
                                <div className='note-view-meta'>
                                    <Tag bordered={false}>{folderName}</Tag>
                                    {note.updateTime ? <span>更新于 {fmtTime(note.updateTime)}</span> : null}
                                    {sourceUrl ? <a href={sourceUrl} target='_blank'
                                                    rel='noreferrer'>查看原文</a> : null}
                                </div>
                                {locked
                                    ? this.renderLocked()
                                    : (hasContent
                                        ? <div className='note-markdown-content' dangerouslySetInnerHTML={{__html: html}}/>
                                        : <Typography.Paragraph type='secondary'>（无正文）</Typography.Paragraph>)}
                                {this.renderAttachments(note)}
                            </> : null}
                    </Spin>
                </Card>
            </div>
        </Page>
    }
}
