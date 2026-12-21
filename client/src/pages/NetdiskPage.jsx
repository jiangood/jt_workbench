import React, {useCallback, useEffect, useState} from 'react';
import {open, save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';

const TEXT_EXTS = new Set(['md', 'txt', 'json', 'lrc', 'csv', 'log', 'yml', 'yaml', 'xml', 'html', 'js', 'ts', 'css']);

function isTextFile(name) {
    const idx = String(name || '').lastIndexOf('.');
    if (idx < 0) return false;
    return TEXT_EXTS.has(String(name).slice(idx + 1).toLowerCase());
}

export default function NetdiskPage({status}) {
    const [dir, setDir] = useState('');
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [prompt, setPrompt] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [preview, setPreview] = useState(null);

    const load = useCallback(async (targetDir = dir) => {
        if (!status?.authorized) return;
        setLoading(true);
        setError('');
        try {
            const list = await api.listDir(targetDir);
            setItems(Array.isArray(list) ? list : []);
        } catch (err) {
            setError(errorText(err));
            setItems([]);
        } finally {
            setLoading(false);
        }
    }, [dir, status?.authorized]);

    useEffect(() => {
        load(dir);
    }, [dir, status?.authorized]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3500);
        return () => window.clearTimeout(timer);
    }, [message]);

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>网盘管理</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                </div>
            </div>
        );
    }

    const segments = dir ? dir.split('/') : [];

    const go = (nextDir) => {
        setDir(nextDir);
        setError('');
    };

    const goUp = () => {
        if (!dir) return;
        go(segments.slice(0, -1).join('/'));
    };

    const openItem = async (item) => {
        if (item.isDir) {
            go(item.path);
            return;
        }
        if (isTextFile(item.name)) {
            setError('');
            try {
                const text = await api.readText(item.path);
                setPreview({item, text: text ?? ''});
            } catch (err) {
                setError(errorText(err));
            }
        }
    };

    const downloadItem = async (item) => {
        setError('');
        try {
            const target = await save({defaultPath: item.name});
            if (!target) return;
            setBusy(`download:${item.path}`);
            const result = await api.downloadToFile(item.path, target);
            setMessage(`已下载 ${item.name}（${formatBytes(result?.size)}）`);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy('');
        }
    };

    const pickAndUpload = async () => {
        setError('');
        setMessage('');
        try {
            const selected = await open({multiple: true, title: '选择要上传的文件'});
            if (!selected) return;
            const paths = Array.isArray(selected) ? selected : [selected];
            if (!paths.length) return;
            setBusy('upload');
            let ok = 0;
            for (const path of paths) {
                setBusy(`upload:${path}`);
                await api.uploadLocalFile(dir, path);
                ok++;
            }
            setMessage(`已上传 ${ok} 个文件`);
            await load(dir);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy('');
        }
    };

    const createFolder = () => {
        setPrompt({
            title: '新建文件夹',
            label: dir ? `在「${dir}」下创建` : '在应用根目录下创建',
            initialValue: '',
            confirmText: '创建',
            action: async (name) => {
                await api.mkdir(dir, name);
                setPrompt(null);
                setMessage('文件夹已创建');
                await load(dir);
            },
        });
    };

    const renameItem = (item) => {
        setPrompt({
            title: '重命名',
            label: item.name,
            initialValue: item.name,
            confirmText: '保存',
            action: async (name) => {
                await api.rename(item.path, name);
                setPrompt(null);
                setMessage('已重命名');
                await load(dir);
            },
        });
    };

    const deleteItem = (item) => {
        setConfirm({
            title: '删除文件',
            message: `确定删除「${item.name}」吗？${item.isDir ? '文件夹内的内容也会一并删除。' : ''}`,
            confirmText: '删除',
            action: async () => {
                await api.remove([item.path]);
                setConfirm(null);
                setMessage('已删除');
                await load(dir);
            },
        });
    };

    return (
        <div className="page-pad">
            <div className="page-header">
                <div>
                    <h2>网盘</h2>
                    <p className="muted">直接操作百度网盘 <code>{status.rootPath}</code> 目录。</p>
                </div>
            </div>

            {error ? <div className="banner error">{error}</div> : null}
            {message ? <div className="banner info">{message}</div> : null}

            <div className="toolbar">
                <div className="breadcrumb">
                    <button className="crumb" onClick={() => go('')}>全部文件</button>
                    {segments.map((segment, index) => (
                        <React.Fragment key={`${segment}-${index}`}>
                            <span className="crumb-sep">/</span>
                            <button
                                className="crumb"
                                onClick={() => go(segments.slice(0, index + 1).join('/'))}
                            >
                                {segment}
                            </button>
                        </React.Fragment>
                    ))}
                </div>
                <div className="toolbar-actions">
                    <button className="btn" onClick={goUp} disabled={!dir || loading}>返回上级</button>
                    <button className="btn" onClick={() => load(dir)} disabled={loading}>刷新</button>
                    <button className="btn" onClick={createFolder} disabled={!!busy}>新建文件夹</button>
                    <button className="btn primary" onClick={pickAndUpload} disabled={!!busy}>
                        {String(busy).startsWith('upload') ? '上传中…' : '上传文件'}
                    </button>
                </div>
            </div>

            <div className="card flush">
                <table className="table">
                    <thead>
                    <tr>
                        <th>名称</th>
                        <th style={{width: 110}}>大小</th>
                        <th style={{width: 170}}>修改时间</th>
                        <th style={{width: 190}}>操作</th>
                    </tr>
                    </thead>
                    <tbody>
                    {loading ? (
                        <tr>
                            <td colSpan={4} className="table-empty">加载中…</td>
                        </tr>
                    ) : items.length === 0 ? (
                        <tr>
                            <td colSpan={4} className="table-empty">这个文件夹是空的</td>
                        </tr>
                    ) : items.map((item) => (
                        <tr key={item.path}>
                            <td>
                                <button className="file-link" onClick={() => openItem(item)}>
                                    <span className={`file-icon ${item.isDir ? 'dir' : 'file'}`}>
                                        {item.isDir ? '▸' : '·'}
                                    </span>
                                    <span>{item.name}</span>
                                </button>
                            </td>
                            <td className="muted">{item.isDir ? '—' : formatBytes(item.size)}</td>
                            <td className="muted">{item.updateTime || '—'}</td>
                            <td>
                                <div className="row-actions">
                                    {!item.isDir ? (
                                        <button className="link-btn" onClick={() => downloadItem(item)}>
                                            {busy === `download:${item.path}` ? '下载中…' : '下载'}
                                        </button>
                                    ) : null}
                                    <button className="link-btn" onClick={() => renameItem(item)}>重命名</button>
                                    <button className="link-btn danger" onClick={() => deleteItem(item)}>删除</button>
                                </div>
                            </td>
                        </tr>
                    ))}
                    </tbody>
                </table>
            </div>

            <PromptModal
                open={!!prompt}
                title={prompt?.title}
                label={prompt?.label}
                initialValue={prompt?.initialValue}
                confirmText={prompt?.confirmText}
                onCancel={() => setPrompt(null)}
                onConfirm={prompt?.action}
            />
            <ConfirmModal
                open={!!confirm}
                title={confirm?.title}
                message={confirm?.message}
                confirmText={confirm?.confirmText}
                danger
                onCancel={() => setConfirm(null)}
                onConfirm={async () => {
                    try {
                        await confirm.action();
                    } catch (err) {
                        setConfirm(null);
                        setError(errorText(err));
                    }
                }}
            />
            <Modal
                open={!!preview}
                title={preview?.item?.name || '预览'}
                width={820}
                onClose={() => setPreview(null)}
                footer={<button className="btn" onClick={() => setPreview(null)}>关闭</button>}
            >
                <pre className="preview-box">{preview?.text || '（空文件）'}</pre>
            </Modal>
        </div>
    );
}
