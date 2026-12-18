import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import EllipsisOutlined from '@ant-design/icons/EllipsisOutlined';
import FileTextOutlined from '@ant-design/icons/FileTextOutlined';
import FolderAddOutlined from '@ant-design/icons/FolderAddOutlined';
import FolderOutlined from '@ant-design/icons/FolderOutlined';
import InboxOutlined from '@ant-design/icons/InboxOutlined';
import LockOutlined from '@ant-design/icons/LockOutlined';
import PaperClipOutlined from '@ant-design/icons/PaperClipOutlined';
import PlusOutlined from '@ant-design/icons/PlusOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import StarFilled from '@ant-design/icons/StarFilled';
import StarOutlined from '@ant-design/icons/StarOutlined';
import UndoOutlined from '@ant-design/icons/UndoOutlined';
import {Button, Dropdown, Empty, Form, Input, Modal, Select, Segmented, Space, Spin, Tooltip, Tree, Typography, message} from 'antd'
import React from 'react'
import {FormModal, HttpClient, Page, PermUtils, history} from '@jiangood/open-admin'
import {NoteEditorPane} from './edit'
import {safeExternalUrl} from './html'
import './note.css'

const MOBILE_QUERY = '(max-width: 768px)'

const VIEW_ALL = 'all'
const VIEW_NONE = 'none'
const VIEW_STARRED = '__starred__'
const VIEW_TRASH = '__trash__'

export const pageMeta = {title: '笔记'}

function shortTime(value) {
    if (!value) return ''
    const text = String(value)
    if (text.includes('T')) return text.replace('T', ' ').slice(5, 16)
    return text.length > 16 ? text.slice(5, 16) : text
}

/** 笔记工作区：左侧目录导航 + 中间笔记列表 + 右侧编辑器（参考有道云笔记桌面布局） */
export default class NoteWorkspacePage extends React.Component {

    state = {
        folders: [],
        view: VIEW_ALL,
        keyword: '',
        notes: [],
        total: 0,
        page: 1,
        loadingList: false,
        selectedId: null,
        creatingNew: false,
        newNoteKey: 0,
        folderModalOpen: false,
        folderParentId: null,
        folderEditing: null,
        folderManageOpen: false,
        isMobile: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia(MOBILE_QUERY).matches
            : false,
    }

    editorRef = React.createRef()
    folderModalRef = React.createRef()
    mobileMediaQuery = null
    handleMobileChange = null
    searchTimer = null

    componentDidMount() {
        if (typeof window.matchMedia === 'function') {
            this.mobileMediaQuery = window.matchMedia(MOBILE_QUERY)
            this.handleMobileChange = e => this.setState({isMobile: e.matches})
            this.mobileMediaQuery.addEventListener('change', this.handleMobileChange)
        }
        this.loadFolders()
        this.loadNotes(true)
    }

    componentWillUnmount() {
        if (this.searchTimer) window.clearTimeout(this.searchTimer)
        this.mobileMediaQuery?.removeEventListener('change', this.handleMobileChange)
    }

    get canEdit() {
        return PermUtils.hasPermission('note:edit')
    }

    loadFolders = () => {
        HttpClient.get('note/folders').then(rs => {
            this.setState({folders: rs.data || []})
        })
    }

    loadNotes = async (reset = true) => {
        const {view, keyword, page, notes} = this.state
        const nextPage = reset ? 1 : page + 1
        const params = {page: nextPage, size: 50}
        if (keyword.trim()) params.keyword = keyword.trim()
        if (view === VIEW_TRASH) params.trash = true
        else if (view === VIEW_STARRED) params.starred = true
        else if (view === VIEW_NONE) params.folderId = 'none'
        else if (view !== VIEW_ALL) params.folderId = view

        this.setState({loadingList: true})
        try {
            const rs = await HttpClient.post('note/page', null, params)
            const payload = rs.data || {}
            const rows = payload.content || []
            const nextNotes = reset ? rows : [...notes, ...rows]
            this.setState({
                notes: nextNotes,
                total: payload.totalElements ?? nextNotes.length,
                page: nextPage,
                loadingList: false,
            }, () => {
                if (!reset) return
                const {selectedId, creatingNew, view: currentView, isMobile} = this.state
                if (!selectedId && !creatingNew && !isMobile && currentView !== VIEW_TRASH) {
                    this.setState({selectedId: nextNotes.length ? nextNotes[0].id : null})
                }
            })
        } catch {
            this.setState({loadingList: false})
        }
    }

    handleViewChange = (value) => {
        const view = String(value)
        const isTrash = view === VIEW_TRASH
        this.setState({
            view,
            ...(isTrash ? {selectedId: null, creatingNew: false} : {}),
        }, () => this.loadNotes(true))
    }

