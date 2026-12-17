import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import BoldOutlined from '@ant-design/icons/BoldOutlined';
import CheckSquareOutlined from '@ant-design/icons/CheckSquareOutlined';
import CodeOutlined from '@ant-design/icons/CodeOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import EyeOutlined from '@ant-design/icons/EyeOutlined';
import FolderOutlined from '@ant-design/icons/FolderOutlined';
import FontSizeOutlined from '@ant-design/icons/FontSizeOutlined';
import ItalicOutlined from '@ant-design/icons/ItalicOutlined';
import LinkOutlined from '@ant-design/icons/LinkOutlined';
import LockOutlined from '@ant-design/icons/LockOutlined';
import MessageOutlined from '@ant-design/icons/MessageOutlined';
import OrderedListOutlined from '@ant-design/icons/OrderedListOutlined';
import SaveOutlined from '@ant-design/icons/SaveOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import StrikethroughOutlined from '@ant-design/icons/StrikethroughOutlined';
import UnlockOutlined from '@ant-design/icons/UnlockOutlined';
import UnorderedListOutlined from '@ant-design/icons/UnorderedListOutlined';
import {Button, Drawer, Form, Input, Modal, Select, Space, Spin, Switch, Tag, Tooltip, message} from 'antd'
import React from 'react'
import {FieldUploadFile, HttpClient, Page, PageUtils, history} from '@jiangood/open-admin'
import {validateSourceUrl} from './html'
import {renderMarkdown} from './markdown'
import {forgetPassword, getRememberedPassword, rememberPassword} from './unlock-store'
import './note.css'

export const pageMeta = {title: '笔记编辑'}

const PASSWORD_MIN = 4
const PASSWORD_MAX = 128
const CONTENT_EDITOR_ID = 'note-content-editor'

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

function validateOptionalPassword(_, value) {
    if (!value) return Promise.resolve()
    const s = String(value)
    if (s.length < PASSWORD_MIN) return Promise.reject(new Error(`密码至少 ${PASSWORD_MIN} 位`))
    if (s.length > PASSWORD_MAX) return Promise.reject(new Error(`密码不能超过 ${PASSWORD_MAX} 位`))
    return Promise.resolve()
}

function countChars(text) {
    return String(text || '').replace(/\s/g, '').length
}

export default class NoteEditPage extends React.Component {

    state = {
        id: null,
        loading: false,
        saving: false,
        unlocking: false,
        locked: false,
        originalEncrypted: false,
        encrypted: false,
        unlockPassword: '',
        lockedTitle: '',
        folders: [],
        previewOpen: false,
        settingsOpen: false,
        content: '',
        dirty: false,
        isMobile: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(max-width: 768px)').matches
            : false,
    }

    formRef = React.createRef()
    mobileMediaQuery = null
    handleMobileChange = null
    /** 当前笔记密码：只在内存中保留，用于保存时重新加密 */
    password = ''

    componentDidMount() {
        const params = readQueryParams()
        if (typeof window.matchMedia === 'function') {
            this.mobileMediaQuery = window.matchMedia('(max-width: 768px)')
            this.handleMobileChange = e => this.setState({isMobile: e.matches})
            this.mobileMediaQuery.addEventListener('change', this.handleMobileChange)
        }
        window.addEventListener('keydown', this.handleKeyDown)
        window.addEventListener('beforeunload', this.handleBeforeUnload)

        const id = params.id ? String(params.id) : null
        const folderId = params.folderId ? String(params.folderId) : null
        this.setState({id})
        this.loadFolders()
        if (id) {
            this.loadDetail(id)
        } else {
            if (folderId) {
                // 新建时预选目录
                setTimeout(() => this.formRef.current?.setFieldsValue({folderId}))
            }
            if (!this.state.isMobile) {
                setTimeout(() => document.getElementById('note-title-input')?.focus(), 60)
            }
        }
    }

    componentWillUnmount() {
        this.mobileMediaQuery?.removeEventListener('change', this.handleMobileChange)
        window.removeEventListener('keydown', this.handleKeyDown)
        window.removeEventListener('beforeunload', this.handleBeforeUnload)
    }

