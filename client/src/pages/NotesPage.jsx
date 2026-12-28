import React, {useEffect, useMemo, useRef, useState} from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import CloseIcon from '@mui/icons-material/Close';
import CreateNewFolderOutlinedIcon from '@mui/icons-material/CreateNewFolderOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import RefreshIcon from '@mui/icons-material/Refresh';
import SearchOutlinedIcon from '@mui/icons-material/SearchOutlined';
import StarBorderIcon from '@mui/icons-material/StarBorder';
import StarIcon from '@mui/icons-material/Star';
import {api, errorText} from '../api.js';
import {CLOUD_PATHS, LEGACY_CLOUD_PATHS, readCloudText} from '../cloudData.js';
import {
    buildPlainNoteFile,
    emptyIndex,
    compareFolderOrder,
    folderDescendantIds,
    folderNameError,
    folderPathOf,
    folderTree,
    formatTime,
    newId,
    normalizeIndex,
    noteFilePath,
    nowLocalIso,
    parseNoteFile,
    safeSegment,
} from '../notes.js';
import {ConfirmModal, PasswordModal} from '../components/Modal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import NotesFoldersPage from './NotesFoldersPage.jsx';

const VIEW_ALL = 'all';
const VIEW_STARRED = '__starred__';
const VIEW_TRASH = '__trash__';

function isCustomFolder(view) {
    return view !== VIEW_ALL && view !== VIEW_STARRED && view !== VIEW_TRASH;
}

function makeDraft(note, content, opts = {}) {
    return {
        id: note?.id || null,
        title: note?.title || '',
        content: content ?? '',
        folderId: note?.folderId || null,
        encrypted: !!note?.encrypted,
        encryptedData: note?.encryptedData || null,
        innerPassword: opts.innerPassword || '',
        outerEnabled: !!opts.outerPassword,
        outerPassword: opts.outerPassword || '',
        starred: !!note?.starred,
        deletedAt: note?.deletedAt || null,
        createTime: note?.createTime || null,
        updateTime: note?.updateTime || null,
        dirty: false,
    };
}

async function decryptInner(encryptedData, password) {
    if (!encryptedData) throw new Error('缺少加密数据');
    const plain = await api.decrypt(encryptedData, password);
    let data;
    try {
        data = JSON.parse(plain);
    } catch {
        throw new Error('加密笔记数据损坏，无法解锁');
    }
    return data?.content ?? '';
}

