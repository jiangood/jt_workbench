import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import EyeOutlined from '@ant-design/icons/EyeOutlined';
import LockOutlined from '@ant-design/icons/LockOutlined';
import UnlockOutlined from '@ant-design/icons/UnlockOutlined';
import {Button, Card, Form, Input, Modal, Select, Space, Spin, Switch, message} from 'antd'
import React from 'react'
import {FieldUploadFile, HttpClient, Page, PageUtils, history} from '@jiangood/open-admin'
import {validateSourceUrl} from './html'
import {renderMarkdown} from './markdown'
import {forgetPassword, getRememberedPassword, rememberPassword} from './unlock-store'
import './note.css'

export const pageMeta = {title: '笔记编辑'}

const PASSWORD_MIN = 4
const PASSWORD_MAX = 128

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
        const id = params.id ? String(params.id) : null
        const folderId = params.folderId ? String(params.folderId) : null
        this.setState({id})
        this.loadFolders()
        if (id) {
            this.loadDetail(id)
        } else if (folderId) {
            // 新建时预选目录
            setTimeout(() => this.formRef.current?.setFieldsValue({folderId}))
        }
    }

    componentWillUnmount() {
        this.mobileMediaQuery?.removeEventListener('change', this.handleMobileChange)
    }

    loadFolders = () => {
        HttpClient.get('admin/note/folders').then(rs => {
            this.setState({folders: rs.data || []})
        })
    }

    loadDetail = async (id) => {
        this.setState({loading: true})
        try {
            const rs = await HttpClient.get(`admin/note/info/${id}`)
            const data = rs.data
            if (!data) {
                message.error('笔记不存在或已删除')
                return
            }
            if (data.encrypted) {
                const remembered = getRememberedPassword(id)
                if (remembered) {
                    try {
                        const ur = await HttpClient.post('admin/note/unlock', {id, password: remembered},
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
        this.setState({encrypted, originalEncrypted: encrypted, locked: false}, () => {
            this.formRef.current?.setFieldsValue({
                id: data.id,
                title: data.title,
                folderId: data.folderId || undefined,
                content: data.content || '',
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
        HttpClient.post('admin/note/unlock', {id, password: unlockPassword}).then(rs => {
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

            const url = values.id ? 'admin/note/update' : 'admin/note/create'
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
            history.push('/note')
        } catch {
            // 校验失败或提交失败（HttpClient 已提示错误）时停留在当前页
        } finally {
            this.setState({saving: false})
        }
    }

    handleBack = () => {
        history.push('/note')
    }

    openPreview = () => {
        this.setState({previewOpen: true})
    }

    closePreview = () => {
        this.setState({previewOpen: false})
    }

    handleValuesChange = (changed) => {
        if (Object.prototype.hasOwnProperty.call(changed, 'encrypted')) {
            this.setState({encrypted: !!changed.encrypted})
        }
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

    render() {
        const {id, loading, saving, locked, encrypted, folders, isMobile, previewOpen} = this.state
        const isEdit = !!id
        const folderOptions = folders.map(f => ({label: f.name, value: f.id}))
        const title = locked ? '加密笔记' : (isEdit ? '编辑笔记' : '新增笔记')

        return <Page padding={false}>
            <div className='note-edit-page'>
                <Card
                    className='note-edit-card'
                    title={(
                        <Space>
                            <Button type='text' icon={<ArrowLeftOutlined/>} onClick={this.handleBack} aria-label='返回笔记列表'/>
                            <span>{title}</span>
                        </Space>
                    )}
                    extra={isMobile || locked ? null : (
                        <Space>
                            <Button icon={<EyeOutlined/>} onClick={this.openPreview}>预览</Button>
                            <Button onClick={this.handleBack}>取消</Button>
                            <Button type='primary' loading={saving} onClick={this.handleSave}>保存</Button>
                        </Space>
                    )}
                >
                    <Spin spinning={loading}>
                        {locked ? this.renderLocked() : (
                            <Form ref={this.formRef} labelCol={{flex: '70px'}} style={{maxWidth: 960}}
                                  onValuesChange={this.handleValuesChange}>
                                <Form.Item name='id' hidden>
                                    <Input/>
                                </Form.Item>
                                <Form.Item label='标题' name='title' rules={[{required: true, message: '请输入标题'}]}>
                                    <Input placeholder='请输入标题'/>
                                </Form.Item>
                                <Form.Item label='正文' name='content'
                                           extra={<span className='note-md-hint'>支持 Markdown：标题、粗体、列表、引用、代码块、表格、链接与图片</span>}>
                                    <Input.TextArea
                                        className='note-md-textarea'
                                        placeholder={'# 标题\n\n正文支持 Markdown 语法，例如：\n- 列表项\n**粗体** 与 `代码`'}
                                        autoSize={{minRows: isMobile ? 12 : 18, maxRows: 30}}
                                    />
                                </Form.Item>
                                <Form.Item label='目录' name='folderId'>
                                    <Select allowClear placeholder='未分类' options={folderOptions}/>
                                </Form.Item>
                                <Form.Item label='原文链接' name='sourceUrl' rules={[{validator: validateSourceUrl}]}>
                                    <Input placeholder='可粘贴 https://... 或域名' maxLength={1024} allowClear/>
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
                            </Form>
                        )}
                    </Spin>
                </Card>
                {isMobile && !locked && (
                    <div className='note-edit-actions'>
                        <Button icon={<EyeOutlined/>} onClick={this.openPreview}>预览</Button>
                        <Button onClick={this.handleBack}>取消</Button>
                        <Button type='primary' loading={saving} onClick={this.handleSave}>保存</Button>
                    </div>
                )}
            </div>
            <Modal
                title='Markdown 预览'
                open={previewOpen}
                onCancel={this.closePreview}
                footer={null}
                width={isMobile ? 'calc(100vw - 24px)' : 880}
                rootClassName='note-md-preview-modal'
                destroyOnHidden
            >
                {(() => {
                    const markdown = this.formRef.current?.getFieldValue('content') || ''
                    return markdown.trim()
                        ? <div className='note-markdown-content'
                               dangerouslySetInnerHTML={{__html: renderMarkdown(markdown)}}/>
                        : <div className='note-md-preview-empty'>（无正文）</div>
                })()}
            </Modal>
        </Page>
    }
}
