import UploadOutlined from '@ant-design/icons/UploadOutlined';
import {Upload, message} from 'antd';
import React from 'react';
import {HttpClient, UrlUtils} from '@jiangood/open-admin';

/** 笔记附件上传：对象存入统一对象存储（百度网盘），不依赖框架 sys-file/S3。 */
export default class NoteAttachmentUpload extends React.Component {

    state = {
        fileList: [],
        value: '',
        uploading: false,
    }

    componentDidMount() {
        this.syncFromValue(this.props.value)
    }

    componentDidUpdate(prevProps) {
        const prev = prevProps.value ?? ''
        const cur = this.props.value ?? ''
        if (cur !== prev && cur !== this.state.value) {
            this.syncFromValue(cur)
        }
    }

    syncFromValue(value) {
        const names = String(value || '').split(',').map(s => s.trim()).filter(Boolean)
        const existing = new Map(this.state.fileList.filter(f => f.objectName).map(f => [f.objectName, f]))
        const fileList = names.map((objectName, index) => {
            const old = existing.get(objectName)
            if (old) return old
            return {
                uid: objectName || String(index),
                name: objectName,
                objectName,
                status: 'done',
            }
        })
        this.setState({fileList, value: names.join(',')})
    }

    customRequest = async ({file, onSuccess, onError}) => {
        const fd = new FormData()
        fd.append('file', file)
        fd.append('isPublic', 'false')
        try {
            const rs = await HttpClient.post('note/upload', fd, null, {autoShowErrorMessage: false})
            if (!rs?.success || !rs?.data?.objectName) {
                throw new Error(rs?.message || '上传失败')
            }
            onSuccess?.(rs)
        } catch (err) {
            onError?.(err instanceof Error ? err : new Error(err?.message || '上传失败'))
            message.error(err?.message || '上传失败')
        }
    }

    handleChange = ({fileList, file}) => {
        if (file?.status === 'error') {
            message.error(file?.error?.message || file?.response?.message || '上传失败')
        }
        if (file?.status === 'done' && file?.response?.success) {
            message.success(`文件「${file.response.data?.name || file.name || ''}」上传成功`)
        }
        const next = []
        for (const item of fileList || []) {
            if (item.status === 'done') {
                const objectName = item.objectName || item.response?.data?.objectName
                if (!objectName) continue
                next.push({
                    ...item,
                    objectName,
                    name: item.name || item.response?.data?.name || objectName,
                })
            } else {
                next.push(item)
            }
        }
        const value = next.filter(item => item.status === 'done').map(item => item.objectName).join(',')
        this.setState({fileList: next, value})
        this.props.onChange?.(value)
    }

    handlePreview = (file) => {
        if (!file?.objectName) return
        window.open(UrlUtils.contextPath(`/api/note/file/${encodeURI(file.objectName)}`), '_blank', 'noopener,noreferrer')
    }

    render() {
        const maxCount = this.props.maxCount || 20
        const fileList = this.state.fileList || []
        return <Upload
            customRequest={this.customRequest}
            listType={this.props.listType || 'text'}
            fileList={fileList}
            onChange={this.handleChange}
            onPreview={this.handlePreview}
            accept={this.props.accept}
            multiple={false}
            maxCount={maxCount}
        >
            {fileList.length >= maxCount ? null : <span><UploadOutlined/> 选择文件</span>}
        </Upload>
    }
}