    handleKeyDown = (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault()
            if (!this.state.locked && !this.state.saving) {
                void this.handleSave()
            }
        }
    }

    handleBeforeUnload = (e) => {
        if (!this.state.dirty || this.state.saving) return
        e.preventDefault()
        e.returnValue = ''
    }

    loadFolders = () => {
        HttpClient.get('note/folders').then(rs => {
            this.setState({folders: rs.data || []})
        })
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
                        if (!ur.data) throw new Error('unlock failed')
                        this.password = remembered
                        this.fillForm(ur.data)
                        return
                    } catch {
                        forgetPassword(id)
                        this.password = ''
                    }
                }
                this.setState({locked: true, originalEncrypted: true, encrypted: true, lockedTitle: data.title || ''})
            } else {
                this.fillForm(data)
            }
        } catch {
            // HttpClient 已提示错误
        } finally {
            this.setState({loading: false})
        }
    }

    fillForm = (data) => {
        const encrypted = !!data.encrypted
        const content = data.content || ''
        this.setState({
            encrypted,
            originalEncrypted: encrypted,
            locked: false,
            content,
            dirty: false,
        }, () => {
            this.formRef.current?.setFieldsValue({
                id: data.id,
                title: data.title,
                folderId: data.folderId || undefined,
                content,
                attachments: data.attachments || undefined,
                sourceUrl: data.sourceUrl || undefined,
                encrypted,
                password: undefined,
                newPassword: undefined,
                passwordConfirm: undefined,
            })
        })
    }

    handleUnlock = () => {
        const {id, unlockPassword, unlocking} = this.state
        if (unlocking) return
        if (!unlockPassword) {
            message.warning('请输入笔记密码')
            return
        }
        this.setState({unlocking: true})
        HttpClient.post('note/unlock', {id, password: unlockPassword}).then(rs => {
            if (!rs.data) {
                message.error('笔记不存在或已删除')
                return
            }
            this.password = unlockPassword
            rememberPassword(id, unlockPassword)
            this.setState({unlockPassword: ''})
            this.fillForm(rs.data)
        }).finally(() => this.setState({unlocking: false}))
    }

    handleSave = async () => {
        try {
            const values = await this.formRef.current?.validateFields()
            if (!values) return
            this.setState({saving: true})
            const {originalEncrypted} = this.state
            const payload = {...values}
            delete payload.passwordConfirm
            payload.encrypted = !!values.encrypted
            if (originalEncrypted) {
                payload.password = this.password
                if (!payload.newPassword) delete payload.newPassword
            }

            const url = values.id ? 'note/update' : 'note/create'
            await HttpClient.post(url, payload)

            const effectivePassword = payload.newPassword
                || (originalEncrypted ? this.password : payload.password)
            if (payload.encrypted && values.id && effectivePassword) {
                rememberPassword(values.id, effectivePassword)
            } else if (!payload.encrypted && values.id) {
                forgetPassword(values.id)
            }
            if (values.id) {
                message.success('已保存')
            }
            this.setState({dirty: false})
            history.push('/note')
        } catch (error) {
            // 校验失败时如果错误在设置抽屉中，自动打开抽屉定位；提交失败由 HttpClient 提示
            const errorFields = error?.errorFields
            if (Array.isArray(errorFields)) {
                const names = errorFields.flatMap(field => field.name || [])
                if (names.some(name => ['sourceUrl', 'attachments', 'password', 'passwordConfirm', 'newPassword'].includes(name))) {
                    this.setState({settingsOpen: true})
                }
            }
        } finally {
            this.setState({saving: false})
        }
    }

    handleBack = () => {
        if (this.state.dirty && !this.state.saving) {
            Modal.confirm({
                title: '放弃未保存的更改？',
                content: '返回后，本次修改将不会保存。',
                okText: '放弃修改',
                cancelText: '继续编辑',
                okButtonProps: {danger: true},
                onOk: () => history.push('/note'),
            })
            return
        }
        history.push('/note')
    }

    togglePreview = () => {
        this.setState(prev => ({previewOpen: !prev.previewOpen}))
    }

    openSettings = () => this.setState({settingsOpen: true})

    closeSettings = () => this.setState({settingsOpen: false})

    handleValuesChange = (changed) => {
        if (!Object.keys(changed).length) return
        this.setState(prev => {
            const next = {dirty: true}
            if (Object.prototype.hasOwnProperty.call(changed, 'encrypted')) {
                next.encrypted = !!changed.encrypted
            }
            if (Object.prototype.hasOwnProperty.call(changed, 'content')) {
                next.content = changed.content || ''
            }
            return next
        })
    }

    applyContent = (next, selectionStart, selectionEnd) => {
        this.formRef.current?.setFieldsValue({content: next})
        this.setState({content: next, dirty: true})
        const textarea = document.getElementById(CONTENT_EDITOR_ID)
        if (!textarea) return
        textarea.focus()
        window.setTimeout(() => {
            textarea.setSelectionRange(selectionStart, selectionEnd)
        }, 0)
    }

    wrapSelection = (before, after, placeholder) => {
        const textarea = document.getElementById(CONTENT_EDITOR_ID)
        const content = this.state.content || ''
        const start = textarea?.selectionStart ?? content.length
        const end = textarea?.selectionEnd ?? content.length
        const selected = content.slice(start, end) || placeholder
        const next = `${content.slice(0, start)}${before}${selected}${after}${content.slice(end)}`
        const cursorStart = start + before.length
        this.applyContent(next, cursorStart, cursorStart + selected.length)
    }

    prefixLines = (prefix, placeholder) => {
        const textarea = document.getElementById(CONTENT_EDITOR_ID)
        const content = this.state.content || ''
        const start = textarea?.selectionStart ?? content.length
        const end = textarea?.selectionEnd ?? content.length
        const lineStart = content.lastIndexOf('\n', Math.max(0, start - 1)) + 1
        const nextBreak = content.indexOf('\n', end)
        const lineEnd = nextBreak === -1 ? content.length : nextBreak
        const block = content.slice(lineStart, lineEnd) || placeholder
        const prefixed = block.split('\n').map(line => `${prefix}${line}`).join('\n')
        const next = `${content.slice(0, lineStart)}${prefixed}${content.slice(lineEnd)}`
        this.applyContent(next, lineStart + prefix.length, lineStart + prefixed.length)
    }

    handleEditorKeyDown = (e) => {
        if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return
        e.preventDefault()
        const textarea = e.target
        const content = this.state.content || ''
        const start = textarea.selectionStart ?? content.length
        const end = textarea.selectionEnd ?? content.length
        const next = `${content.slice(0, start)}  ${content.slice(end)}`
        this.applyContent(next, start + 2, start + 2)
    }

    renderLocked() {
        const {unlocking, unlockPassword, lockedTitle} = this.state
        return <div className='note-unlock'>
            <LockOutlined className='note-unlock-icon'/>
            <div className='note-unlock-title'>
                {lockedTitle ? `「${lockedTitle}」正文已加密` : '正文已加密'}
            </div>
            <span className='note-unlock-hint'>输入密码后才能编辑正文，密码仅用于本次解锁，不会保存。</span>
            <Space.Compact className='note-unlock-form'>
                <Input.Password
                    value={unlockPassword}
                    onChange={e => this.setState({unlockPassword: e.target.value})}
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

    renderPasswordFields() {
        const {originalEncrypted} = this.state
        if (!originalEncrypted) {
            return <>
                <Form.Item label='加密密码' name='password'
                           rules={[
                               {required: true, message: '请设置加密密码'},
                               {validator: validateOptionalPassword},
                           ]}
                           extra='密码不会保存到数据库，忘记后无法找回。'>
                    <Input.Password autoComplete='new-password' placeholder={`至少 ${PASSWORD_MIN} 位`}/>
                </Form.Item>
                <Form.Item label='确认密码' name='passwordConfirm' dependencies={['password']}
                           rules={[({getFieldValue}) => ({
                               validator(_, value) {
                                   const pwd = getFieldValue('password')
                                   if (!pwd) return Promise.resolve()
                                   if (value !== pwd) return Promise.reject(new Error('两次输入的密码不一致'))
                                   return Promise.resolve()
                               },
                           })]}>
                    <Input.Password autoComplete='new-password' placeholder='再次输入密码'/>
                </Form.Item>
            </>
        }
        return <>
            <Form.Item label='修改密码' name='newPassword'
                       rules={[{validator: validateOptionalPassword}]}
                       extra='留空则沿用原密码；修改后请牢记新密码。'>
                <Input.Password autoComplete='new-password' placeholder='留空不修改'/>
            </Form.Item>
            <Form.Item label='确认密码' name='passwordConfirm' dependencies={['newPassword']}
                       rules={[({getFieldValue}) => ({
                           validator(_, value) {
                               const pwd = getFieldValue('newPassword')
                               if (!pwd) return Promise.resolve()
                               if (value !== pwd) return Promise.reject(new Error('两次输入的密码不一致'))
                               return Promise.resolve()
                           },
                       })]}>
                <Input.Password autoComplete='new-password' placeholder='再次输入新密码'/>
            </Form.Item>
        </>
    }

    renderToolbar() {
        const tools = [
            {key: 'heading', label: '标题', icon: <FontSizeOutlined/>, action: () => this.prefixLines('## ', '标题')},
            {key: 'bold', label: '粗体', icon: <BoldOutlined/>, action: () => this.wrapSelection('**', '**', '粗体文字')},
            {key: 'italic', label: '斜体', icon: <ItalicOutlined/>, action: () => this.wrapSelection('*', '*', '斜体文字')},
            {key: 'strike', label: '删除线', icon: <StrikethroughOutlined/>, action: () => this.wrapSelection('~~', '~~', '删除线文字')},
            {key: 'ul', label: '无序列表', icon: <UnorderedListOutlined/>, action: () => this.prefixLines('- ', '列表项')},
            {key: 'ol', label: '有序列表', icon: <OrderedListOutlined/>, action: () => this.prefixLines('1. ', '列表项')},
            {key: 'task', label: '待办', icon: <CheckSquareOutlined/>, action: () => this.prefixLines('- [ ] ', '待办事项')},
            {key: 'quote', label: '引用', icon: <MessageOutlined/>, action: () => this.prefixLines('> ', '引用内容')},
            {key: 'code', label: '行内代码', icon: <CodeOutlined/>, action: () => this.wrapSelection('`', '`', 'code')},
            {key: 'link', label: '链接', icon: <LinkOutlined/>, action: () => this.wrapSelection('[', '](https://)', '链接文字')},
        ]
        return <div className='note-editor-toolbar' role='toolbar' aria-label='Markdown 格式'>
            {tools.map(tool => <Tooltip key={tool.key} title={tool.label}>
                <Button
                    type='text'
                    size='small'
                    icon={tool.icon}
                    aria-label={tool.label}
                    onMouseDown={e => e.preventDefault()}
                    onClick={tool.action}
                />
            </Tooltip>)}
        </div>
    }

    render() {
        const {
            id, loading, saving, locked, encrypted, folders, isMobile,
            previewOpen, settingsOpen, content, dirty,
        } = this.state
        const isEdit = !!id
        const folderOptions = folders.map(f => ({label: f.name, value: f.id}))
        const title = locked ? '加密笔记' : (isEdit ? '编辑笔记' : '新增笔记')
        const previewHtml = previewOpen ? renderMarkdown(content) : ''
        const statusText = saving ? '保存中…' : (dirty ? '有未保存修改' : (isEdit ? '已保存' : '新笔记'))
        const previewLabel = previewOpen ? (isMobile ? '编辑' : '关闭预览') : '预览'

        return <Page padding={false}>
            <div className='note-edit-page'>
                <header className='note-editor-topbar'>
                    <div className='note-editor-topbar-left'>
                        <Button type='text' icon={<ArrowLeftOutlined/>} onClick={this.handleBack}
                                aria-label='返回笔记列表'/>
                        <span className='note-editor-heading'>{title}</span>
                        {!locked ? <span className={`note-editor-status${dirty ? ' is-dirty' : ''}`}>{statusText}</span> : null}
                    </div>
                    {!locked ? <div className='note-editor-topbar-actions'>
                        <Tooltip title={isMobile ? previewLabel : undefined}>
                            <Button
                                icon={previewOpen ? (isMobile ? <EditOutlined/> : <EyeOutlined/>) : <EyeOutlined/>}
                                aria-label={previewLabel}
                                aria-pressed={previewOpen}
                                onClick={this.togglePreview}
                            >
                                {isMobile ? null : previewLabel}
                            </Button>
                        </Tooltip>
                        <Tooltip title={isMobile ? '笔记设置' : undefined}>
                            <Button
                                icon={<SettingOutlined/>}
                                aria-label='笔记设置'
                                onClick={this.openSettings}
                            >
                                {isMobile ? null : '笔记设置'}
                            </Button>
                        </Tooltip>
                        <Button type='primary' icon={<SaveOutlined/>} loading={saving} onClick={this.handleSave}>
                            保存
                        </Button>
                    </div> : null}
                </header>

                <div className='note-editor-scroll'>
                    <Spin spinning={loading}>
                        {locked
                            ? <div className='note-editor-document note-locked-document'>{this.renderLocked()}</div>
                            : <Form
                                ref={this.formRef}
                                className='note-editor-form'
                                labelCol={{flex: '76px'}}
                                initialValues={{content: '', encrypted: false}}
                                onValuesChange={this.handleValuesChange}
                            >
                                <Form.Item name='id' hidden>
                                    <Input/>
                                </Form.Item>
                                <div className={`note-editor-document${previewOpen ? ' has-preview' : ''}`}>
                                    <Form.Item name='title' className='note-title-item'
                                               rules={[{required: true, message: '请输入标题'}]}>
                                        <Input
                                            id='note-title-input'
                                            className='note-title-input'
                                            variant='borderless'
                                            placeholder='无标题笔记'
                                            aria-label='笔记标题'
                                            autoComplete='off'
                                            maxLength={200}
                                        />
                                    </Form.Item>

                                    <div className='note-editor-meta'>
                                        <span className='note-meta-item'>
                                            <FolderOutlined/>
                                            <Form.Item name='folderId' noStyle>
                                                <Select
                                                    className='note-folder-select'
                                                    variant='borderless'
                                                    allowClear
                                                    placeholder='未分类'
                                                    options={folderOptions}
                                                    popupMatchSelectWidth={false}
                                                    aria-label='笔记目录'
                                                />
                                            </Form.Item>
                                        </span>
                                        {encrypted ? <Tag icon={<LockOutlined/>} color='gold' bordered={false}>
                                            正文加密
                                        </Tag> : null}
                                    </div>

                                    <div className={`note-editor-main${previewOpen ? ' has-preview' : ''}`}>
                                        <div className='note-editor-pane'>
                                            {this.renderToolbar()}
                                            <Form.Item name='content' noStyle>
                                                <Input.TextArea
                                                    id={CONTENT_EDITOR_ID}
                                                    className='note-md-textarea'
                                                    aria-label='笔记正文'
                                                    placeholder={'开始写点什么…\n\n支持 Markdown：标题、粗体、列表、引用、代码块、表格、链接与图片'}
                                                    autoSize={{minRows: isMobile ? 14 : 20}}
                                                    onKeyDown={this.handleEditorKeyDown}
                                                />
                                            </Form.Item>
                                        </div>
                                        {previewOpen ? <div className='note-preview-pane' aria-label='Markdown 预览'>
                                            {previewHtml
                                                ? <div className='note-markdown-content'
                                                       dangerouslySetInnerHTML={{__html: previewHtml}}/>
                                                : <div className='note-md-preview-empty'>（暂无正文）</div>}
                                        </div> : null}
                                    </div>

                                    <footer className='note-editor-statusbar'>
                                        <span className='note-md-hint'>支持 Markdown：标题、粗体、列表、引用、代码块、表格、链接与图片</span>
                                        <span className='note-editor-count'>
                                            {countChars(content)} 字
                                            {!isMobile ? <span className='note-editor-shortcut'> · Ctrl/⌘ + S 保存</span> : null}
                                        </span>
                                    </footer>
                                </div>

                                <Drawer
                                    title='笔记设置'
                                    placement='right'
                                    width={isMobile ? '100%' : 440}
                                    open={settingsOpen}
                                    onClose={this.closeSettings}
                                    forceRender
                                    rootClassName='note-settings-drawer'
                                    extra={<Button type='primary' onClick={this.closeSettings}>完成</Button>}
                                >
                                    <div className='note-settings-tip'>目录、附件与加密等低频设置收在这里，正文编辑保持清爽。</div>
                                    <Form.Item label='原文链接' name='sourceUrl' rules={[{validator: validateSourceUrl}]}>
                                        <Input placeholder='可粘贴 https://... 或域名' maxLength={1024} allowClear
                                               prefix={<LinkOutlined/>}/>
                                    </Form.Item>
                                    <Form.Item label='附件' name='attachments'
                                               extra='支持 PDF、Word、压缩包等；正文图片会跟随笔记一起保存。'>
                                        <FieldUploadFile maxCount={20} listType='text' isPublic={false}/>
                                    </Form.Item>
                                    <Form.Item label='加密' name='encrypted' valuePropName='checked'
                                               extra='开启后仅加密正文（Markdown）；标题、目录、附件与原文链接保持明文，查看和编辑正文需输入密码。'>
                                        <Switch checkedChildren='加密' unCheckedChildren='不加密'/>
                                    </Form.Item>
                                    {encrypted ? this.renderPasswordFields() : null}
                                </Drawer>
                            </Form>}
                    </Spin>
                </div>
            </div>
        </Page>
    }
}
