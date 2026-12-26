import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
    IonActionSheet,
    IonBreadcrumb,
    IonBreadcrumbs,
    IonButton,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonSelect,
    IonSelectOption,
    IonSpinner,
} from '@ionic/react';
import {
    arrowBackOutline,
    arrowDownOutline,
    arrowUpOutline,
    cloudUploadOutline,
    createOutline,
    documentOutline,
    ellipsisHorizontal,
    folderOpenOutline,
    folderOutline,
    refreshOutline,
} from 'ionicons/icons';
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

            <div className="netdisk-toolbar">
                <IonBreadcrumbs className="netdisk-breadcrumb" aria-label="当前路径">
                    <IonBreadcrumb
                        active={segments.length === 0}
                        href="#"
                        onClick={(event) => {
                            event.preventDefault();
                            go('');
                        }}
                    >
                        全部文件
                    </IonBreadcrumb>
                    {segments.map((segment, index) => {
                        const last = index === segments.length - 1;
                        const path = segments.slice(0, index + 1).join('/');
                        return (
                            <IonBreadcrumb
                                key={`${segment}-${index}`}
                                active={last}
                                href={last ? undefined : '#'}
                                onClick={last ? undefined : (event) => {
                                    event.preventDefault();
                                    go(path);
                                }}
                            >
                                {segment}
                            </IonBreadcrumb>
                        );
                    })}
                </IonBreadcrumbs>
                <div className="toolbar-actions">
                    <div className="netdisk-sort">
                        <IonSelect
                            className="jt-select netdisk-sort-select"
                            value={sort.key}
                            onIonChange={(event) => {
                                const option = NETDISK_SORTS.find((item) => item.key === event.detail.value);
                                if (option) setSort({key: option.key, dir: option.defaultDir});
                            }}
                            aria-label="排序方式"
                            interface="popover"
                        >
                            {NETDISK_SORTS.map((option) => (
                                <IonSelectOption key={option.key} value={option.key}>{option.label}</IonSelectOption>
                            ))}
                        </IonSelect>
                        <IonButton
                            fill="outline"
                            size="small"
                            className="netdisk-sort-dir jt-icon-btn"
                            onClick={() => setSort((prev) => ({...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc'}))}
                            title={sort.dir === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序'}
                            aria-label={sort.dir === 'asc' ? '升序，点击切换为降序' : '降序，点击切换为升序'}
                        >
                            <IonIcon slot="icon-only" icon={sort.dir === 'asc' ? arrowUpOutline : arrowDownOutline}/>
                        </IonButton>
                    </div>
                    <IonButton fill="outline" size="small" onClick={goUp} disabled={!dir || loading}>
                        <IonIcon slot="start" icon={arrowBackOutline}/>
                        上级
                    </IonButton>
                    <IonButton fill="outline" size="small" onClick={() => load(dir, true)} disabled={loading}>
                        <IonIcon slot="start" icon={refreshOutline}/>
                        刷新
                    </IonButton>
                    <IonButton fill="outline" size="small" onClick={createFolder} disabled={!!busy}>
                        <IonIcon slot="start" icon={createOutline}/>
                        新建文件夹
                    </IonButton>
                    <IonButton size="small" onClick={pickAndUpload} disabled={!!busy}>
                        {String(busy).startsWith('upload')
                            ? <IonSpinner name="crescent" style={{width: 15, height: 15}}/>
                            : <IonIcon slot="start" icon={cloudUploadOutline}/>}
                        {String(busy).startsWith('upload') ? (busy === 'upload' ? '上传中…' : `上传 ${String(busy).slice(7)}…`) : '上传文件'}
                    </IonButton>
                </div>
            </div>
            <input
                ref={inputRef}
                type="file"
                multiple
                className="hidden-file-input"
                onChange={handleUploadInput}
            />

            {loading ? (
                <div className="list-state">
                    <IonSpinner name="crescent"/>
                    <span>加载中…</span>
                </div>
            ) : sortedItems.length === 0 ? (
                <div className="list-state">
                    <IonIcon icon={folderOpenOutline} aria-hidden="true"/>
                    <span>这个文件夹是空的</span>
                </div>
            ) : (
                <IonList inset className="netdisk-list">
                    {sortedItems.map((item) => (
                        <IonItem
                            key={item.path}
                            button
                            detail={false}
                            onClick={() => openItem(item)}
                        >
                            <IonIcon
                                slot="start"
                                icon={item.isDir ? folderOutline : documentOutline}
                                color={item.isDir ? 'primary' : 'medium'}
                                aria-hidden="true"
                            />
                            <IonLabel className="ion-text-wrap">
                                <h3>{item.name}</h3>
                                <p>
                                    {item.isDir ? '文件夹' : formatBytes(item.size)}
                                    {item.updateTime ? ` · ${item.updateTime}` : ''}
                                </p>
                            </IonLabel>
                            <IonButton
                                slot="end"
                                fill="clear"
                                color="medium"
                                size="small"
                                className="jt-more-btn"
                                aria-label={`${item.name} 的更多操作`}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    setRowMenu(rowMenu?.path === item.path ? null : item);
                                }}
                            >
                                <IonIcon slot="icon-only" icon={ellipsisHorizontal}/>
                            </IonButton>
                        </IonItem>
                    ))}
                </IonList>
            )}

            <IonActionSheet
                isOpen={!!rowMenu}
                header={rowMenu?.name || '文件操作'}
                subHeader={rowMenu ? (rowMenu.isDir ? '文件夹' : formatBytes(rowMenu.size)) : ''}
                buttons={rowMenu ? [
                    ...(!rowMenu.isDir ? [{
                        text: busy === `download:${rowMenu.path}` ? '下载中…' : '下载',
                        disabled: busy === `download:${rowMenu.path}`,
                        handler: () => {
                            const item = rowMenu;
                            setRowMenu(null);
                            if (item) downloadItem(item);
                        },
                    }] : []),
                    {
                        text: '重命名',
                        handler: () => {
                            const item = rowMenu;
                            setRowMenu(null);
                            if (item) renameItem(item);
                        },
                    },
                    {
                        text: '删除',
                        role: 'destructive',
                        handler: () => {
                            const item = rowMenu;
                            setRowMenu(null);
                            if (item) deleteItem(item);
                        },
                    },
                    {text: '取消', role: 'cancel'},
                ] : []}
                onDidDismiss={() => setRowMenu(null)}
            />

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
                footer={<IonButton fill="clear" onClick={() => setPreview(null)}>关闭</IonButton>}
            >
                <pre className="preview-box">{preview?.text || '（空文件）'}</pre>
            </Modal>
        </div>
    );
}
