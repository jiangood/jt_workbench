import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import FolderAddOutlined from '@ant-design/icons/FolderAddOutlined';
import LinkOutlined from '@ant-design/icons/LinkOutlined';
import LockOutlined from '@ant-design/icons/LockOutlined';
import PaperClipOutlined from '@ant-design/icons/PaperClipOutlined';
import PlusOutlined from '@ant-design/icons/PlusOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import StarFilled from '@ant-design/icons/StarFilled';
import StarOutlined from '@ant-design/icons/StarOutlined';
import UndoOutlined from '@ant-design/icons/UndoOutlined';
import {Button, Form, Input, Modal, Select, Segmented, Space, Tooltip, Tree, Typography, message} from 'antd'
import React from 'react'
import {FormModal, HttpClient, Page, PermActions, ProTable, history} from '@jiangood/open-admin'
import {safeExternalUrl} from './html'
import './note.css'

const MOBILE_QUERY = '(max-width: 768px)'

const FOLDER_ALL = 'all'
const FOLDER_NONE = 'none'
const FOLDER_STARRED = '__starred__'
const FOLDER_TRASH = '__trash__'

/** 笔记：顶部扁平目录筛选 + 笔记列表；新增/编辑打开独立页面 */
export default class NotePage extends React.Component {

    state = {
        folders: [],
        folderId: FOLDER_ALL,
        folderModalOpen: false,
        folderParentId: null,
        folderEditing: null,
        folderManageOpen: false,
        isMobile: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia(MOBILE_QUERY).matches
            : false,
    }

    tableRef = React.createRef()
    folderModalRef = React.createRef()
    mobileMediaQuery = null
    handleMobileChange = null

    componentDidMount() {
        if (typeof window.matchMedia === 'function') {
            this.mobileMediaQuery = window.matchMedia(MOBILE_QUERY)
            this.handleMobileChange = e => this.setState({isMobile: e.matches})
            this.mobileMediaQuery.addEventListener('change', this.handleMobileChange)
        }
        this.loadFolders()
    }

    componentWillUnmount() {
        this.mobileMediaQuery?.removeEventListener('change', this.handleMobileChange)
    }

    loadFolders = () => {
        HttpClient.get('note/folders').then(rs => {
            this.setState({folders: rs.data || []})
        })
    }

