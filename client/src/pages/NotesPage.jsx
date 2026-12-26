import React, {useEffect, useMemo, useState} from 'react';
import {
    IonActionSheet,
    IonAlert,
    IonBadge,
    IonButton,
    IonCheckbox,
    IonIcon,
    IonInput,
    IonItem,
    IonLabel,
    IonList,
    IonSearchbar,
    IonSelect,
    IonSelectOption,
    IonTextarea,
} from '@ionic/react';
import {
    addOutline,
    chevronBackOutline,
    documentTextOutline,
    ellipsisHorizontal,
    lockClosedOutline,
    star,
} from 'ionicons/icons';
import {api, errorText} from '../api.js';
import {CLOUD_PATHS, LEGACY_CLOUD_PATHS, readCloudText} from '../cloudData.js';
import {
    buildPlainNoteFile,
    emptyIndex,
    folderPathOf,
    formatTime,
    newId,
    normalizeIndex,
    noteFilePath,
    nowLocalIso,
    parseNoteFile,
    safeSegment,
} from '../notes.js';
import {ConfirmModal, PasswordModal, PromptModal} from '../components/Modal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';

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
    const [prompt, setPrompt] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [folderMenu, setFolderMenu] = useState(null);
    const [noteMenu, setNoteMenu] = useState(null);
    const [alert, setAlert] = useState(null);

    const flash = (text) => setMessage(text);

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
        if (draft) {
            closeEditor();
            return true;
        }
        if (view !== VIEW_ALL) {
            setView(VIEW_ALL);
            return true;
        }
        return false;
    }, {enabled: !!draft || view !== VIEW_ALL});

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3500);
        return () => window.clearTimeout(timer);
    }, [message]);

    const cacheWrite = async (key, value) => {
        try {
            await api.cacheSet(key, value);
        } catch {
            /* 本机缓存失败不影响主流程 */
        }
    };

    const loadIndex = async (forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        let cached = null;
        try {
            const rawCache = await api.cacheGet('notes_index');
            if (rawCache) {
                cached = rawCache;
                setIndex(normalizeIndex(JSON.parse(rawCache)));
            }
        } catch {
            /* 忽略本机缓存读取失败或损坏 */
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
            await cacheWrite('notes_index', JSON.stringify(next));
        } catch (err) {
            if (cached) {
                setOffline(true);
                setError(`无法访问百度网盘，已加载本机缓存列表：${errorText(err)}`);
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
        await cacheWrite('notes_index', JSON.stringify(normalized));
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
                await cacheWrite(`note_content_${note.id}`, text);
            } catch (netErr) {
                const cached = await api.cacheGet(`note_content_${note.id}`);
                if (cached != null) {
                    text = cached;
                    setOffline(true);
                    setError(`无法访问百度网盘，已打开本机缓存：${errorText(netErr)}`);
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
            await cacheWrite(`note_content_${id}`, fileText);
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

    const createFolder = () => {
        setPrompt({
            title: '新建目录',
            label: '目录名称',
            initialValue: '',
            confirmText: '创建',
            action: async (name) => {
                const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
                const id = newId();
                currentIndex.folders.push({id, name, parentId: null, seq: null});
                await saveIndex(currentIndex);
                setPrompt(null);
                flash(`已创建目录「${name}」`);
            },
        });
    };

    const deleteFolder = (folder) => {
        setConfirm({
            title: '删除目录',
            message: `确定删除目录「${folder.name}」？目录内笔记不会被删除，会变为未分类。`,
            confirmText: '删除目录',
            action: async () => {
                const currentIndex = normalizeIndex(JSON.parse(JSON.stringify(index)));
                currentIndex.folders = currentIndex.folders.filter((f) => f.id !== folder.id);
                for (const meta of Object.values(currentIndex.notes)) {
                    if (meta && meta.folderId === folder.id) meta.folderId = null;
                }
                await saveIndex(currentIndex);
                if (view === folder.id) setView(VIEW_ALL);
                if (draft?.folderId === folder.id) {
                    setDraft((prev) => (prev ? {...prev, folderId: null, dirty: prev.dirty} : prev));
                }
                setConfirm(null);
                flash('目录已删除');
            },
        });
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

    const folders = useMemo(() => {
        const list = [...(index.folders || [])].filter((f) => f && f.id);
        list.sort((a, b) => folderPathOf(index.folders, a.id).localeCompare(folderPathOf(index.folders, b.id)));
        return list;
    }, [index.folders]);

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

    return (
        <div className={`notes-layout ${draft ? 'editing' : ''}`}>
            <aside className="notes-sidebar">
                <div className="side-title">笔记</div>
                <IonButton fill="clear" className={`side-item ${view === VIEW_ALL ? 'active' : ''}`} aria-pressed={view === VIEW_ALL} onClick={() => setView(VIEW_ALL)}>
                    <span className="side-item-inner">
                        <span>全部笔记</span>
                        <IonBadge color="light" className="side-count">{activeCount}</IonBadge>
                    </span>
                </IonButton>
                <IonButton fill="clear" className={`side-item ${view === VIEW_STARRED ? 'active' : ''}`} aria-pressed={view === VIEW_STARRED} onClick={() => setView(VIEW_STARRED)}>
                    <span className="side-item-inner">
                        <span>加星</span>
                        <IonBadge color="light" className="side-count">{starredCount}</IonBadge>
                    </span>
                </IonButton>
                <IonButton fill="clear" className={`side-item ${view === VIEW_TRASH ? 'active' : ''}`} aria-pressed={view === VIEW_TRASH} onClick={() => setView(VIEW_TRASH)}>
                    <span className="side-item-inner">
                        <span>回收站</span>
                        <IonBadge color="light" className="side-count">{trashCount}</IonBadge>
                    </span>
                </IonButton>

                <div className="side-title row">
                    <span>目录</span>
                    <IonButton
                        fill="clear"
                        size="small"
                        className="jt-icon-btn side-add-btn"
                        onClick={createFolder}
                        title="新建目录"
                        aria-label="新建目录"
                    >
                        <IonIcon slot="icon-only" icon={addOutline}/>
                    </IonButton>
                </div>
                <div className="folder-list">
                    {folders.length === 0 ? (
                        <div className="side-empty">暂无目录</div>
                    ) : folders.map((folder) => {
                        const path = folderPathOf(index.folders, folder.id);
                        return (
                            <div
                                key={folder.id}
                                className={`side-item folder ${view === folder.id ? 'active' : ''}`}
                                role="button"
                                tabIndex={0}
                                aria-current={view === folder.id ? 'true' : undefined}
                                onClick={() => setView(folder.id)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') setView(folder.id);
                                }}
                            >
                                <span className="folder-name" title={path}>{path}</span>
                                <span className="side-actions">
                                    <span className="count">{countForFolder(folder.id)}</span>
                                    <IonButton
                                        fill="clear"
                                        color="medium"
                                        size="small"
                                        className="jt-more-btn"
                                        title="目录操作"
                                        aria-label={`目录「${path}」的更多操作`}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setFolderMenu((prev) => prev?.folder?.id === folder.id ? null : {folder});
                                        }}
                                    >
                                        <IonIcon slot="icon-only" icon={ellipsisHorizontal}/>
                                    </IonButton>
                                </span>
                            </div>
                        );
                    })}
                </div>
            </aside>

            <section className="notes-list">
                <div className="list-toolbar">
                    <IonSearchbar
                        className="jt-searchbar notes-search"
                        value={keyword}
                        onIonInput={(event) => setKeyword(event.detail.value || '')}
                        placeholder="搜索标题 / 当前笔记…"
                        debounce={0}
                    />
                    <IonButton fill="outline" size="small" onClick={() => loadIndex(true)} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </IonButton>
                    <IonButton size="small" onClick={newNote} disabled={view === VIEW_TRASH}>
                        新建
                    </IonButton>
                </div>
                {offline ? <div className="banner warn small">离线缓存模式</div> : null}
                {error ? <div className="banner error small">{error}</div> : null}
                {message ? <div className="banner info small">{message}</div> : null}
                <IonList lines="none" className="note-items">
                    {loading && notes.length === 0 ? (
                        <div className="list-empty">加载中…</div>
                    ) : notes.length === 0 ? (
                        <div className="list-empty">暂无笔记</div>
                    ) : notes.map((note) => (
                        <IonItem
                            key={note.id}
                            button
                            detail={false}
                            className={`note-item ${draft?.id === note.id ? 'active' : ''}`}
                            onClick={() => openNote(note)}
                        >
                            <IonLabel className="ion-text-wrap">
                                <span className="note-item-body">
                                    <span className="note-item-title">
                                        <span>{note.title || '无标题笔记'}</span>
                                        <span className="badges">
                                            {note.starred ? <IonIcon icon={star} color="warning" title="已加星" aria-label="已加星"/> : null}
                                            {note.encrypted ? <IonIcon icon={lockClosedOutline} color="medium" title="已加密" aria-label="已加密"/> : null}
                                            {openingId === note.id ? <span>…</span> : null}
                                        </span>
                                    </span>
                                    <span className="note-item-meta">
                                        <span>{formatTime(note.updateTime)}</span>
                                        {note.folderId ? <span>{folderPathOf(index.folders, note.folderId)}</span> : null}
                                    </span>
                                </span>
                            </IonLabel>
                        </IonItem>
                    ))}
                </IonList>
            </section>

            <main className="note-editor">
                {!draft ? (
                    <div className="editor-empty">
                        <h3>选择一篇笔记开始编辑</h3>
                        <p className="muted">笔记正文与索引直接存储在百度网盘「笔记」目录，本机保留缓存。</p>
                    </div>
                ) : (
                    <>
                        {offline ? <div className="banner warn small mobile-editor-banner">离线缓存模式</div> : null}
                        {error ? <div className="banner error small mobile-editor-banner">{error}</div> : null}
                        {message ? <div className="banner info small mobile-editor-banner">{message}</div> : null}
                        <div className="editor-head">
                            <IonButton
                                fill="clear"
                                size="small"
                                className="editor-back"
                                onClick={closeEditor}
                                aria-label="返回笔记列表"
                            >
                                <IonIcon slot="start" icon={chevronBackOutline}/>
                                返回
                            </IonButton>
                            <IonInput
                                className="jt-input title-input"
                                fill="outline"
                                value={draft.title}
                                onIonInput={(event) => patchDraft({title: event.detail.value || ''})}
                                placeholder="笔记标题"
                                disabled={readOnly}
                            />
                            <div className="editor-actions">
                                {draft.id ? (
                                    <IonButton fill="outline" size="small" onClick={() => toggleStar(draft.id)}>
                                        {draft.starred ? '取消加星' : '加星'}
                                    </IonButton>
                                ) : null}
                                <IonButton
                                    fill="outline"
                                    size="small"
                                    aria-label="更多笔记操作"
                                    title="更多操作"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setNoteMenu(noteMenu ? {} : {});
                                    }}
                                >
                                    <IonIcon slot="icon-only" icon={ellipsisHorizontal}/>
                                </IonButton>
                                {draft.deletedAt ? (
                                    <IonButton fill="outline" size="small" onClick={() => restoreNote(draft.id)}>恢复</IonButton>
                                ) : (
                                    <IonButton
                                        size="small"
                                        onClick={saveDraft}
                                        disabled={saving || !draft.dirty && !!draft.id}
                                    >
                                        {saving ? '保存中…' : '保存'}
                                    </IonButton>
                                )}
                            </div>
                        </div>

                        {readOnly ? (
                            <div className="banner warn small">这篇笔记位于回收站，仅可查看；恢复后才能编辑。</div>
                        ) : null}

                        <IonTextarea
                            className="jt-input content-editor"
                            fill="outline"
                            autoGrow
                            value={draft.content}
                            onIonInput={(e) => patchDraft({content: e.detail.value || ''})}
                            placeholder="在这里输入 Markdown 正文…"
                            disabled={readOnly}
                            spellcheck={false}
                        />

                        <div className="editor-meta">
                            <label className="inline-label">
                                <span>目录</span>
                                <IonSelect
                                    className="jt-select notes-folder-select"
                                    value={draft.folderId || ''}
                                    onIonChange={(event) => patchDraft({folderId: event.detail.value || null})}
                                    disabled={readOnly}
                                    interface="popover"
                                >
                                    <IonSelectOption value="">未分类</IonSelectOption>
                                    {folders.map((folder) => (
                                        <IonSelectOption key={folder.id} value={folder.id}>
                                            {folderPathOf(index.folders, folder.id)}
                                        </IonSelectOption>
                                    ))}
                                </IonSelect>
                            </label>
                            <IonCheckbox
                                className="jt-checkbox"
                                checked={!!draft.encrypted}
                                onIonChange={(e) => patchDraft({encrypted: e.detail.checked})}
                                disabled={readOnly}
                            >加密此笔记</IonCheckbox>
                            {draft.encrypted ? (
                                <IonInput
                                    className="jt-input notes-password-input"
                                    fill="outline"
                                    type="password"
                                    value={draft.innerPassword}
                                    onIonInput={(e) => patchDraft({innerPassword: e.detail.value || ''})}
                                    placeholder="笔记密码（至少 4 位）"
                                    disabled={readOnly}
                                />
                            ) : null}
                            <IonCheckbox
                                className="jt-checkbox"
                                checked={!!draft.outerEnabled}
                                onIonChange={(e) => patchDraft({outerEnabled: e.detail.checked})}
                                disabled={readOnly}
                            >外层加密整个文件</IonCheckbox>
                            {draft.outerEnabled ? (
                                <IonInput
                                    className="jt-input notes-password-input"
                                    fill="outline"
                                    type="password"
                                    value={draft.outerPassword}
                                    onIonInput={(e) => patchDraft({outerPassword: e.detail.value || ''})}
                                    placeholder="文件密码（至少 4 位）"
                                    disabled={readOnly}
                                />
                            ) : null}
                        </div>
                        <div className="editor-foot">
                            <span className="muted small">
                                {draft.dirty ? '有未保存修改' : '已同步'}
                                {draft.id ? ` · ID ${draft.id.slice(0, 8)}` : ' · 新建笔记'}
                            </span>
                            <span className="muted small">{draft.content.length} 字符</span>
                        </div>
                    </>
                )}
            </main>

            <IonActionSheet
                isOpen={!!folderMenu}
                header="目录操作"
                buttons={[
                    {
                        text: '删除目录',
                        role: 'destructive',
                        handler: () => {
                            const folder = folderMenu?.folder;
                            if (folder) deleteFolder(folder);
                        },
                    },
                    {text: '取消', role: 'cancel'},
                ]}
                onDidDismiss={() => setFolderMenu(null)}
            />

            <IonActionSheet
                isOpen={!!noteMenu}
                header="笔记操作"
                buttons={draft?.deletedAt ? [
                    {
                        text: '彻底删除',
                        role: 'destructive',
                        handler: () => {
                            setConfirm({
                                title: '彻底删除',
                                message: '彻底删除后不可恢复，确定删除这篇笔记及其网盘文件吗？',
                                confirmText: '彻底删除',
                                action: async () => {
                                    await purgeNote(draft.id);
                                    setConfirm(null);
                                },
                            });
                        },
                    },
                    {text: '取消', role: 'cancel'},
                ] : [
                    {
                        text: '移入回收站',
                        role: 'destructive',
                        disabled: !draft?.id || saving,
                        handler: () => {
                            moveToTrash();
                        },
                    },
                    {text: '取消', role: 'cancel'},
                ]}
                onDidDismiss={() => setNoteMenu(null)}
            />

            <IonAlert
                isOpen={!!alert}
                header="未保存修改"
                message={alert?.message}
                buttons={alert ? [
                    {text: '继续编辑', role: 'cancel'},
                    {
                        text: alert.confirmText || '确定',
                        role: alert.danger === false ? 'confirm' : 'destructive',
                        handler: () => {
                            const run = alert.action;
                            if (run) run();
                        },
                    },
                ] : []}
                onDidDismiss={() => setAlert(null)}
            />
            <PasswordModal
                open={!!unlock}
                title={unlock?.kind === 'outer' ? '解锁外层加密文件' : '解锁加密笔记'}
                message={unlock?.note?.title ? `笔记「${unlock.note.title || '无标题笔记'}」已加密，请输入密码。` : '请输入密码'}
                onCancel={() => setUnlock(null)}
                onConfirm={submitUnlock}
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
        </div>
    );
}
