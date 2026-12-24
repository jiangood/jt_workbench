import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';

const TEXT_EXTS = new Set(['md', 'txt', 'json', 'lrc', 'csv', 'log', 'yml', 'yaml', 'xml', 'html', 'js', 'ts', 'css']);

const NETDISK_SORT_KEY = 'jt.netdisk.sort.v1';
const NETDISK_SORTS = [
    {key: 'name', label: '按名称', defaultDir: 'asc'},
    {key: 'time', label: '按修改时间', defaultDir: 'desc'},
    {key: 'size', label: '按大小', defaultDir: 'desc'},
];

function readStoredSort() {
    try {
        const raw = window.localStorage.getItem(NETDISK_SORT_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            const option = NETDISK_SORTS.find((item) => item.key === parsed?.key);
            if (option) {
                return {key: option.key, dir: parsed.dir === 'asc' ? 'asc' : 'desc'};
            }
        }
    } catch {
        /* 本地存储不可用时使用默认排序 */
    }
    return {key: 'name', dir: 'asc'};
}

function itemTimestamp(item) {
    const mtime = Number(item?.mtime);
    if (Number.isFinite(mtime) && mtime > 0) return mtime;
    if (item?.updateTime) {
        const parsed = Date.parse(String(item.updateTime).replace(' ', 'T'));
        if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
}

function sortItems(list, sort) {
    const factor = sort.dir === 'asc' ? 1 : -1;
    const nameCompare = (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-CN', {numeric: true, sensitivity: 'base'});
    return [...list].sort((a, b) => {
        const dirDiff = Number(!!b?.isDir) - Number(!!a?.isDir);
        if (dirDiff !== 0) return dirDiff;
        let primary = 0;
        if (sort.key === 'size') {
            primary = (Number(a?.size) || 0) - (Number(b?.size) || 0);
        } else if (sort.key === 'time') {
            primary = itemTimestamp(a) - itemTimestamp(b);
        } else {
            primary = nameCompare(a, b);
        }
        if (primary !== 0) return primary * factor;
        return nameCompare(a, b);
    });
}

function isTextFile(name) {
    const idx = String(name || '').lastIndexOf('.');
    if (idx < 0) return false;
    return TEXT_EXTS.has(String(name).slice(idx + 1).toLowerCase());
}

export default function NetdiskPage({status}) {
    const [dir, setDir] = useState('');
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [prompt, setPrompt] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [preview, setPreview] = useState(null);
    const [rowMenu, setRowMenu] = useState(null);
    const [sort, setSort] = useState(readStoredSort);
    const inputRef = useRef(null);

    useEffect(() => {
        try {
            window.localStorage.setItem(NETDISK_SORT_KEY, JSON.stringify(sort));
        } catch {
            /* 本地存储不可用时仅保留当前会话排序 */
        }
    }, [sort]);

    const sortedItems = useMemo(() => sortItems(items, sort), [items, sort]);

    const load = useCallback(async (targetDir = '', forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        const cacheKey = `netdisk_list_${targetDir || '__root__'}`;
        let hadCache = false;
        const cached = await api.cacheGet(cacheKey).catch(() => null);
        if (cached) {
            try {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed)) {
                    setItems(parsed);
                    hadCache = true;
                }
            } catch {
                /* 忽略损坏的目录缓存 */
            }
        }
        if (!forceRemote && hadCache) {
            setOffline(false);
            return;
        }
        setLoading(true);
        try {
            const list = await api.listDir(targetDir);
            const normalized = Array.isArray(list) ? list : [];
            setItems(normalized);
            setOffline(false);
            setError('');
            api.cacheSet(cacheKey, JSON.stringify(normalized)).catch(() => {});
        } catch (err) {
            if (hadCache) {
                setOffline(true);
                setError(`无法访问百度网盘，已加载本机缓存目录：${errorText(err)}`);
            } else {
                setItems([]);
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
        }
    }, [status?.authorized]);

    useEffect(() => {
        load(dir);
    }, [dir, status?.authorized]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3500);
        return () => window.clearTimeout(timer);
    }, [message]);

    const segments = dir ? dir.split('/') : [];

    const go = (nextDir) => {
        setItems([]);
        setDir(nextDir);
        setError('');
    };

    const goUp = () => {
        if (!dir) return;
        go(segments.slice(0, -1).join('/'));
    };

    useAndroidBack(() => {
        if (rowMenu) {
            setRowMenu(null);
            return true;
        }
        if (dir) {
            goUp();
            return true;
        }
        return false;
    }, {enabled: !!rowMenu || !!dir});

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

    const openItem = async (item) => {
        if (item.isDir) {
            go(item.path);
            return;
        }
        if (isTextFile(item.name)) {
            setError('');
            const cacheKey = `netdisk_text_${item.path}`;
            if (offline) {
                const cached = await api.cacheGet(cacheKey).catch(() => null);
                if (cached != null) {
                    setPreview({item, text: cached});
                    return;
                }
            }
            try {
                const text = await api.readText(item.path);
                setPreview({item, text: text ?? ''});
                api.cacheSet(cacheKey, text ?? '').catch(() => {});
            } catch (err) {
                const cached = await api.cacheGet(cacheKey).catch(() => null);
                if (cached != null) {
                    setOffline(true);
                    setPreview({item, text: cached});
                } else {
                    setError(errorText(err));
                }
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

    const pickAndUpload = () => {
        if (busy) return;
        setError('');
        setMessage('');
        if (inputRef.current) {
            inputRef.current.value = '';
            inputRef.current.click();
        }
    };

    const handleUploadInput = async (event) => {
        const files = Array.from(event.target.files || []);
        event.target.value = '';
        if (!files.length) return;
        setBusy('upload');
        let ok = 0;
        let failed = 0;
        let firstError = '';
        try {
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                setBusy(`upload:${i + 1}/${files.length}`);
                try {
                    await api.uploadFileBytes(dir, file);
                    ok += 1;
                } catch (err) {
                    failed += 1;
                    if (!firstError) firstError = errorText(err);
                }
            }
            if (ok > 0) {
                setMessage(failed > 0 ? `已上传 ${ok} 个文件，失败 ${failed} 个${firstError ? `（${firstError}）` : ''}` : `已上传 ${ok} 个文件`);
                await load(dir, true);
            } else {
                setError(`上传失败：${firstError || '未知错误'}`);
            }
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
                await load(dir, true);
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
                await load(dir, true);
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
                const nextItems = items.filter((row) => row.path !== item.path);
                setItems(nextItems);
                api.cacheSet(`netdisk_list_${dir || '__root__'}`, JSON.stringify(nextItems)).catch(() => {});
                setMessage('已删除');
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

            {offline ? <div className="banner warn">离线缓存模式：当前目录 / 预览内容来自本机缓存，联网后可刷新同步网盘。</div> : null}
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
                    <div className="netdisk-sort">
                        <div className="netdisk-sort-select-wrap">
                            <select
                                className="select netdisk-sort-select"
                                value={sort.key}
                                onChange={(e) => {
                                    const option = NETDISK_SORTS.find((item) => item.key === e.target.value);
                                    if (option) setSort({key: option.key, dir: option.defaultDir});
                                }}
                                aria-label="排序方式"
                            >
                                {NETDISK_SORTS.map((option) => (
                                    <option key={option.key} value={option.key}>{option.label}</option>
                                ))}
                            </select>
                            <span className="netdisk-sort-caret" aria-hidden="true">▾</span>
                        </div>
                        <button
                            type="button"
                            className="netdisk-sort-dir"
                            onClick={() => setSort((prev) => ({...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc'}))}
                            title={sort.dir === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序'}
                            aria-label={sort.dir === 'asc' ? '升序，点击切换为降序' : '降序，点击切换为升序'}
                        >
                            {sort.dir === 'asc' ? '↑' : '↓'}
                        </button>
                    </div>
                    <button className="btn" onClick={goUp} disabled={!dir || loading}>返回上级</button>
                    <button className="btn" onClick={() => load(dir, true)} disabled={loading}>刷新</button>
                    <button className="btn" onClick={createFolder} disabled={!!busy}>新建文件夹</button>
                    <button className="btn primary" onClick={pickAndUpload} disabled={!!busy}>
                        {String(busy).startsWith('upload') ? (busy === 'upload' ? '上传中…' : `上传 ${String(busy).slice(7)}…`) : '上传文件'}
                    </button>
                </div>
            </div>
            <input
                ref={inputRef}
                type="file"
                multiple
                className="hidden-file-input"
                onChange={handleUploadInput}
            />

            <div className="card flush netdisk-table-card">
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
                    ) : sortedItems.length === 0 ? (
                        <tr>
                            <td colSpan={4} className="table-empty">这个文件夹是空的</td>
                        </tr>
                    ) : sortedItems.map((item) => (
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
                                    <div className="row-menu-wrap">
                                        <button
                                            className="link-btn row-more-btn"
                                            aria-label={`${item.name} 的更多操作`}
                                            onClick={() => setRowMenu(rowMenu?.path === item.path ? null : item)}
                                        >
                                            ⋯
                                        </button>
                                        {rowMenu?.path === item.path ? (
                                            <div className="row-menu">
                                                {!item.isDir ? (
                                                    <button
                                                        disabled={busy === `download:${item.path}`}
                                                        onClick={() => {
                                                            setRowMenu(null);
                                                            downloadItem(item);
                                                        }}
                                                    >
                                                        {busy === `download:${item.path}` ? '下载中…' : '下载'}
                                                    </button>
                                                ) : null}
                                                <button onClick={() => {
                                                    setRowMenu(null);
                                                    renameItem(item);
                                                }}>重命名</button>
                                                <button className="danger" onClick={() => {
                                                    setRowMenu(null);
                                                    deleteItem(item);
                                                }}>删除</button>
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                            </td>
                        </tr>
                    ))}
                    </tbody>
                </table>
            </div>

            {rowMenu ? (
                <div className="row-menu-mask" onClick={() => setRowMenu(null)}/>
            ) : null}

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
