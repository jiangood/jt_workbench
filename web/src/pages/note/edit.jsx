import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import BoldOutlined from '@ant-design/icons/BoldOutlined';
import CheckSquareOutlined from '@ant-design/icons/CheckSquareOutlined';
import CodeOutlined from '@ant-design/icons/CodeOutlined';
import CodeSandboxOutlined from '@ant-design/icons/CodeSandboxOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import EyeOutlined from '@ant-design/icons/EyeOutlined';
import FolderOutlined from '@ant-design/icons/FolderOutlined';
import FontSizeOutlined from '@ant-design/icons/FontSizeOutlined';
import ItalicOutlined from '@ant-design/icons/ItalicOutlined';
import LinkOutlined from '@ant-design/icons/LinkOutlined';
import LockOutlined from '@ant-design/icons/LockOutlined';
import MessageOutlined from '@ant-design/icons/MessageOutlined';
import MinusOutlined from '@ant-design/icons/MinusOutlined';
import OrderedListOutlined from '@ant-design/icons/OrderedListOutlined';
import PictureOutlined from '@ant-design/icons/PictureOutlined';
import SaveOutlined from '@ant-design/icons/SaveOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import StarFilled from '@ant-design/icons/StarFilled';
import StarOutlined from '@ant-design/icons/StarOutlined';
import StrikethroughOutlined from '@ant-design/icons/StrikethroughOutlined';
import TableOutlined from '@ant-design/icons/TableOutlined';
import UnlockOutlined from '@ant-design/icons/UnlockOutlined';
import UnorderedListOutlined from '@ant-design/icons/UnorderedListOutlined';
import {Button, Drawer, Dropdown, Form, Input, Modal, Select, Space, Spin, Switch, Tag, Tooltip, message} from 'antd'
import React from 'react'
import {HttpClient, Page, PageUtils, history} from '@jiangood/open-admin'
import NoteAttachmentUpload from './NoteAttachmentUpload'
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