    handleKeywordChange = (e) => {
        const keyword = e.target.value
        this.setState({keyword})
        if (this.searchTimer) window.clearTimeout(this.searchTimer)
        this.searchTimer = window.setTimeout(() => this.loadNotes(true), 300)
    }

    openNote = (note) => {
        if (!note?.id) return
        if (this.state.isMobile) {
            history.push(`/note/view?id=${encodeURIComponent(note.id)}`)
            return
        }
        this.setState({selectedId: note.id, creatingNew: false})
    }

    handleNewNote = () => {
        const {view, isMobile} = this.state
        const folderId = view !== VIEW_ALL && view !== VIEW_STARRED && view !== VIEW_NONE && view !== VIEW_TRASH
            ? view
            : null
        if (isMobile) {
            history.push(folderId ? `/note/edit?folderId=${encodeURIComponent(folderId)}` : '/note/edit')
            return
        }
        if (view === VIEW_TRASH) {
            this.setState({view: VIEW_ALL}, () => this.loadNotes(true))
        }
        this.setState(prev => ({selectedId: null, creatingNew: true, newNoteKey: prev.newNoteKey + 1}))
    }

    handleEditorSaved = (saved) => {
        const updates = {}
        if (saved?.id && (this.state.creatingNew || !this.state.selectedId)) {
            updates.selectedId = saved.id
            updates.creatingNew = false
        }
        if (Object.keys(updates).length) this.setState(updates, () => this.loadNotes(true))
        else this.loadNotes(true)
    }

    handleEditorChanged = () => {
        this.loadNotes(true)
    }

    handleToggleStar = (record) => {
        const next = !record.starred
        HttpClient.post('note/star', {id: record.id, starred: next}).then(rs => {
            if (!rs.data) return
            message.success(rs.data.starred ? '已加星' : '已取消加星')
            if (this.state.selectedId === record.id) {
                this.editorRef.current?.setStarred?.(rs.data.starred)
            }
            this.loadNotes(true)
        })
    }

    handleDeleteNote = (record) => {
        Modal.confirm({
            title: '移入回收站',
            content: `确定将「${record.title || '无标题'}」移入回收站？可在回收站中恢复。`,
            okText: '移入回收站',
            okButtonProps: {danger: true},
            onOk: () => HttpClient.post('note/delete', {id: record.id}).then(() => {
                message.success('已移入回收站')
                if (this.state.selectedId === record.id) {
                    this.setState({selectedId: null, creatingNew: false}, () => this.loadNotes(true))
                } else {
                    this.loadNotes(true)
                }
            }),
        })
    }

