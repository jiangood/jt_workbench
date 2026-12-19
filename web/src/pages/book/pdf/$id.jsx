import React from 'react'
import {Alert, Button, Space, Spin, message} from 'antd'
import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined'
import DownloadOutlined from '@ant-design/icons/DownloadOutlined'
import CheckOutlined from '@ant-design/icons/CheckOutlined'
import {HttpClient, UrlUtils, history} from '@jiangood/open-admin'
import {downloadBook} from '../download'

export const pageMeta = {layout: 'blank', title: '阅读 PDF'}

/** PDF 阅读页：使用浏览器内置 PDF 视图，保持与 EPUB 阅读页一致的工具栏与权限。 */
export default function PdfReadPage({params}) {
    const id = params?.id
    const [book, setBook] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [error, setError] = React.useState('')
    const [marking, setMarking] = React.useState(false)

    React.useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError('')
        HttpClient.get(`book/info/${id}`).then(rs => {
            if (cancelled) return
            const data = rs?.data
            if (!data) {
                setError('书籍不存在或已从网盘删除')
                setLoading(false)
                return
            }
            const fmt = String(data.format || (String(data.filename || '').toLowerCase().endsWith('.pdf') ? 'pdf' : '')).toLowerCase()
            if (fmt !== 'pdf') {
                history.replace(`/book/read/${data.id}`)
                return
            }
            setBook(data)
            setLoading(false)
            HttpClient.post(`book/reading/${data.id}`, null, null, {toastError: false, toastSuccess: false}).catch(() => {})
        }).catch(e => {
            if (cancelled) return
            setError(e?.message || '加载书籍失败')
            setLoading(false)
        })
        return () => { cancelled = true }
    }, [id])

    React.useEffect(() => {
        document.title = book?.title ? `${book.title} · 阅读` : '阅读 PDF'
    }, [book])

    const markRead = async () => {
        if (!book || marking) return
        setMarking(true)
        try {
            await HttpClient.post('book/update', {id: book.id, status: 'read'})
            setBook(prev => prev ? {...prev, status: 'read', progress: 100} : prev)
            message.success('已标记为已读')
        } catch {
            /* 错误提示由 HttpClient 统一处理 */
        } finally {
            setMarking(false)
        }
    }

    if (loading) {
        return <div style={{height: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center'}}>
            <Spin size='large' tip='正在加载 PDF…'/>
        </div>
    }
    if (error || !book) {
        return <div style={{height: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24}}>
            <Space direction='vertical' align='center'>
                <Alert type='error' showIcon message={error || '书籍不存在'}/>
                <Button onClick={() => history.push('/book/shelf')}>返回书架</Button>
            </Space>
        </div>
    }

    const pdfUrl = UrlUtils.contextPath(`/book/file/${encodeURIComponent(book.id)}${book.version ? `?v=${encodeURIComponent(book.version)}` : ''}`)
    return <div style={{height: '100dvh', display: 'flex', flexDirection: 'column', background: '#f5f5f5'}}>
        <div style={{
            height: 52,
            flex: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '0 12px',
            background: '#fff',
            borderBottom: '1px solid #f0f0f0',
        }}>
            <Button type='text' icon={<ArrowLeftOutlined/>} onClick={() => history.push('/book/shelf')} aria-label='返回书架'/>
            <div style={{flex: 1, minWidth: 0, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}} title={book.title}>
                {book.title || 'PDF'}
            </div>
            <Button
                icon={<CheckOutlined/>}
                loading={marking}
                disabled={book.status === 'read'}
                onClick={markRead}
            >
                {book.status === 'read' ? '已读' : '标记已读'}
            </Button>
            <Button icon={<DownloadOutlined/>} onClick={() => downloadBook(book)}>下载</Button>
        </div>
        <iframe
            title={book.title || 'PDF'}
            src={pdfUrl}
            style={{flex: 1, width: '100%', border: 0, background: '#fff'}}
        />
    </div>
}