export default function NotesPage({status}) {
    const [index, setIndex] = useState(emptyIndex());
    const [view, setView] = useState(VIEW_ALL);
    const [keyword, setKeyword] = useState('');
    const [loading, setLoading] = useState(false);
    const [openingId, setOpeningId] = useState('');
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [draft, setDraft] = useState(null);
    const [saving, setSaving] = useState(false);
    const [unlock, setUnlock] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [noteMenu, setNoteMenu] = useState(null);
    const [noteMenuAnchor, setNoteMenuAnchor] = useState(null);
    const [alert, setAlert] = useState(null);
    const [folderManagerOpen, setFolderManagerOpen] = useState(false);
    const titleInputRef = useRef(null);
    const bodyInputRef = useRef(null);
    const saveDraftRef = useRef(null);
    const focusTitleOnCreateRef = useRef(false);
    const editorActiveRef = useRef(false);

    const flash = (text) => setMessage(text);

    const closeNoteMenu = () => {
        setNoteMenu(null);
        setNoteMenuAnchor(null);
    };

    const guardDirty = (message, action) => {
        if (!draft?.dirty) {
            action();
            return;
        }
        setAlert({message, confirmText: '放弃修改', action});
    };

    const closeEditor = () => {
        guardDirty('当前笔记有未保存修改，确定返回列表吗？', () => {
            setUnlock(null);
            setDraft(null);
        });
    };

    useAndroidBack(() => {
        if (folderManagerOpen) {
            setFolderManagerOpen(false);
            return true;
        }
        if (noteMenu) {
            closeNoteMenu();
            return true;
        }
        if (draft) {
            closeEditor();
            return true;
        }
        if (view !== VIEW_ALL) {
            setView(VIEW_ALL);
            return true;
        }
        return false;
    }, {enabled: folderManagerOpen || !!noteMenu || !!draft || view !== VIEW_ALL});

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3500);
        return () => window.clearTimeout(timer);
    }, [message]);

    const loadIndex = async (forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        let cached = null;
        try {
            const rawCache = await api.syncReadText(CLOUD_PATHS.notesIndex);
            if (rawCache) {
                cached = rawCache;
                setIndex(normalizeIndex(JSON.parse(rawCache)));
            }
        } catch {
            /* 忽略本地同步盘读取失败或损坏 */
            cached = null;
        }
        if (!forceRemote && cached) {
            setOffline(false);
            return;
        }
        setLoading(true);
        try {
            const raw = await readCloudText(CLOUD_PATHS.notesIndex, LEGACY_CLOUD_PATHS.notesIndex);
            let next;
            if (raw == null || !raw.trim()) {
                next = emptyIndex();
            } else if (raw.trim().startsWith('v1:')) {
                throw new Error('笔记索引被外层加密，当前版本暂不支持读取');
            } else {
                next = normalizeIndex(JSON.parse(raw));
            }
            setIndex(next);
            setOffline(false);
            setError('');
        } catch (err) {
            if (cached) {
                setOffline(true);
                setError(`无法访问百度网盘，已加载本地同步文件列表：${errorText(err)}`);
            } else {
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        if (status?.authorized) {
            loadIndex();
        } else {
            setIndex(emptyIndex());
            setDraft(null);
            setError('');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const saveIndex = async (next) => {
        const normalized = normalizeIndex(next);
        normalized.updatedAt = Date.now();
        await api.writeText(CLOUD_PATHS.notesIndex, JSON.stringify(normalized));
        setIndex(normalized);
        setOffline(false);
        return normalized;
    };

    const applyDraft = (note, content, opts = {}) => {
        setUnlock(null);
        setDraft(makeDraft(note, content, opts));
        setError('');
    };

    const fetchAndOpen = async (note, opts = {}) => {
        setOpeningId(note.id);
        try {
            let text = null;
            try {
                text = await api.readText(noteFilePath(note.file));
                if (text == null) throw new Error('笔记文件不存在');
                setOffline(false);
            } catch (netErr) {
                const cached = await api.syncReadText(noteFilePath(note.file)).catch(() => null);
                if (cached != null) {
                    text = cached;
                    setOffline(true);
                    setError(`无法访问百度网盘，已打开本地同步文件：${errorText(netErr)}`);
                } else {
                    throw netErr;
                }
            }

            if (text.startsWith('v1:')) {
                if (!opts.outerPassword) {
                    setUnlock({note, kind: 'outer', raw: text, opts});
                    return;
                }
                const plain = await api.decrypt(text, opts.outerPassword);
                let payload;
                try {
                    payload = JSON.parse(plain);
                } catch {
                    throw new Error('加密笔记文件内容损坏，无法解锁');
                }
                const fileMeta = payload?.meta && typeof payload.meta === 'object' ? payload.meta : {};
                const mergedNote = {...note, ...fileMeta};
                const content = payload?.content ?? '';
                if (mergedNote.encrypted && !opts.innerPassword) {
                    setUnlock({note: mergedNote, kind: 'inner', opts: {...opts, content}});
                    return;
                }
                if (mergedNote.encrypted) {
                    const finalContent = opts.innerContent ?? content;
                    applyDraft(mergedNote, finalContent, opts);
                } else {
                    applyDraft(mergedNote, content, opts);
                }
                return;
            }

            const parsed = parseNoteFile(text);
            if (note.encrypted) {
                if (!opts.innerPassword) {
                    setUnlock({note, kind: 'inner', opts});
                    return;
                }
                const content = opts.innerContent ?? '';
                applyDraft(note, content, opts);
            } else {
                applyDraft(note, parsed.content, opts);
            }
        } finally {
            setOpeningId('');
        }
    };

    const openNote = async (note) => {
        if (!note) return;
        const proceed = async () => {
            setError('');
            if (note.encrypted) {
                setUnlock({note, kind: 'inner', opts: {}});
                return;
            }
            try {
                await fetchAndOpen(note, {});
            } catch (err) {
                setError(errorText(err));
            }
        };
        guardDirty('当前笔记有未保存修改，确定切换吗？', () => {
            void proceed();
        });
    };

    const submitUnlock = async (password) => {
        const current = unlock;
        if (!current) return;
        if (current.kind === 'inner') {
            const content = await decryptInner(current.note.encryptedData, password);
            await fetchAndOpen(current.note, {
                ...current.opts,
                innerPassword: password,
                innerContent: content,
            });
        } else if (current.kind === 'outer') {
            await fetchAndOpen(current.note, {
                ...current.opts,
                outerPassword: password,
            });
        }
    };

    const createNote = () => {
        const folderId = isCustomFolder(view) ? view : null;
        if (view === VIEW_TRASH) setView(VIEW_ALL);
        setUnlock(null);
        setError('');
        focusTitleOnCreateRef.current = true;
        setDraft({
            id: null,
            title: '',
            content: '',
            folderId,
            encrypted: false,
            encryptedData: null,
            innerPassword: '',
            outerEnabled: false,
            outerPassword: '',
            starred: false,
            deletedAt: null,
            createTime: null,
            updateTime: null,
            dirty: false,
        });
    };

    const newNote = () => {
        guardDirty('当前笔记有未保存修改，确定新建吗？', createNote);
    };

    const patchDraft = (patch) => {
        setDraft((prev) => (prev ? {...prev, ...patch, dirty: patch.dirty ?? true} : prev));
    };

    const saveDraft = async () => {
        if (!draft || draft.deletedAt || saving) return;
        if (draft.id && !draft.dirty) return;
        setError('');
        setMessage('');
        if (draft.encrypted && (draft.innerPassword || '').trim().length < 4) {
            setError('加密笔记密码至少 4 位');
            return;
        }
        if (draft.outerEnabled && (draft.outerPassword || '').trim().length < 4) {
            setError('外层加密密码至少 4 位');
            return;
        }
        setSaving(true);
        try {
            const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
            const id = draft.id || newId();
            const existing = currentIndex.notes[id] || null;
            const now = nowLocalIso();
            const title = draft.title.trim() || '无标题笔记';
            const folderId = draft.folderId || null;
            const folderPath = folderId ? folderPathOf(currentIndex.folders, folderId) : '';
            const fileName = `${safeSegment(title, '无标题')}-${id.slice(0, 8)}.md`;
            const relPath = folderPath ? `笔记/${folderPath}/${fileName}` : `笔记/${fileName}`;
            const fileKey = `baidu:${relPath}`;

            let meta = {...(existing || {})};
            meta = {
                ...meta,
                id,
                title,
                folderId,
                readState: meta.readState ?? 0,
                category: meta.category ?? null,
                sourceType: meta.sourceType ?? null,
                sourceTopicId: meta.sourceTopicId ?? null,
                sourceUrl: meta.sourceUrl ?? null,
                attachments: meta.attachments ?? null,
                encrypted: !!draft.encrypted,
                encryptedData: null,
                starred: meta.starred ?? false,
                deletedAt: meta.deletedAt ?? null,
                createTime: meta.createTime ?? now,
                updateTime: now,
                file: fileKey,
            };

            let contentToStore = draft.content;
            if (draft.encrypted) {
                const payload = JSON.stringify({content: draft.content});
                meta.encryptedData = await api.encrypt(payload, draft.innerPassword.trim());
                contentToStore = '';
            }

            let fileText;
            if (draft.outerEnabled) {
                const payload = JSON.stringify({meta, content: contentToStore});
                fileText = await api.encrypt(payload, draft.outerPassword.trim());
            } else {
                fileText = buildPlainNoteFile(meta, contentToStore);
            }

            await api.writeText(relPath, fileText);
            const oldRel = existing?.file ? noteFilePath(existing.file) : '';
            if (oldRel && oldRel !== relPath) {
                try {
                    await api.remove([oldRel]);
                } catch {
                    /* 旧文件清理失败不阻断保存 */
                }
            }
            currentIndex.notes[id] = meta;
            const savedIndex = await saveIndex(currentIndex);
            setIndex(savedIndex);
            setDraft((prev) => ({
                ...(prev || {}),
                ...makeDraft(meta, draft.content, {
                    innerPassword: draft.innerPassword,
                    outerPassword: draft.outerEnabled ? draft.outerPassword : '',
                }),
                dirty: false,
            }));
            setMessage('笔记已保存到百度网盘');
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
        }
    };

    saveDraftRef.current = saveDraft;
    editorActiveRef.current = !!draft && !folderManagerOpen;

    useEffect(() => {
        if (!draft || !focusTitleOnCreateRef.current) return;
        focusTitleOnCreateRef.current = false;
        const el = titleInputRef.current;
        if (!el) return;
        el.focus();
        el.select();
    }, [draft]);

    useEffect(() => {
        const onKeyDown = (event) => {
            if (!editorActiveRef.current) return;
            if (document.querySelector('.MuiDialog-root')) return;
            if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
            if (String(event.key || '').toLowerCase() !== 's') return;
            event.preventDefault();
            void saveDraftRef.current?.();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    const toggleStar = async (noteId) => {
        if (!noteId) {
            setError('请先保存笔记');
            return;
        }
        setError('');
        try {
            const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
            const meta = currentIndex.notes[noteId];
            if (!meta) return;
            meta.starred = !meta.starred;
            meta.updateTime = nowLocalIso();
            const saved = await saveIndex(currentIndex);
            setDraft((prev) => (prev?.id === noteId
                ? {...prev, starred: meta.starred, updateTime: meta.updateTime}
                : prev));
            flash(meta.starred ? '已加星' : '已取消加星');
            void saved;
        } catch (err) {
            setError(errorText(err));
        }
    };

    const moveToTrash = () => {
        if (!draft?.id) return;
        const proceed = async () => {
            setError('');
            try {
                const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
                const meta = currentIndex.notes[draft.id];
                if (!meta) return;
                const now = nowLocalIso();
                meta.deletedAt = now;
                meta.updateTime = now;
                await saveIndex(currentIndex);
                setDraft((prev) => (prev?.id === draft.id
                    ? {...prev, deletedAt: now, updateTime: now, dirty: false}
                    : prev));
                flash('已移入回收站');
            } catch (err) {
                setError(errorText(err));
            }
        };
        guardDirty('当前笔记有未保存修改，确定移入回收站并放弃修改吗？', () => {
            void proceed();
        });
    };

    const restoreNote = async (noteId) => {
        if (!noteId) return;
        setError('');
        try {
            const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
            const meta = currentIndex.notes[noteId];
            if (!meta) return;
            meta.deletedAt = null;
            meta.updateTime = nowLocalIso();
            await saveIndex(currentIndex);
            setDraft((prev) => (prev?.id === noteId
                ? {...prev, deletedAt: null, updateTime: meta.updateTime}
                : prev));
            flash('已从回收站恢复');
        } catch (err) {
            setError(errorText(err));
        }
    };

    const purgeNote = async (noteId) => {
        if (!noteId) return;
        setError('');
        try {
            const meta = index.notes[noteId];
            const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
            delete currentIndex.notes[noteId];
            await saveIndex(currentIndex);
            if (meta?.file) {
                try {
                    await api.remove([noteFilePath(meta.file)]);
                } catch {
                    /* 忽略文件清理失败 */
                }
            }
            if (draft?.id === noteId) setDraft(null);
            flash('已彻底删除笔记');
        } catch (err) {
            setError(errorText(err));
        }
    };

    const mutateFolders = async (mutator) => {
        const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
        await mutator(currentIndex);
        return saveIndex(currentIndex);
    };

    const createFolderRecord = async (name, parentId = null) => {
        const trimmed = String(name ?? '').trim();
        const parent = parentId || null;
        await mutateFolders((currentIndex) => {
            if (parent && !currentIndex.folders.some((folder) => folder.id === parent)) {
                throw new Error('上级文件夹不存在');
            }
            const conflict = folderNameError(currentIndex.folders, trimmed, parent);
            if (conflict) throw new Error(conflict);
            const siblings = currentIndex.folders.filter((folder) => (folder.parentId || null) === parent);
            const seq = siblings.length;
            currentIndex.folders.push({id: newId(), name: trimmed, parentId: parent, seq});
        });
        return trimmed;
    };

    const renameFolderRecord = async (folderId, name) => {
        const trimmed = String(name ?? '').trim();
        await mutateFolders((currentIndex) => {
            const folder = currentIndex.folders.find((item) => item.id === folderId);
            if (!folder) throw new Error('文件夹不存在');
            const conflict = folderNameError(currentIndex.folders, trimmed, folder.parentId || null, folderId);
            if (conflict) throw new Error(conflict);
            folder.name = trimmed;
        });
        return trimmed;
    };

    const moveFolderRecord = async (folderId, parentId = null) => {
        const targetParent = parentId || null;
        await mutateFolders((currentIndex) => {
            const folder = currentIndex.folders.find((item) => item.id === folderId);
            if (!folder) throw new Error('文件夹不存在');
            if (targetParent) {
                if (targetParent === folderId) throw new Error('不能将文件夹移动到自身');
                if (!currentIndex.folders.some((item) => item.id === targetParent)) {
                    throw new Error('目标文件夹不存在');
                }
                if (folderDescendantIds(currentIndex.folders, folderId).has(targetParent)) {
                    throw new Error('不能将文件夹移动到自己的子文件夹中');
                }
            }
            if ((folder.parentId || null) === targetParent) return;
            const conflict = folderNameError(
                currentIndex.folders,
                folder.name || '未命名文件夹',
                targetParent,
                folderId,
            );
            if (conflict) throw new Error(conflict);
            folder.parentId = targetParent;
            folder.seq = currentIndex.folders.filter((item) => item.id !== folderId && (item.parentId || null) === targetParent).length;
        });
    };

    const reorderFolderRecord = async (folderId, offset) => {
        await mutateFolders((currentIndex) => {
            const folder = currentIndex.folders.find((item) => item.id === folderId);
            if (!folder) throw new Error('文件夹不存在');
            const parentId = folder.parentId || null;
            const siblings = currentIndex.folders
                .filter((item) => (item.parentId || null) === parentId)
                .sort(compareFolderOrder);
            const index = siblings.findIndex((item) => item.id === folderId);
            const targetIndex = index + (Number(offset) || 0);
            if (index < 0 || targetIndex < 0 || targetIndex >= siblings.length) return;
            const target = siblings[targetIndex];
            const currentSeq = folder.seq;
            folder.seq = target.seq;
            target.seq = currentSeq;
        });
    };

    const removeFolderRecord = async (folderId) => {
        let removed = null;
        await mutateFolders((currentIndex) => {
            removed = currentIndex.folders.find((folder) => folder.id === folderId) || null;
            if (!removed) throw new Error('文件夹不存在');
            currentIndex.folders = currentIndex.folders.filter((folder) => folder.id !== folderId);
            const parentId = removed.parentId || null;
            const promoted = currentIndex.folders
                .filter((folder) => (folder.parentId || null) === folderId)
                .sort(compareFolderOrder);
            let nextSeq = currentIndex.folders.filter((folder) => (folder.parentId || null) === parentId).length;
            for (const folder of promoted) {
                folder.parentId = parentId;
                folder.seq = nextSeq++;
            }
            for (const meta of Object.values(currentIndex.notes)) {
                if (meta && meta.folderId === folderId) meta.folderId = null;
            }
        });
        if (view === folderId) setView(VIEW_ALL);
        if (draft?.folderId === folderId) {
            setDraft((prev) => (prev ? {...prev, folderId: null, dirty: prev.dirty} : prev));
        }
    };

    const notes = useMemo(() => {
        const list = Object.values(index.notes || {})
            .filter((note) => note && note.id)
            .filter((note) => {
                if (view === VIEW_TRASH) return !!note.deletedAt;
                if (note.deletedAt) return false;
                if (view === VIEW_STARRED) return !!note.starred;
                if (isCustomFolder(view)) return note.folderId === view;
                return true;
            })
            .filter((note) => {
                const kw = keyword.trim().toLowerCase();
                if (!kw) return true;
                const haystack = `${note.title || ''} ${draft?.id === note.id ? draft.content || '' : ''}`.toLowerCase();
                return haystack.includes(kw);
            });
        list.sort((a, b) => String(b.updateTime || '').localeCompare(String(a.updateTime || '')));
        return list;
    }, [index, view, keyword, draft?.id, draft?.content]);

    const folderItems = useMemo(() => folderTree(index.folders), [index.folders]);
    const folders = useMemo(() => folderItems.map((item) => item.folder), [folderItems]);

    const countForFolder = (folderId) =>
        Object.values(index.notes || {}).filter((note) => note && !note.deletedAt && note.folderId === folderId).length;
    const activeCount = Object.values(index.notes || {}).filter((note) => note && !note.deletedAt).length;
    const starredCount = Object.values(index.notes || {}).filter((note) => note && !note.deletedAt && note.starred).length;
    const trashCount = Object.values(index.notes || {}).filter((note) => note && note.deletedAt).length;

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>笔记</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                </div>
            </div>
        );
    }

    const readOnly = !!draft?.deletedAt;

    if (folderManagerOpen) {
        return (
            <NotesFoldersPage
                index={index}
                onBack={() => setFolderManagerOpen(false)}
                onCreate={createFolderRecord}
                onRename={renameFolderRecord}
                onMove={moveFolderRecord}
                onReorder={reorderFolderRecord}
                onDelete={removeFolderRecord}
            />
        );
    }

    return (
        <div className={`notes-layout ${draft ? 'editing' : ''}`}>
            <aside className="notes-sidebar">
                <div className="side-title">笔记</div>
                <div className="notes-side-filters">
                    <Button
                        variant="text"
                        color="inherit"
                        className={`side-item ${view === VIEW_ALL ? 'active' : ''}`}
                        aria-pressed={view === VIEW_ALL}
                        onClick={() => setView(VIEW_ALL)}
                    >
                        <span className="side-item-inner">
                            <span className="side-item-label">
                                <DescriptionOutlinedIcon fontSize="small" aria-hidden="true"/>
                                <span>全部笔记</span>
                            </span>
                            <span className="side-count">{activeCount}</span>
                        </span>
                    </Button>
                    <Button
                        variant="text"
                        color="inherit"
                        className={`side-item ${view === VIEW_STARRED ? 'active' : ''}`}
                        aria-pressed={view === VIEW_STARRED}
                        onClick={() => setView(VIEW_STARRED)}
                    >
                        <span className="side-item-inner">
                            <span className="side-item-label">
                                {view === VIEW_STARRED
                                    ? <StarIcon fontSize="small" aria-hidden="true"/>
                                    : <StarBorderIcon fontSize="small" aria-hidden="true"/>}
                                <span>加星</span>
                            </span>
                            <span className="side-count">{starredCount}</span>
                        </span>
                    </Button>
                    <Button
                        variant="text"
                        color="inherit"
                        className={`side-item ${view === VIEW_TRASH ? 'active' : ''}`}
                        aria-pressed={view === VIEW_TRASH}
                        onClick={() => setView(VIEW_TRASH)}
                    >
                        <span className="side-item-inner">
                            <span className="side-item-label">
                                <DeleteOutlineIcon fontSize="small" aria-hidden="true"/>
                                <span>回收站</span>
                            </span>
                            <span className="side-count">{trashCount}</span>
                        </span>
                    </Button>
                </div>

                <div className="notes-folder-section">
                    <div className="side-title row">
                        <span>文件夹</span>
                        <IconButton
                            size="small"
                            className="side-title-btn"
                            onClick={() => setFolderManagerOpen(true)}
                            title="统一管理文件夹"
                            aria-label="管理文件夹"
                        >
                            <CreateNewFolderOutlinedIcon fontSize="small" aria-hidden="true"/>
                        </IconButton>
                    </div>
                    <div className="folder-list">
                        {folderItems.length === 0 ? (
                            <div className="side-empty">暂无文件夹</div>
                        ) : folderItems.map(({folder, depth, path}) => {
                            const active = view === folder.id;
                            return (
                                <Button
                                    key={folder.id}
                                    variant="text"
                                    color="inherit"
                                    className={`side-item side-folder-item ${active ? 'active' : ''}`}
                                    style={{'--folder-indent': `${8 + depth * 14}px`}}
                                    aria-current={active ? 'true' : undefined}
                                    title={path}
                                    onClick={() => setView(folder.id)}
                                >
                                    <span className="side-item-inner">
                                        <span className="side-item-label">
                                            <FolderOutlinedIcon fontSize="small" aria-hidden="true"/>
                                            <span className="side-item-text">{folder.name || '未命名文件夹'}</span>
                                        </span>
                                        <span className="side-count">{countForFolder(folder.id)}</span>
                                    </span>
                                </Button>
                            );
                        })}
                    </div>
                </div>
            </aside>

            <section className="notes-list">
                <div className="list-toolbar">
                    <TextField
                        className="jt-searchbar notes-search"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value || '')}
                        placeholder="搜索标题或内容"
                        onKeyDown={(event) => {
                            if (event.key === 'Escape' && keyword) {
                                event.preventDefault();
                                setKeyword('');
                            }
                        }}
                        slotProps={{
                            htmlInput: {'aria-label': '搜索标题或内容'},
                            input: {
                                startAdornment: (
                                    <InputAdornment position="start">
                                        <SearchOutlinedIcon fontSize="small"/>
                                    </InputAdornment>
                                ),
                                endAdornment: keyword ? (
                                    <InputAdornment position="end">
                                        <IconButton
                                            size="small"
                                            className="notes-search-clear"
                                            aria-label="清除搜索"
                                            title="清除搜索"
                                            onClick={() => setKeyword('')}
                                        >
                                            <CloseIcon fontSize="inherit" aria-hidden="true"/>
                                        </IconButton>
                                    </InputAdornment>
                                ) : null,
                            },
                        }}
                    />
                    <IconButton
                        size="small"
                        className="list-refresh-btn"
                        onClick={() => loadIndex(true)}
                        disabled={loading}
                        title={loading ? '刷新中…' : '刷新笔记'}
                        aria-label={loading ? '刷新中…' : '刷新笔记'}
                    >
                        {loading
                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                            : <RefreshIcon fontSize="small"/>}
                    </IconButton>
                    <Button
                        variant="contained"
                        size="small"
                        className="new-note-btn"
                        startIcon={<AddIcon/>}
                        onClick={newNote}
                        disabled={view === VIEW_TRASH}
                    >
                        新建
                    </Button>
                </div>
                {!draft && offline ? <div className="banner warn small" role="status">离线模式</div> : null}
                {!draft && error ? <div className="banner error small" role="alert">{error}</div> : null}
                {!draft && message ? <div className="banner info small" role="status">{message}</div> : null}
                <List className="note-items">
                    {loading && notes.length === 0 ? (
                        <div className="list-empty">
                            <CircularProgress size={18} aria-hidden="true"/>
                            <span>加载中…</span>
                        </div>
                    ) : notes.length === 0 ? (
                        <div className="list-empty">
                            <DescriptionOutlinedIcon aria-hidden="true"/>
                            <span>
                                {keyword.trim()
                                    ? '没有找到匹配的笔记'
                                    : view === VIEW_STARRED
                                        ? '暂无加星笔记'
                                        : view === VIEW_TRASH
                                            ? '回收站是空的'
                                            : '暂无笔记'}
                            </span>
                        </div>
                    ) : notes.map((note) => (
                        <ListItemButton
                            key={note.id}
                            className={`note-item ${draft?.id === note.id ? 'active' : ''}`}
                            aria-current={draft?.id === note.id ? 'true' : undefined}
                            onClick={() => openNote(note)}
                        >
                            <span className="note-item-icon">
                                <DescriptionOutlinedIcon fontSize="small" aria-hidden="true"/>
                            </span>
                            <ListItemText
                                disableTypography
                                primary={(
                                    <span className="note-item-body">
                                        <span className="note-item-title">
                                            <span>{note.title || '无标题笔记'}</span>
                                            <span className="badges">
                                                {note.starred
                                                    ? <StarIcon sx={{fontSize: 14, color: 'warning.main'}} titleAccess="已加星"/>
                                                    : null}
                                                {note.encrypted
                                                    ? <LockOutlinedIcon sx={{fontSize: 14, color: 'text.secondary'}} titleAccess="已加密"/>
                                                    : null}
                                                {openingId === note.id
                                                    ? <CircularProgress size={12} aria-label="正在打开"/>
                                                    : null}
                                            </span>
                                        </span>
                                        <span className="note-item-meta">
                                            <span>{formatTime(note.updateTime)}</span>
                                            {note.folderId ? (
                                                <Chip
                                                    size="small"
                                                    className="note-group-tag"
                                                    label={folderPathOf(index.folders, note.folderId)}
                                                />
                                            ) : null}
                                        </span>
                                    </span>
                                )}
                            />
                        </ListItemButton>
                    ))}
                </List>
            </section>

            <main className={`note-editor ${readOnly ? 'is-readonly' : ''}`}>
                {!draft ? (
                    <div className="editor-empty">
                        <span className="editor-empty-icon">
                            <DescriptionOutlinedIcon aria-hidden="true"/>
                        </span>
                        <h3>选择一篇笔记开始编辑</h3>
                        <p className="muted">笔记正文与索引直接存储在百度网盘「笔记」目录，并镜像保存到本地同步盘。</p>
                    </div>
                ) : (
                    <>
                        {offline ? <div className="banner warn small editor-banner" role="status">离线模式</div> : null}
                        {error ? <div className="banner error small editor-banner" role="alert">{error}</div> : null}
                        {message ? <div className="banner info small editor-banner" role="status">{message}</div> : null}
                        <div className="editor-head">
                            <Button
                                variant="text"
                                size="small"
                                className="editor-back"
                                onClick={closeEditor}
                                aria-label="返回笔记列表"
                                startIcon={<ChevronLeftIcon/>}
                            >
                                返回
                            </Button>
                            <div className="editor-title-block">
                                <input
                                    ref={titleInputRef}
                                    className="note-title-input"
                                    value={draft.title}
                                    onChange={(event) => patchDraft({title: event.target.value || ''})}
                                    onKeyDown={(event) => {
                                        if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return;
                                        event.preventDefault();
                                        const body = bodyInputRef.current;
                                        if (!body) return;
                                        body.focus();
                                        const end = body.value.length;
                                        body.setSelectionRange(end, end);
                                    }}
                                    placeholder="笔记标题"
                                    disabled={readOnly}
                                    aria-label="笔记标题"
                                />
                                <div className="editor-statusline">
                                    <span className={`editor-save-state ${saving ? 'is-saving' : draft.deletedAt ? 'is-deleted' : draft.dirty ? 'is-dirty' : ''}`}>
                                        {saving
                                            ? '保存中…'
                                            : draft.deletedAt
                                                ? '回收站中'
                                                : draft.dirty
                                                    ? '有未保存修改'
                                                    : draft.id
                                                        ? '已保存'
                                                        : '新建笔记'}
                                    </span>
                                    {draft.updateTime ? (
                                        <span className="editor-status-meta">{formatTime(draft.updateTime)}</span>
                                    ) : null}
                                </div>
                            </div>
                            <div className="editor-actions">
                                {draft.id ? (
                                    <IconButton
                                        size="small"
                                        className={`editor-icon-btn ${draft.starred ? 'is-starred' : ''}`}
                                        onClick={() => toggleStar(draft.id)}
                                        title={draft.starred ? '取消加星' : '加星'}
                                        aria-label={draft.starred ? '取消加星' : '加星'}
                                        aria-pressed={!!draft.starred}
                                    >
                                        {draft.starred
                                            ? <StarIcon fontSize="small" aria-hidden="true"/>
                                            : <StarBorderIcon fontSize="small" aria-hidden="true"/>}
                                    </IconButton>
                                ) : null}
                                <IconButton
                                    size="small"
                                    className="editor-more-btn"
                                    aria-label="更多笔记操作"
                                    title="更多操作"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        if (noteMenu) {
                                            closeNoteMenu();
                                        } else {
                                            setNoteMenu({});
                                            setNoteMenuAnchor(e.currentTarget);
                                        }
                                    }}
                                >
                                    <MoreHorizIcon fontSize="small" aria-hidden="true"/>
                                </IconButton>
                                {draft.deletedAt ? (
                                    <Button variant="outlined" size="small" onClick={() => restoreNote(draft.id)}>恢复</Button>
                                ) : (
                                    <Button
                                        variant="contained"
                                        size="small"
                                        onClick={saveDraft}
                                        disabled={saving || !draft.dirty && !!draft.id}
                                        title="保存（Ctrl+S）"
                                    >
                                        {saving ? '保存中…' : '保存'}
                                    </Button>
                                )}
                            </div>
                        </div>

                        {readOnly ? (
                            <div className="banner warn small">这篇笔记位于回收站，仅可查看；恢复后才能编辑。</div>
                        ) : null}

                        <div className="editor-paper">
                            <textarea
                                ref={bodyInputRef}
                                className="note-body-input"
                                value={draft.content}
                                onChange={(e) => patchDraft({content: e.target.value || ''})}
                                placeholder="在这里输入 Markdown 正文…"
                                disabled={readOnly}
                                spellCheck={false}
                                aria-label="笔记正文"
                            />
                        </div>

                        <div className="editor-meta">
                            <div className="editor-meta-row folder-row">
                                <span className="inline-label">文件夹</span>
                                <div className="group-tag-picker" role="group" aria-label="文件夹">
                                    <Chip
                                        size="small"
                                        clickable
                                        className={`group-tag ${!draft.folderId ? 'active' : ''}`}
                                        label="未分类"
                                        variant={!draft.folderId ? 'filled' : 'outlined'}
                                        color={!draft.folderId ? 'primary' : 'default'}
                                        disabled={readOnly}
                                        onClick={() => patchDraft({folderId: null})}
                                    />
                                    {folders.map((folder) => {
                                        const active = draft.folderId === folder.id;
                                        const path = folderPathOf(index.folders, folder.id);
                                        return (
                                            <Chip
                                                key={folder.id}
                                                size="small"
                                                clickable
                                                className={`group-tag ${active ? 'active' : ''}`}
                                                label={path}
                                                title={path}
                                                variant={active ? 'filled' : 'outlined'}
                                                color={active ? 'primary' : 'default'}
                                                disabled={readOnly}
                                                onClick={() => patchDraft({folderId: folder.id})}
                                            />
                                        );
                                    })}
                                </div>
                            </div>
                            <div className="editor-meta-row security-row">
                                <FormControlLabel
                                    className="jt-checkbox"
                                    control={(
                                        <Checkbox
                                            size="small"
                                            checked={!!draft.encrypted}
                                            onChange={(e) => patchDraft({encrypted: e.target.checked})}
                                            disabled={readOnly}
                                        />
                                    )}
                                    label="加密此笔记"
                                />
                                {draft.encrypted ? (
                                    <TextField
                                        className="jt-input notes-password-input"
                                        variant="outlined"
                                        type="password"
                                        value={draft.innerPassword}
                                        onChange={(e) => patchDraft({innerPassword: e.target.value || ''})}
                                        placeholder="笔记密码（至少 4 位）"
                                        disabled={readOnly}
                                        slotProps={{htmlInput: {'aria-label': '笔记密码'}}}
                                    />
                                ) : null}
                                <FormControlLabel
                                    className="jt-checkbox"
                                    control={(
                                        <Checkbox
                                            size="small"
                                            checked={!!draft.outerEnabled}
                                            onChange={(e) => patchDraft({outerEnabled: e.target.checked})}
                                            disabled={readOnly}
                                        />
                                    )}
                                    label="外层加密整个文件"
                                />
                                {draft.outerEnabled ? (
                                    <TextField
                                        className="jt-input notes-password-input"
                                        variant="outlined"
                                        type="password"
                                        value={draft.outerPassword}
                                        onChange={(e) => patchDraft({outerPassword: e.target.value || ''})}
                                        placeholder="文件密码（至少 4 位）"
                                        disabled={readOnly}
                                        slotProps={{htmlInput: {'aria-label': '文件密码'}}}
                                    />
                                ) : null}
                            </div>
                        </div>
                        <div className="editor-foot">
                            <span className="muted small">
                                {draft.id ? `ID ${draft.id.slice(0, 8)}` : '新建笔记'}
                            </span>
                            <span className="muted small">{draft.content.length} 字符</span>
                        </div>
                    </>
                )}
            </main>

            <Menu
                open={!!noteMenu}
                anchorEl={noteMenuAnchor}
                onClose={closeNoteMenu}
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
            >
                {noteMenu ? (
                    <>
                        <Box sx={{px: 2, py: 1}}>
                            <Typography variant="subtitle2">笔记操作</Typography>
                        </Box>
                        <Divider/>
                        {draft?.deletedAt ? (
                            <MenuItem
                                sx={{color: 'error.main'}}
                                onClick={() => {
                                    const noteId = draft?.id;
                                    closeNoteMenu();
                                    if (!noteId) return;
                                    setConfirm({
                                        title: '彻底删除',
                                        message: '彻底删除后不可恢复，确定删除这篇笔记及其网盘文件吗？',
                                        confirmText: '彻底删除',
                                        action: async () => {
                                            await purgeNote(noteId);
                                            setConfirm(null);
                                        },
                                    });
                                }}
                            >
                                彻底删除
                            </MenuItem>
                        ) : (
                            <MenuItem
                                disabled={!draft?.id || saving}
                                onClick={() => {
                                    closeNoteMenu();
                                    moveToTrash();
                                }}
                            >
                                移入回收站
                            </MenuItem>
                        )}
                        <MenuItem onClick={closeNoteMenu}>取消</MenuItem>
                    </>
                ) : null}
            </Menu>

            <ConfirmModal
                open={!!alert}
                title="未保存修改"
                message={alert?.message}
                confirmText={alert?.confirmText || '确定'}
                danger={alert?.danger !== false}
                onCancel={() => setAlert(null)}
                onConfirm={() => {
                    const run = alert?.action;
                    setAlert(null);
                    if (run) run();
                }}
            />
            <PasswordModal
                open={!!unlock}
                title={unlock?.kind === 'outer' ? '解锁外层加密文件' : '解锁加密笔记'}
                message={unlock?.note?.title ? `笔记「${unlock.note.title || '无标题笔记'}」已加密，请输入密码。` : '请输入密码'}
                onCancel={() => setUnlock(null)}
                onConfirm={submitUnlock}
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
        </div>
    );
}