    handleRestore = (record) => {
        HttpClient.post('note/restore', {id: record.id}).then(rs => {
            if (!rs.data) return
            message.success('已恢复到笔记列表')
            this.loadNotes(true)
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
                this.loadNotes(true)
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
                this.setState({selectedId: null, creatingNew: false}, () => this.loadNotes(true))
            }),
        })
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
                    this.loadFolders()
                    if (this.state.view === folderId) {
                        this.setState({view: VIEW_ALL}, () => this.loadNotes(true))
                    }
                }),
        })
    }

    folderName = (folderId) => {
        if (!folderId) return '未分类'
        const folder = this.state.folders.find(f => f.id === folderId)
        return folder ? folder.name : '（已删除目录）'
    }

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

    flattenFolders = (nodes, depth = 0, out = []) => {
        nodes.forEach(node => {
            out.push({...node, depth})
            this.flattenFolders(node.children || [], depth + 1, out)
        })
        return out
    }

    folderOptionsWithVirtual = () => {
        const options = [...this.state.folders]
            .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.name).localeCompare(String(b.name)))
            .map(folder => ({label: folder.name, value: String(folder.id)}))
        return [
            {label: '全部', value: VIEW_ALL},
            {label: '加星', value: VIEW_STARRED},
            {label: '未分类', value: VIEW_NONE},
            ...options,
            {label: '回收站', value: VIEW_TRASH},
        ]
    }

    viewTitle = () => {
        const {view} = this.state
        if (view === VIEW_ALL) return '全部笔记'
        if (view === VIEW_STARRED) return '加星'
        if (view === VIEW_NONE) return '未分类'
        if (view === VIEW_TRASH) return '回收站'
        return this.folderName(view)
    }

    renderCard(note) {
        const {selectedId, creatingNew, view} = this.state
        const inTrash = view === VIEW_TRASH
        const active = !creatingNew && selectedId === note.id
        const sourceUrl = safeExternalUrl(note.sourceUrl)
        const menuItems = inTrash ? [
            {
                key: 'restore', label: '恢复到笔记列表', icon: <UndoOutlined/>,
                onClick: () => this.handleRestore(note),
            },
            {
                key: 'purge', label: '彻底删除', icon: <DeleteOutlined/>, danger: true,
                onClick: () => this.handlePurge(note),
            },
        ] : [
            {
                key: 'star',
                label: note.starred ? '取消加星' : '加星',
                icon: note.starred ? <StarFilled className='note-star-active'/> : <StarOutlined/>,
                onClick: () => this.handleToggleStar(note),
            },
            {type: 'divider'},
            {
                key: 'delete', label: '移入回收站', icon: <DeleteOutlined/>, danger: true,
                onClick: () => this.handleDeleteNote(note),
            },
        ]
        return <article key={note.id} className={`note-ws-card${active ? ' is-active' : ''}`}
                        onClick={() => this.openNote(note)}>
            <div className='note-ws-card-head'>
                <div className='note-ws-card-title-row'>
                    {note.encrypted
                        ? <LockOutlined className='note-ws-card-type is-lock'/>
                        : <FileTextOutlined className='note-ws-card-type'/>}
                    <span className='note-ws-card-title'>{note.title || '无标题'}</span>
                    {note.starred ? <StarFilled className='note-ws-card-star'/> : null}
                </div>
                <Dropdown
                    menu={{
                        items: menuItems,
                        onClick: ({domEvent}) => {
                            domEvent?.stopPropagation?.()
                        },
                    }}
                    trigger={['click']}
                    placement='bottomRight'
                >
                    <Button
                        type='text'
                        size='small'
                        className='note-ws-card-more'
                        icon={<EllipsisOutlined/>}
                        aria-label='更多操作'
                        onClick={e => e.stopPropagation()}
                    />
                </Dropdown>
            </div>
            <div className='note-ws-card-summary'>
                {note.encrypted ? '正文已加密，点击查看或解锁' : (note.contentSummary || '暂无正文')}
            </div>
            <div className='note-ws-card-meta'>
                <span className='note-ws-card-folder'><FolderOutlined/> {this.folderName(note.folderId)}</span>
                {Number(note.attachmentCount) > 0
                    ? <span className='note-ws-card-attach'><PaperClipOutlined/> {note.attachmentCount}</span>
                    : null}
                {sourceUrl ? <Tooltip title='查看原文'>
                    <a className='note-ws-card-source' href={sourceUrl} target='_blank' rel='noreferrer'
                       aria-label='查看原文' onClick={e => e.stopPropagation()}>
                        <FileTextOutlined/>
                    </a>
                </Tooltip> : null}
                <span className='note-ws-card-time' title={inTrash ? note.deletedAt : note.updateTime}>
                    {inTrash ? shortTime(note.deletedAt) : (note.updateTimeText || shortTime(note.updateTime))}
                </span>
            </div>
            {inTrash ? <div className='note-ws-card-actions'>
                <Button type='link' size='small' icon={<UndoOutlined/>} perm='note:edit'
                        onClick={e => { e.stopPropagation(); this.handleRestore(note) }}>恢复</Button>
                <Button type='link' size='small' danger icon={<DeleteOutlined/>} perm='note:edit'
                        onClick={e => { e.stopPropagation(); this.handlePurge(note) }}>彻底删除</Button>
            </div> : null}
        </article>
    }

    renderEmptyMain() {
        const {view} = this.state
        if (view === VIEW_TRASH) {
            return <div className='note-ws-empty'>
                <DeleteOutlined/>
                <div className='note-ws-empty-title'>回收站中的笔记不可编辑</div>
                <p>可在左侧列表恢复到笔记列表，或彻底删除。</p>
            </div>
        }
        return <div className='note-ws-empty'>
            <FileTextOutlined/>
            <div className='note-ws-empty-title'>选择一篇笔记开始阅读或编辑</div>
            <p>也可以新建一篇笔记，内容会自动保存。</p>
            <Button type='primary' icon={<PlusOutlined/>} perm='note:edit' onClick={this.handleNewNote}>新建笔记</Button>
        </div>
    }

    render() {
        const {
            folders, view, keyword, notes, total, loadingList, selectedId, creatingNew,
            newNoteKey, folderEditing, folderManageOpen, isMobile,
        } = this.state
        const isTrash = view === VIEW_TRASH
        const folderOptions = folders.map(f => ({label: f.name, value: f.id}))
        const folderList = this.flattenFolders(this.buildFolderTree())
        const newFolderId = view !== VIEW_ALL && view !== VIEW_STARRED && view !== VIEW_NONE && view !== VIEW_TRASH
            ? view
            : null
        const canEdit = this.canEdit

        const sidebar = <aside className='note-ws-sidebar'>
            <Button type='primary' block icon={<PlusOutlined/>} perm='note:edit'
                    onClick={this.handleNewNote}>
                新建笔记
            </Button>
            <nav className='note-ws-nav' aria-label='笔记视图'>
                <button type='button' className={`note-ws-nav-item${view === VIEW_ALL ? ' is-active' : ''}`}
                        onClick={() => this.handleViewChange(VIEW_ALL)}>
                    <FileTextOutlined/><span>全部笔记</span>
                </button>
                <button type='button' className={`note-ws-nav-item${view === VIEW_STARRED ? ' is-active' : ''}`}
                        onClick={() => this.handleViewChange(VIEW_STARRED)}>
                    <StarOutlined/><span>加星</span>
                </button>
                <button type='button' className={`note-ws-nav-item${view === VIEW_NONE ? ' is-active' : ''}`}
                        onClick={() => this.handleViewChange(VIEW_NONE)}>
                    <InboxOutlined/><span>未分类</span>
                </button>
            </nav>
            <div className='note-ws-folders'>
                <div className='note-ws-section-head'>
                    <span>我的文件夹</span>
                    <Tooltip title='目录管理'>
                        <Button type='text' size='small' icon={<SettingOutlined/>} perm='note:edit'
                                aria-label='目录管理' onClick={() => this.setState({folderManageOpen: true})}/>
                    </Tooltip>
                </div>
                <div className='note-ws-folder-list'>
                    {folderList.length
                        ? folderList.map(folder => <button
                            key={folder.key}
                            type='button'
                            className={`note-ws-folder-item${view === folder.key ? ' is-active' : ''}`}
                            style={{paddingLeft: 10 + folder.depth * 14}}
                            onClick={() => this.handleViewChange(folder.key)}
                        >
                            <FolderOutlined/><span>{folder.title}</span>
                        </button>)
                        : <div className='note-ws-folder-empty'>暂无文件夹</div>}
                </div>
            </div>
            <nav className='note-ws-nav note-ws-nav-bottom' aria-label='回收站'>
                <button type='button' className={`note-ws-nav-item${view === VIEW_TRASH ? ' is-active' : ''}`}
                        onClick={() => this.handleViewChange(VIEW_TRASH)}>
                    <DeleteOutlined/><span>回收站</span>
                </button>
            </nav>
        </aside>

        const listPane = <section className='note-ws-list'>
            {isMobile ? <div className='note-ws-mobile-nav'>
                <Segmented
                    value={view}
                    options={this.folderOptionsWithVirtual()}
                    onChange={this.handleViewChange}
                    aria-label='按目录筛选笔记'
                />
            </div> : null}
            <div className='note-ws-list-top'>
                <Input
                    prefix={<SearchOutlined/>}
                    placeholder='搜索标题或正文'
                    allowClear
                    value={keyword}
                    onChange={this.handleKeywordChange}
                    aria-label='搜索笔记'
                />
                <Tooltip title='新建笔记'>
                    <Button type='primary' shape='circle' icon={<PlusOutlined/>} perm='note:edit'
                            aria-label='新建笔记' onClick={this.handleNewNote}/>
                </Tooltip>
                {isMobile ? <Tooltip title='目录管理'>
                    <Button icon={<SettingOutlined/>} perm='note:edit' aria-label='目录管理'
                            onClick={() => this.setState({folderManageOpen: true})}/>
                </Tooltip> : null}
            </div>
            <div className='note-ws-list-heading'>
                <span className='note-ws-list-title'>{this.viewTitle()}</span>
                <span className='note-ws-list-sub'>
                    {loadingList ? '加载中…' : `${total} 篇`}
                    {isTrash && canEdit ? <Button type='link' size='small' danger
                                                  onClick={this.handleClearTrash}>清空</Button> : null}
                </span>
            </div>
            <div className='note-ws-list-scroll'>
                <Spin spinning={loadingList && !notes.length}>
                    {notes.length
                        ? notes.map(note => this.renderCard(note))
                        : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                                 description={keyword.trim() ? '没有找到匹配的笔记' : (isTrash ? '回收站是空的' : '暂无笔记')}/>}
                    {notes.length > 0 && notes.length < total
                        ? <Button type='text' block loading={loadingList} onClick={() => this.loadNotes(false)}>加载更多</Button>
                        : null}
                </Spin>
            </div>
        </section>

        const mainPane = <main className='note-ws-main'>
            {isTrash
                ? this.renderEmptyMain()
                : (selectedId || creatingNew)
                    ? <NoteEditorPane
                        ref={this.editorRef}
                        embedded
                        noteId={creatingNew ? null : selectedId}
                        newNoteKey={newNoteKey}
                        folderId={newFolderId}
                        onSaved={this.handleEditorSaved}
                        onChanged={this.handleEditorChanged}
                    />
                    : this.renderEmptyMain()}
        </main>

        return <Page padding={false}>
            <div className={`note-workspace${isMobile ? ' is-mobile' : ''}`}>
                {isMobile ? null : sidebar}
                {listPane}
                {isMobile ? null : mainPane}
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