export class NoteEditorPane extends React.Component {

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
        starred: false,
        uploadingImage: false,
        isMobile: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(max-width: 768px)').matches
            : false,
    }

    formRef = React.createRef()
    imageInputRef = React.createRef()
    autoSaveTimer = null
    mobileMediaQuery = null
    handleMobileChange = null
    session = 0
    /** 当前笔记密码：只在内存中保留，用于保存时重新加密 */
    password = ''

    componentDidMount() {
        if (typeof window.matchMedia === 'function') {
            this.mobileMediaQuery = window.matchMedia('(max-width: 768px)')
            this.handleMobileChange = e => this.setState({isMobile: e.matches})
            this.mobileMediaQuery.addEventListener('change', this.handleMobileChange)
        }
        window.addEventListener('keydown', this.handleKeyDown)
        window.addEventListener('beforeunload', this.handleBeforeUnload)

        if (this.props.embedded) {
            const id = this.props.noteId ? String(this.props.noteId) : null
            this.setState({id})
            this.loadFolders()
            if (id) {
                void this.loadDetail(id)
            } else {
                window.setTimeout(() => this.resetNewNote(this.props.folderId), 0)
            }
            return
        }

        const params = readQueryParams()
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

    componentDidUpdate(prevProps) {
        if (!this.props.embedded) return
        const prevId = prevProps.noteId ? String(prevProps.noteId) : null
        const nextId = this.props.noteId ? String(this.props.noteId) : null
        if (prevId !== nextId) {
            if (nextId && this.state.id === nextId) return
            void this.switchToNote(nextId)
            return
        }
        if (prevProps.newNoteKey !== this.props.newNoteKey && !nextId) {
            void this.switchToNote(null)
        }
    }

    componentWillUnmount() {
        this.clearAutoSave()
        this.mobileMediaQuery?.removeEventListener('change', this.handleMobileChange)
        window.removeEventListener('keydown', this.handleKeyDown)
        window.removeEventListener('beforeunload', this.handleBeforeUnload)
    }

    resetNewNote = (folderId) => {
        this.clearAutoSave()
        this.session += 1
        this.password = ''
        this.setState({
            id: null,
            loading: false,
            saving: false,
            unlocking: false,
            locked: false,
            originalEncrypted: false,
            encrypted: false,
            unlockPassword: '',
            lockedTitle: '',
            previewOpen: false,
            settingsOpen: false,
            content: '',
            dirty: false,
            starred: false,
            uploadingImage: false,
        }, () => {
            this.formRef.current?.resetFields()
            if (folderId) this.formRef.current?.setFieldsValue({folderId})
            if (!this.state.isMobile) {
                window.setTimeout(() => document.getElementById('note-title-input')?.focus(), 60)
            }
        })
    }

    switchToNote = async (nextId) => {
        this.clearAutoSave()
        if (this.state.dirty) {
            await this.handleAutoSave(false)
        }
        this.session += 1
        if (nextId) {
            this.setState({id: nextId, dirty: false, content: '', previewOpen: false, settingsOpen: false})
            await this.loadDetail(nextId)
        } else {
            this.resetNewNote(this.props.folderId)
        }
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
        const session = this.session
        this.setState({loading: true})
        try {
            const rs = await HttpClient.get(`note/info/${id}`)
            if (session !== this.session) return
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
                        if (session !== this.session) return
                        if (!ur.data) throw new Error('unlock failed')
                        this.password = remembered
                        this.fillForm(ur.data)
                        return
                    } catch {
                        if (session !== this.session) return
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
            if (session === this.session) this.setState({loading: false})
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
            starred: !!data.starred,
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

    clearAutoSave = () => {
        if (this.autoSaveTimer) {
            window.clearTimeout(this.autoSaveTimer)
            this.autoSaveTimer = null
        }
    }

    scheduleAutoSave = () => {
        this.clearAutoSave()
        const {id, dirty, locked, saving, encrypted, originalEncrypted} = this.state
        if ((!id && !this.props.embedded) || !dirty || locked || saving || encrypted !== originalEncrypted) return
        this.autoSaveTimer = window.setTimeout(() => {
            this.autoSaveTimer = null
            void this.handleAutoSave()
        }, 1500)
    }

    buildSavePayload = (values, originalEncrypted) => {
        const payload = {...values}
        delete payload.passwordConfirm
        payload.encrypted = !!values.encrypted
        if (originalEncrypted) {
            payload.password = this.password
            if (!payload.newPassword) delete payload.newPassword
        }
        return payload
    }

    handleSave = async () => {
        this.clearAutoSave()
        const session = this.session
        try {
            const values = await this.formRef.current?.validateFields()
            if (!values) return
            this.setState({saving: true})
            const {originalEncrypted} = this.state
            const payload = this.buildSavePayload(values, originalEncrypted)
            const url = values.id ? 'note/update' : 'note/create'
            const rs = await HttpClient.post(url, payload)
            if (session !== this.session) return
            const saved = rs?.data

            const effectivePassword = payload.newPassword
                || (originalEncrypted ? this.password : payload.password)
            const noteId = values.id || saved?.id
            if (payload.encrypted && noteId && effectivePassword) {
                rememberPassword(noteId, effectivePassword)
                this.password = effectivePassword
            } else if (!payload.encrypted && noteId) {
                forgetPassword(noteId)
            }
            if (this.props.embedded) {
                if (saved?.id) {
                    const patch = {id: saved.id}
                    if (!String(values.title || '').trim() && saved.title) patch.title = saved.title
                    this.formRef.current?.setFieldsValue(patch)
                    this.setState({id: saved.id})
                }
                message.success('已保存')
                this.setState({dirty: false})
                this.props.onSaved?.(saved)
            } else {
                if (values.id) {
                    message.success('已保存')
                }
                this.setState({dirty: false})
                history.push('/note')
            }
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
            if (session === this.session) this.setState({saving: false})
        }
    }

    /** 编辑停顿 1.5 秒后自动保存；内嵌工作区支持新建笔记自动创建（加密开关变化时等待手动确认密码） */
    handleAutoSave = async (notify = true) => {
        const {id, dirty, saving, locked, originalEncrypted, encrypted} = this.state
        if (!dirty || saving || locked || encrypted !== originalEncrypted) return
        if (!id && !this.props.embedded) return
        const session = this.session
        const rawValues = this.formRef.current?.getFieldsValue(true)
        if (!rawValues) return
        if (!id) {
            if (!String(rawValues.title || '').trim() && !String(rawValues.content || '').trim()) return
            try {
                await this.formRef.current?.validateFields(['sourceUrl'])
            } catch {
                return
            }
        } else {
            try {
                await this.formRef.current?.validateFields(['sourceUrl'])
            } catch {
                return
            }
        }
        const values = this.formRef.current?.getFieldsValue(true)
        if (!values) return
        const isNew = !id
        const payload = this.buildSavePayload(values, originalEncrypted)
        this.setState({saving: true})
        let needsReschedule = false
        try {
            const url = isNew ? 'note/create' : 'note/update'
            const rs = await HttpClient.post(url, payload, null, {autoShowErrorMessage: false})
            if (session !== this.session) return
            if (!rs?.success || rs?.data == null) return
            const saved = rs.data
            const noteId = isNew ? saved.id : id
            const patch = {}
            if (isNew) {
                payload.id = noteId
                patch.id = noteId
            }
            if (!String(payload.title || '').trim() && saved.title) {
                payload.title = saved.title
                patch.title = saved.title
            }
            if (Object.keys(patch).length) this.formRef.current?.setFieldsValue(patch)
            if (isNew) this.setState({id: noteId})
            const effectivePassword = payload.newPassword
                || (originalEncrypted ? this.password : payload.password)
            if (payload.encrypted && effectivePassword) {
                rememberPassword(noteId, effectivePassword)
                this.password = effectivePassword
            } else if (!payload.encrypted) forgetPassword(noteId)

            const currentValues = this.formRef.current?.getFieldsValue(true)
            const currentPayload = currentValues
                ? this.buildSavePayload(currentValues, originalEncrypted)
                : payload
            const stillDirty = JSON.stringify(currentPayload) !== JSON.stringify(payload)
            const latestEncrypted = currentValues
                ? !!currentValues.encrypted
                : payload.encrypted
            needsReschedule = stillDirty
            this.setState({
                originalEncrypted: payload.encrypted,
                encrypted: latestEncrypted,
                dirty: stillDirty,
            })
            if (notify) this.props.onSaved?.(saved)
            else this.props.onChanged?.()
        } catch {
            // 自动保存失败时保持未保存状态，手动保存时再展示错误
        } finally {
            if (session === this.session) {
                this.setState({saving: false}, () => {
                    if (needsReschedule && this.state.dirty) this.scheduleAutoSave()
                })
            }
        }
    }

    handleBack = () => {
        if (this.props.embedded && this.props.onBack) {
            this.props.onBack()
            return
        }
        if (this.state.dirty && !this.state.saving) {
            Modal.confirm({
                title: '放弃未保存的更改？',
                content: '返回后，本次修改将不会保存。',
                okText: '放弃修改',
                cancelText: '继续编辑',
                okButtonProps: {danger: true},
                onOk: () => {
                    this.clearAutoSave()
                    history.push('/note')
                },
            })
            return
        }
        this.clearAutoSave()
        history.push('/note')
    }

    togglePreview = () => {
        this.setState(prev => ({previewOpen: !prev.previewOpen}))
    }

    openSettings = () => this.setState({settingsOpen: true})

    closeSettings = () => this.setState({settingsOpen: false})

    setStarred = (starred) => {
        this.setState({starred: !!starred})
    }

    handleToggleStar = () => {
        const {id, starred} = this.state
        if (!id) return
        HttpClient.post('note/star', {id, starred: !starred}).then(rs => {
            if (!rs.data) return
            this.setState({starred: !!rs.data.starred})
            message.success(rs.data.starred ? '已加星' : '已取消加星')
            this.props.onChanged?.()
        })
    }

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
        }, () => this.scheduleAutoSave())
    }

    applyContent = (next, selectionStart, selectionEnd) => {
        this.formRef.current?.setFieldsValue({content: next})
        this.setState({content: next, dirty: true}, () => this.scheduleAutoSave())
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

    insertBlock = (block) => {
        const textarea = document.getElementById(CONTENT_EDITOR_ID)
        const content = this.state.content || ''
        const start = textarea?.selectionStart ?? content.length
        const end = textarea?.selectionEnd ?? content.length
        const before = content.slice(0, start)
        const after = content.slice(end)
        let prefix = ''
        if (before) {
            if (!before.endsWith('\n')) prefix = '\n\n'
            else if (!before.endsWith('\n\n')) prefix = '\n'
        }
        let suffix = ''
        if (after) {
            if (!after.startsWith('\n')) suffix = '\n\n'
            else if (!after.startsWith('\n\n')) suffix = '\n'
        }
        const insertion = `${prefix}${block}${suffix}`
        const next = `${before}${insertion}${after}`
        const cursor = before.length + prefix.length + block.length
        this.applyContent(next, cursor, cursor)
    }

    insertCodeBlock = () => {
        const textarea = document.getElementById(CONTENT_EDITOR_ID)
        const content = this.state.content || ''
        const start = textarea?.selectionStart ?? content.length
        const end = textarea?.selectionEnd ?? content.length
        const selected = content.slice(start, end) || '代码'
        this.insertBlock(`\`\`\`\n${selected}\n\`\`\``)
    }

    handlePickImage = () => {
        this.imageInputRef.current?.click()
    }

    handleImageChange = async (e) => {
        const files = Array.from(e.target.files || [])
        e.target.value = ''
        if (!files.length) return
        this.setState({uploadingImage: true})
        try {
            const snippets = []
            for (const file of files) {
                if (!file.type?.startsWith('image/')) {
                    message.warning(`「${file.name}」不是图片，已跳过`)
                    continue
                }
                const fd = new FormData()
                fd.append('file', file)
                fd.append('isPublic', 'true')
                const rs = await HttpClient.post('note/upload-image', fd, null, {autoShowErrorMessage: false})
                const objectName = rs?.data?.objectName
                if (!objectName) throw new Error('图片上传失败')
                const alt = (file.name || '图片').replace(/\.[^.]+$/, '').replace(/[\[\]]/g, '')
                snippets.push(`![${alt}](/api/note/file/${encodeURI(objectName)})`)
            }
            if (snippets.length) {
                this.insertBlock(snippets.join('\n\n'))
                message.success(`已插入 ${snippets.length} 张图片`)
            }
        } catch (err) {
            message.error(err?.message || '图片上传失败')
        } finally {
            this.setState({uploadingImage: false})
        }
    }

    handleEditorKeyDown = (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey) {
            const key = String(e.key || '').toLowerCase()
            if (key === 'b') {
                e.preventDefault()
                this.wrapSelection('**', '**', '粗体文字')
                return
            }
            if (key === 'i') {
                e.preventDefault()
                this.wrapSelection('*', '*', '斜体文字')
                return
            }
            if (key === 'k') {
                e.preventDefault()
                this.wrapSelection('[', '](https://)', '链接文字')
                return
            }
        }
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
        const {uploadingImage} = this.state
        const tools = [
            {
                key: 'heading', label: '标题', icon: <FontSizeOutlined/>,
                menu: {
                    items: [
                        {key: 'h1', label: '一级标题', onClick: () => this.prefixLines('# ', '标题')},
                        {key: 'h2', label: '二级标题', onClick: () => this.prefixLines('## ', '标题')},
                        {key: 'h3', label: '三级标题', onClick: () => this.prefixLines('### ', '标题')},
                    ],
                },
            },
            {key: 'bold', label: '粗体 (Ctrl+B)', icon: <BoldOutlined/>, action: () => this.wrapSelection('**', '**', '粗体文字')},
            {key: 'italic', label: '斜体 (Ctrl+I)', icon: <ItalicOutlined/>, action: () => this.wrapSelection('*', '*', '斜体文字')},
            {key: 'strike', label: '删除线', icon: <StrikethroughOutlined/>, action: () => this.wrapSelection('~~', '~~', '删除线文字')},
            {key: 'ul', label: '无序列表', icon: <UnorderedListOutlined/>, action: () => this.prefixLines('- ', '列表项')},
            {key: 'ol', label: '有序列表', icon: <OrderedListOutlined/>, action: () => this.prefixLines('1. ', '列表项')},
            {key: 'task', label: '待办', icon: <CheckSquareOutlined/>, action: () => this.prefixLines('- [ ] ', '待办事项')},
            {key: 'quote', label: '引用', icon: <MessageOutlined/>, action: () => this.prefixLines('> ', '引用内容')},
            {key: 'code', label: '行内代码', icon: <CodeOutlined/>, action: () => this.wrapSelection('`', '`', 'code')},
            {key: 'codeblock', label: '代码块', icon: <CodeSandboxOutlined/>, action: this.insertCodeBlock},
            {key: 'link', label: '链接 (Ctrl+K)', icon: <LinkOutlined/>, action: () => this.wrapSelection('[', '](https://)', '链接文字')},
            {
                key: 'image', label: '插入图片', icon: <PictureOutlined/>, loading: uploadingImage,
                action: this.handlePickImage,
            },
            {
                key: 'table', label: '插入表格', icon: <TableOutlined/>,
                action: () => this.insertBlock('| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |'),
            },
            {key: 'hr', label: '分割线', icon: <MinusOutlined/>, action: () => this.insertBlock('---')},
        ]
        return <>
            <div className='note-editor-toolbar' role='toolbar' aria-label='Markdown 格式'>
                {tools.map(tool => tool.menu
                    ? <Tooltip key={tool.key} title={tool.label}>
                        <Dropdown menu={tool.menu} trigger={['click']}>
                            <Button
                                type='text'
                                size='small'
                                icon={tool.icon}
                                aria-label={tool.label}
                                onMouseDown={e => e.preventDefault()}
                            />
                        </Dropdown>
                    </Tooltip>
                    : <Tooltip key={tool.key} title={tool.label}>
                        <Button
                            type='text'
                            size='small'
                            icon={tool.icon}
                            loading={tool.loading}
                            aria-label={tool.label}
                            onMouseDown={e => e.preventDefault()}
                            onClick={tool.action}
                        />
                    </Tooltip>)}
            </div>
            <input
                ref={this.imageInputRef}
                type='file'
                accept='image/*'
                multiple
                style={{display: 'none'}}
                onChange={this.handleImageChange}
            />
        </>
    }

    render() {
        const {
            id, loading, saving, locked, encrypted, folders, isMobile,
            previewOpen, settingsOpen, content, dirty, starred,
        } = this.state
        const isEdit = !!id
        const folderOptions = folders.map(f => ({label: f.name, value: f.id}))
        const title = locked ? '加密笔记' : (isEdit ? '编辑笔记' : '新增笔记')
        const previewHtml = previewOpen ? renderMarkdown(content) : ''
        const statusText = saving ? '保存中…' : (dirty ? '有未保存修改' : (isEdit ? '已保存' : '新笔记'))
        const previewLabel = previewOpen ? (isMobile ? '编辑' : '关闭预览') : '预览'

        const editorBody = <div className={`note-edit-page${this.props.embedded ? ' is-embedded' : ''}`}>
                <header className='note-editor-topbar'>
                    <div className='note-editor-topbar-left'>
                        {!this.props.embedded ? <Button type='text' icon={<ArrowLeftOutlined/>} onClick={this.handleBack}
                                aria-label='返回笔记列表'/> : null}
                        <span className='note-editor-heading'>{title}</span>
                        {!locked ? <span className={`note-editor-status${dirty ? ' is-dirty' : ''}`}>{statusText}</span> : null}
                    </div>
                    {!locked ? <div className='note-editor-topbar-actions'>
                        {isEdit ? <Tooltip title={starred ? '取消加星' : '加星'}>
                            <Button
                                icon={starred ? <StarFilled className='note-star-active'/> : <StarOutlined/>}
                                aria-label={starred ? '取消加星' : '加星'}
                                onClick={this.handleToggleStar}
                            />
                        </Tooltip> : null}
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
                                    <Form.Item name='title' className='note-title-item'>
                                        <Input
                                            id='note-title-input'
                                            className='note-title-input'
                                            variant='borderless'
                                            placeholder='标题（可选）'
                                            aria-label='笔记标题'
                                            autoComplete='off'
                                            maxLength={200}
                                        />
                                    </Form.Item>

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
                                        <NoteAttachmentUpload maxCount={20} listType='text' isPublic={false}/>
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
        return this.props.embedded ? editorBody : <Page padding={false}>{editorBody}</Page>
    }
}

export default function NoteEditPage() {
    return <NoteEditorPane/>
}