    /** 平铺目录 → 按 seq、名称排序的目录选项（含全部/未分类两个虚拟项） */
    folderOptionsWithVirtual = () => {
        const options = [...this.state.folders]
            .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.name).localeCompare(String(b.name)))
            .map(folder => ({label: folder.name, value: String(folder.id)}))
        return [
            {label: '全部笔记', value: FOLDER_ALL},
            {label: '加星', value: FOLDER_STARRED},
            {label: '未分类', value: FOLDER_NONE},
            ...options,
            {label: '回收站', value: FOLDER_TRASH},
        ]
    }

    folderName = (folderId) => {
        if (!folderId) return '未分类'
        const f = this.state.folders.find(x => x.id === folderId)
        return f ? f.name : '（已删除目录）'
    }

    handleSelectFolder = (value) => {
        this.setState({folderId: String(value)}, () => this.tableRef.current?.reload())
    }

    handleToggleStar = (record) => {
        const next = !record.starred
        HttpClient.post('note/star', {id: record.id, starred: next}).then(rs => {
            if (!rs.data) return
            message.success(rs.data.starred ? '已加星' : '已取消加星')
            this.tableRef.current?.reload()
        })
    }

    handleRestore = (record) => {
        HttpClient.post('note/restore', {id: record.id}).then(rs => {
            if (!rs.data) return
            message.success('已恢复到笔记列表')
            this.tableRef.current?.reload()
        })
    }

    handlePurge = (record) => {
        Modal.confirm({
            title: '彻底删除笔记',
            content: `确定彻底删除「${record.title || '无标题'}」？删除后不可恢复。`,
            okText: '彻底删除',
            okButtonProps: {danger: true},
            onOk: () => HttpClient.post('note/purge', {id: record.id}).then(() => {
                message.success('已彻底删除')
                this.tableRef.current?.reload()
            }),
        })
    }

    handleClearTrash = () => {
        Modal.confirm({
            title: '清空回收站',
            content: '确定彻底删除回收站中的全部笔记？此操作不可恢复。',
            okText: '清空回收站',
            okButtonProps: {danger: true},
            onOk: () => HttpClient.post('note/trash/clear', {}, null).then(rs => {
                message.success(`已清空 ${rs.data?.count ?? 0} 篇笔记`)
                this.tableRef.current?.reload()
            }),
        })
    }

    openAddNote = () => {
        const {folderId} = this.state
        if (folderId && folderId !== FOLDER_ALL && folderId !== FOLDER_NONE) {
            history.push(`/note/edit?folderId=${encodeURIComponent(folderId)}`)
        } else {
            history.push('/note/edit')
        }
    }

    openViewNote = (record) => {
        if (!record?.id) return
        history.push(`/note/view?id=${encodeURIComponent(record.id)}`)
    }

    // ---------- 目录维护 ----------

    openAddFolder = (parentId = null) => {
        this.setState({folderEditing: null, folderParentId: parentId})
        this.folderModalRef.current.open({parentId: parentId || null})
    }

    openEditFolder = (folderId) => {
        const folder = this.state.folders.find(f => f.id === folderId)
        if (!folder) return
        this.setState({folderEditing: folder})
        this.folderModalRef.current.open({...folder})
    }

    handleFolderFinish = async (values) => {
        const url = values.id ? 'note/folders/update' : 'note/folders'
        await HttpClient.post(url, values)
        this.loadFolders()
    }

    handleFolderDelete = (folderId) => {
        const folder = this.state.folders.find(f => f.id === folderId)
        if (!folder) return
        Modal.confirm({
            title: '删除目录',
            content: `确定删除目录「${folder.name}」？目录下的笔记不会被删除（变为未分类）。`,
            okButtonProps: {danger: true},
            onOk: () => HttpClient.ajax({url: 'note/folders/' + folderId, method: 'DELETE'})
                .then(() => {
                    this.setState({folderId: this.state.folderId === folderId ? FOLDER_ALL : this.state.folderId})
                    this.loadFolders()
                    this.tableRef.current?.reload()
                }),
        })
    }

    /** 目录管理保留树形结构，便于维护父子目录 */
    buildFolderTree = () => {
        const byParent = new Map()
        this.state.folders.forEach(folder => {
            const key = folder.parentId || ''
            if (!byParent.has(key)) byParent.set(key, [])
            byParent.get(key).push(folder)
        })
        const build = (parentKey) => (byParent.get(parentKey) || [])
            .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.name).localeCompare(String(b.name)))
            .map(folder => ({
                key: folder.id,
                title: folder.name,
                isFolder: true,
                children: build(folder.id),
            }))
        return build('')
    }

    render() {
        const {folders, folderId, folderEditing, folderManageOpen, isMobile} = this.state
        const folderOptions = folders.map(f => ({label: f.name, value: f.id}))
        const isTrash = folderId === FOLDER_TRASH
        const isStarred = folderId === FOLDER_STARRED

        const columns = [
            {
                title: '标题', dataIndex: 'title', className: 'note-cell-title',
                render: (v, record) => {
                    const sourceUrl = safeExternalUrl(record.sourceUrl)
                    return <span className='note-title-cell'>
                        {isTrash
                            ? <span className='note-title-text'>{v || '无标题'}</span>
                            : <a className='note-title-link' onClick={() => this.openViewNote(record)}>{v || '无标题'}</a>}
                        {record.encrypted ? <Tooltip title='正文已加密'>
                            <LockOutlined className='note-title-lock' aria-label='正文已加密'/>
                        </Tooltip> : null}
                        {Number(record.attachmentCount) > 0
                            ? <PaperClipOutlined className='note-title-attachment'
                                                 aria-label={`${record.attachmentCount} 个附件`}/>
                            : null}
                        {sourceUrl ? <Tooltip title='查看原文'>
                            <a className='note-title-source' href={sourceUrl} target='_blank'
                               rel='noreferrer' aria-label='查看原文'>
                                <LinkOutlined/>
                            </a>
                        </Tooltip> : null}
                        {!isTrash ? <Tooltip title={record.starred ? '取消加星' : '加星'}>
                            <Button
                                type='text'
                                size='small'
                                perm='note:edit'
                                className={`note-title-star${record.starred ? ' is-starred' : ''}`}
                                icon={record.starred ? <StarFilled/> : <StarOutlined/>}
                                aria-label={record.starred ? '取消加星' : '加星'}
                                onClick={e => {
                                    e.stopPropagation()
                                    this.handleToggleStar(record)
                                }}
                            />
                        </Tooltip> : null}
                    </span>
                },
            },
            {
                title: '内容', dataIndex: 'contentSummary', ellipsis: true, className: 'note-cell-content',
                render: (v, record) => record.encrypted
                    ? <Typography.Text type='secondary'>已加密，需密码查看</Typography.Text>
                    : (v || '-'),
            },
            {
                title: '目录', dataIndex: 'folderId', width: 96, ellipsis: true, className: 'note-cell-folder',
                render: (v) => <Typography.Text type='secondary'>{this.folderName(v)}</Typography.Text>,
            },
            {
                title: isTrash ? '删除时间' : '更新时间', dataIndex: 'updateTimeText', width: 160,
                ellipsis: true, className: 'note-cell-updated',
                render: (v, record) => {
                    const raw = isTrash ? record.deletedAt : (v || record.updateTime)
                    if (!raw) return <span>-</span>
                    const text = isTrash ? String(raw).slice(0, 16) : raw
                    return <Tooltip title={isTrash ? record.deletedAt : (record.updateTime || raw)}>
                        <span>{text}</span>
                    </Tooltip>
                },
            },
        ]
        if (isTrash) {
            columns.push({
                title: '操作', key: 'actions', width: 168, className: 'note-cell-actions',
                render: (_, record) => <Space size={2} className='note-trash-actions'>
                    <Button type='link' size='small' icon={<UndoOutlined/>} perm='note:edit'
                            onClick={() => this.handleRestore(record)}>恢复</Button>
                    <Button type='link' size='small' danger icon={<DeleteOutlined/>} perm='note:edit'
                            onClick={() => this.handlePurge(record)}>彻底删除</Button>
                </Space>,
            })
        }

        return <Page>
            <div className='note-page'>
                <div className='note-filters'>
                    <Segmented
                        value={folderId}
                        options={this.folderOptionsWithVirtual()}
                        onChange={this.handleSelectFolder}
                        aria-label='按笔记目录筛选'
                    />
                    {isStarred ? <Typography.Text type='secondary' className='note-filter-hint'>已加星的笔记会集中显示在这里</Typography.Text> : null}
                </div>

                <ProTable
                    actionRef={this.tableRef}
                    rowKey='id'
                    searchInline
                    scrollX={isTrash ? 860 : 700}
                    searchFormRender={() => (
                        <Form.Item name='keyword' noStyle>
                            <Input prefix={<SearchOutlined/>} placeholder='搜索标题或正文' allowClear/>
                        </Form.Item>
                    )}
                    toolBarRightRender={() => (
                        <PermActions actions={[
                            ...(!isTrash ? [{
                                label: isMobile ? <span className='note-sr-only'>新增笔记</span> : '新增笔记',
                                type: 'primary', icon: <PlusOutlined/>, perm: 'note:edit', onClick: this.openAddNote,
                            }] : []),
                            ...(isTrash ? [{
                                label: isMobile ? <span className='note-sr-only'>清空回收站</span> : '清空回收站',
                                danger: true, icon: <DeleteOutlined/>, perm: 'note:edit', onClick: this.handleClearTrash,
                            }] : []),
                            {
                                label: <span className='note-sr-only'>目录管理</span>,
                                icon: <SettingOutlined/>, perm: 'note:edit', onClick: () => this.setState({folderManageOpen: true}),
                            },
                        ]}/>
                    )}
                    request={(params) => {
                        const query = {...params}
                        if (isTrash) query.trash = true
                        else if (isStarred) query.starred = true
                        else if (folderId === FOLDER_NONE) query.folderId = 'none'
                        else if (folderId !== FOLDER_ALL) query.folderId = folderId
                        return HttpClient.post('note/page', null, query)
                    }}
                    columns={columns}
                />
            </div>

            <FormModal ref={this.folderModalRef} title={folderEditing ? '编辑目录' : '新建目录'}
                       onFinish={this.handleFolderFinish} labelCol={{flex: '70px'}}>
                <Form.Item label='名称' name='name' rules={[{required: true, message: '请输入目录名称'}]}>
                    <Input/>
                </Form.Item>
                <Form.Item label='上级目录' name='parentId'>
                    <Select allowClear placeholder='根目录'
                            options={folderOptions.filter(o => o.value !== folderEditing?.id)}/>
                </Form.Item>
            </FormModal>

            <Modal title='目录管理' open={folderManageOpen} onCancel={() => this.setState({folderManageOpen: false})}
                   footer={null} rootClassName='note-folder-modal' width={isMobile ? 'calc(100vw - 24px)' : 520}>
                <Space style={{marginBottom: 12}}>
                    <Button type='primary' size='small' icon={<FolderAddOutlined/>} perm='note:edit'
                            onClick={() => this.openAddFolder(null)}>新建根目录</Button>
                </Space>
                <Tree
                    blockNode
                    defaultExpandAll
                    treeData={this.buildFolderTree()}
                    titleRender={(node) => (
                        <div className='note-folder-node'>
                            <span className='note-folder-name'>{node.title}</span>
                            <Space size={0} className='note-folder-actions'>
                                <Button type='text' size='small' perm='note:edit' icon={<EditOutlined/>}
                                        aria-label={`编辑目录 ${node.title}`}
                                        onClick={e => { e.stopPropagation(); this.openEditFolder(node.key) }}/>
                                <Button type='text' size='small' danger perm='note:edit' icon={<DeleteOutlined/>}
                                        aria-label={`删除目录 ${node.title}`}
                                        onClick={e => { e.stopPropagation(); this.handleFolderDelete(node.key) }}/>
                            </Space>
                        </div>
                    )}
                />
                <Typography.Text type='secondary' style={{display: 'block', marginTop: 8}}>提示：删除目录后，其中笔记会变为未分类。</Typography.Text>
            </Modal>
        </Page>
    }


}