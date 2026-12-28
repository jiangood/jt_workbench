import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Box from '@mui/material/Box';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import ArrowBackOutlinedIcon from '@mui/icons-material/ArrowBackOutlined';
import ArrowDownwardOutlinedIcon from '@mui/icons-material/ArrowDownwardOutlined';
import ArrowUpwardOutlinedIcon from '@mui/icons-material/ArrowUpwardOutlined';
import CloudUploadOutlinedIcon from '@mui/icons-material/CloudUploadOutlined';
import CreateOutlinedIcon from '@mui/icons-material/CreateOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import FolderOpenOutlinedIcon from '@mui/icons-material/FolderOpenOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import RefreshOutlinedIcon from '@mui/icons-material/RefreshOutlined';
import {save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';
import {BackSelect} from '../components/BackSelect.jsx';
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
    const [rowMenuAnchor, setRowMenuAnchor] = useState(null);
    const [sort, setSort] = useState(readStoredSort);
    const inputRef = useRef(null);
    const loadSeqRef = useRef(0);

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
        const seq = ++loadSeqRef.current;
        setError('');
        const cacheKey = `netdisk_list_${targetDir || '__root__'}`;
        let hadCache = false;
        const cached = await api.cacheGet(cacheKey).catch(() => null);
        if (seq !== loadSeqRef.current) return;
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
        if (seq !== loadSeqRef.current) return;
        if (!forceRemote && hadCache) {
            setOffline(false);
            return;
        }
        setLoading(true);
        try {
            const list = await api.listDir(targetDir);
            if (seq !== loadSeqRef.current) return;
            const normalized = Array.isArray(list) ? list : [];
            setItems(normalized);
            setOffline(false);
            setError('');
            api.cacheSet(cacheKey, JSON.stringify(normalized)).catch(() => {});
        } catch (err) {
            if (seq !== loadSeqRef.current) return;
            if (hadCache) {
                setOffline(true);
                setError(`无法访问百度网盘，已加载本机缓存目录：${errorText(err)}`);
            } else {
                setItems([]);
                setError(errorText(err));
            }
        } finally {
            if (seq === loadSeqRef.current) setLoading(false);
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
        loadSeqRef.current += 1;
        setItems([]);
        setLoading(false);
        setDir(nextDir);
        setError('');
    };

    const goUp = () => {
        if (!dir) return;
        go(segments.slice(0, -1).join('/'));
    };

    const closeRowMenu = () => {
        setRowMenu(null);
        setRowMenuAnchor(null);
    };

    useAndroidBack(() => {
        if (rowMenu) {
            closeRowMenu();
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

            {offline ? <div className="banner warn" role="status">离线缓存模式：当前目录 / 预览内容来自本机缓存，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}

            <div className="netdisk-toolbar">
                <Breadcrumbs className="netdisk-breadcrumb" aria-label="当前路径">
                    {segments.length === 0 ? (
                        <Typography variant="body2" color="text.primary" aria-current="page">全部文件</Typography>
                    ) : (
                        <Link
                            href="#"
                            underline="hover"
                            color="inherit"
                            onClick={(event) => {
                                event.preventDefault();
                                go('');
                            }}
                        >
                            全部文件
                        </Link>
                    )}
                    {segments.map((segment, index) => {
                        const last = index === segments.length - 1;
                        const path = segments.slice(0, index + 1).join('/');
                        return last ? (
                            <Typography
                                key={`${segment}-${index}`}
                                variant="body2"
                                color="text.primary"
                                aria-current="page"
                            >
                                {segment}
                            </Typography>
                        ) : (
                            <Link
                                key={`${segment}-${index}`}
                                href="#"
                                underline="hover"
                                color="inherit"
                                onClick={(event) => {
                                    event.preventDefault();
                                    go(path);
                                }}
                            >
                                {segment}
                            </Link>
                        );
                    })}
                </Breadcrumbs>
                <div className="toolbar-actions">
                    <div className="netdisk-sort">
                        <BackSelect
                            className="jt-select netdisk-sort-select"
                            size="small"
                            value={sort.key}
                            onChange={(event) => {
                                const option = NETDISK_SORTS.find((item) => item.key === event.target.value);
                                if (option) setSort({key: option.key, dir: option.defaultDir});
                            }}
                            inputProps={{'aria-label': '排序方式'}}
                        >
                            {NETDISK_SORTS.map((option) => (
                                <MenuItem key={option.key} value={option.key}>{option.label}</MenuItem>
                            ))}
                        </BackSelect>
                        <IconButton
                            size="small"
                            className="netdisk-sort-dir jt-icon-btn"
                            sx={{border: '1px solid', borderColor: 'divider'}}
                            onClick={() => setSort((prev) => ({...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc'}))}
                            title={sort.dir === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序'}
                            aria-label={sort.dir === 'asc' ? '升序，点击切换为降序' : '降序，点击切换为升序'}
                        >
                            {sort.dir === 'asc'
                                ? <ArrowUpwardOutlinedIcon fontSize="small"/>
                                : <ArrowDownwardOutlinedIcon fontSize="small"/>}
                        </IconButton>
                    </div>
                    <Button
                        variant="outlined"
                        size="small"
                        startIcon={<ArrowBackOutlinedIcon/>}
                        onClick={goUp}
                        disabled={!dir || loading}
                    >
                        上级
                    </Button>
                    <Button
                        variant="outlined"
                        size="small"
                        startIcon={<RefreshOutlinedIcon/>}
                        onClick={() => load(dir, true)}
                        disabled={loading}
                    >
                        刷新
                    </Button>
                    <Button
                        variant="outlined"
                        size="small"
                        startIcon={<CreateOutlinedIcon/>}
                        onClick={createFolder}
                        disabled={!!busy}
                    >
                        新建文件夹
                    </Button>
                    <Button
                        variant="contained"
                        size="small"
                        startIcon={String(busy).startsWith('upload')
                            ? <CircularProgress size={15} color="inherit" aria-hidden="true"/>
                            : <CloudUploadOutlinedIcon/>}
                        onClick={pickAndUpload}
                        disabled={!!busy}
                    >
                        {String(busy).startsWith('upload')
                            ? (busy === 'upload' ? '上传中…' : `上传 ${String(busy).slice(7)}…`)
                            : '上传文件'}
                    </Button>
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
                    <CircularProgress size={24} aria-hidden="true"/>
                    <span>加载中…</span>
                </div>
            ) : sortedItems.length === 0 ? (
                <div className="list-state">
                    <FolderOpenOutlinedIcon className="list-state-icon" aria-hidden="true"/>
                    <span>这个文件夹是空的</span>
                </div>
            ) : (
                <List className="netdisk-list">
                    {sortedItems.map((item) => (
                        <ListItemButton
                            key={item.path}
                            onClick={() => openItem(item)}
                        >
                            <ListItemIcon>
                                {item.isDir
                                    ? <FolderOutlinedIcon color="primary"/>
                                    : <DescriptionOutlinedIcon color="action"/>}
                            </ListItemIcon>
                            <ListItemText
                                primary={item.name}
                                secondary={`${item.isDir ? '文件夹' : formatBytes(item.size)}${item.updateTime ? ` · ${item.updateTime}` : ''}`}
                            />
                            <IconButton
                                size="small"
                                className="jt-more-btn"
                                aria-label={`${item.name} 的更多操作`}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    if (rowMenu?.path === item.path) {
                                        closeRowMenu();
                                    } else {
                                        setRowMenu(item);
                                        setRowMenuAnchor(event.currentTarget);
                                    }
                                }}
                            >
                                <MoreHorizIcon/>
                            </IconButton>
                        </ListItemButton>
                    ))}
                </List>
            )}

            <Menu
                open={!!rowMenu}
                anchorEl={rowMenuAnchor}
                onClose={closeRowMenu}
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
            >
                {rowMenu ? (
                    <>
                        <Box sx={{px: 2, py: 1, maxWidth: 240}}>
                            <Typography variant="subtitle2" noWrap>{rowMenu.name || '文件操作'}</Typography>
                            <Typography variant="caption" color="text.secondary" noWrap>
                                {rowMenu.isDir ? '文件夹' : formatBytes(rowMenu.size)}
                            </Typography>
                        </Box>
                        <Divider/>
                        {!rowMenu.isDir ? (
                            <MenuItem
                                disabled={busy === `download:${rowMenu.path}`}
                                onClick={() => {
                                    const item = rowMenu;
                                    closeRowMenu();
                                    if (item) downloadItem(item);
                                }}
                            >
                                {busy === `download:${rowMenu.path}` ? '下载中…' : '下载'}
                            </MenuItem>
                        ) : null}
                        <MenuItem
                            onClick={() => {
                                const item = rowMenu;
                                closeRowMenu();
                                if (item) renameItem(item);
                            }}
                        >
                            重命名
                        </MenuItem>
                        <MenuItem
                            sx={{color: 'error.main'}}
                            onClick={() => {
                                const item = rowMenu;
                                closeRowMenu();
                                if (item) deleteItem(item);
                            }}
                        >
                            删除
                        </MenuItem>
                        <MenuItem onClick={closeRowMenu}>取消</MenuItem>
                    </>
                ) : null}
            </Menu>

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
                footer={<Button color="inherit" onClick={() => setPreview(null)}>关闭</Button>}
            >
                <pre className="preview-box">{preview?.text || '（空文件）'}</pre>
            </Modal>
        </div>
    );
}
