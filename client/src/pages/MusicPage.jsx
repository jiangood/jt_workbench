import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {
    MUSIC_DIR,
    MUSIC_LIST_CACHE,
    correctedMusicFilename,
    folderViewData,
    extensionOf,
    formatDurationSeconds,
    formatSupportInfo,
    isLowQuality,
    normalizeFolderPath,
    orderedTracksForFolderView,
    qualitySummary,
    qualityTierClass,
    qualityTierLabel,
    sortTracksByName,
    trackAudioQuality,
    trackCacheInfo,
    trackSubtitle,
} from '../music.js';
import {
    clearAutoCacheQueue,
    enqueueAutoCache,
    markCachesRemoved,
    playTrack,
    removeTrackCache,
    togglePlayPause,
    updateTrackInfo,
    useMusicSelector,
} from '../musicPlayer.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';
import MusicArtwork from '../components/MusicArtwork.jsx';
import MusicIcon from '../components/MusicIcons.jsx';
import OnlineMusicModal from '../components/OnlineMusicModal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';

function TagEditorModal({editor, onClose, onChange, onSave}) {
    const loading = !!editor?.loading;
    const saving = !!editor?.saving;
    const readError = editor?.readError || '';
    const canSave = !!editor && !loading && !saving && !readError;
    const track = editor?.track;
    const fileLabel = track ? `${MUSIC_DIR}/${track.folder ? `${track.folder}/` : ''}${track.filename || ''}` : '';
    return (
        <Modal
            open={!!editor}
            title="编辑音频标签"
            width={500}
            onClose={saving ? undefined : onClose}
            footer={(
                <>
                    <button className="btn" onClick={onClose} disabled={saving}>取消</button>
                    <button className="btn primary" onClick={onSave} disabled={!canSave}>
                        {loading ? '读取中…' : saving ? '保存中…' : '保存'}
                    </button>
                </>
            )}
        >
            {editor ? (
                <div className="music-tag-form">
                    <p className="field-hint">
                        将直接修改百度网盘中的音频文件标签并覆盖原文件：<code>{fileLabel}</code>
                    </p>
                    {loading ? (
                        <div className="music-tag-loading">
                            <span className="spinner small"/>
                            <span>正在读取文件标签…</span>
                        </div>
                    ) : null}
                    {readError ? <div className="banner error" role="alert">{readError}</div> : null}
                    {editor.error ? <div className="banner error" role="alert">{editor.error}</div> : null}
                    {!loading && !readError ? (
                        <div className="form-grid music-tag-grid">
                            <label className="music-tag-span">
                                <span>歌名</span>
                                <input
                                    className="input"
                                    value={editor.title}
                                    onChange={(event) => onChange('title', event.target.value)}
                                    placeholder="请输入歌名"
                                    maxLength={256}
                                    disabled={saving}
                                    autoFocus
                                />
                            </label>
                            <label>
                                <span>歌手</span>
                                <input
                                    className="input"
                                    value={editor.artist}
                                    onChange={(event) => onChange('artist', event.target.value)}
                                    placeholder="可留空"
                                    maxLength={256}
                                    disabled={saving}
                                />
                            </label>
                            <label>
                                <span>专辑</span>
                                <input
                                    className="input"
                                    value={editor.album}
                                    onChange={(event) => onChange('album', event.target.value)}
                                    placeholder="可留空"
                                    maxLength={256}
                                    disabled={saving}
                                />
                            </label>
                        </div>
                    ) : null}
                    {!readError ? (
                        <p className="field-hint music-tag-hint">
                            标签会写入音频文件本身，支持 MP3、FLAC、WAV、M4A、AAC、OGG、OPUS、AIFF、APE；留空歌手或专辑将清除对应标签。
                        </p>
                    ) : null}
                </div>
            ) : null}
        </Modal>
    );
}

const ONLINE_SOURCE_LABELS = {
    qq: 'QQ 音乐',
    kugou: '酷狗音乐',
    netease: '网易云音乐',
    lrclib: 'LRCLIB',
};

function FixNameModal({fix, onClose, onChange, onConfirm}) {
    const saving = !!fix?.saving;
    const preview = fix?.preview;
    const track = fix?.track;
    const currentFilename = preview?.currentFilename || track?.filename || '';
    const nextFilename = correctedMusicFilename(currentFilename, fix?.title || '', fix?.artist || '');
    const sourceLabel = preview?.onlineSource
        ? (ONLINE_SOURCE_LABELS[preview.onlineSource] || preview.onlineSource)
        : '';
    const canConfirm = !!fix && !saving && !!String(fix.title || '').trim();
    const currentTagParts = [
        preview?.currentTitle ? `歌名 ${preview.currentTitle}` : '',
        preview?.currentArtist ? `歌手 ${preview.currentArtist}` : '',
        preview?.currentAlbum ? `专辑 ${preview.currentAlbum}` : '',
    ].filter(Boolean);
    let statusText = 'AI 与音乐网站均未返回结果，已使用本地解析结果，请仔细核对。';
    if (preview?.onlineSource) {
        statusText = preview?.aiUsed
            ? `AI 已完善歌曲信息，并通过${sourceLabel}校验。`
            : `已通过${sourceLabel}校验歌曲信息。`;
    } else if (preview?.aiUsed) {
        statusText = 'AI 已完善歌曲信息，但未在音乐网站匹配到更准确的曲目，请仔细核对。';
    }
    return (
        <Modal
            open={!!fix}
            title="AI 纠正歌曲信息"
            width={520}
            onClose={saving ? undefined : onClose}
            footer={(
                <>
                    <button className="btn" onClick={onClose} disabled={saving}>取消</button>
                    <button className="btn primary" onClick={onConfirm} disabled={!canConfirm}>
                        {saving ? '写入中…' : '确认并写入'}
                    </button>
                </>
            )}
        >
            {fix ? (
                <div className="music-tag-form">
                    <p className="field-hint">
                        AI 会结合文件名、音频现有标签并参考音乐网站（QQ 音乐、酷狗音乐、网易云音乐、LRCLIB）完善歌曲信息；请人工核对后确认。
                    </p>
                    {preview?.aiError ? (
                        <div className="banner warn" role="status">
                            {preview?.onlineSource
                                ? `AI 未参与本次完善，已使用${sourceLabel}校验结果：${preview.aiError}`
                                : `AI 完善未成功：${preview.aiError}`}
                        </div>
                    ) : null}
                    <div className="field-hint">{statusText}</div>
                    <div className="form-grid music-tag-grid">
                        <label className="music-tag-span">
                            <span>歌名</span>
                            <input
                                className="input"
                                value={fix.title}
                                onChange={(event) => onChange('title', event.target.value)}
                                placeholder="请输入歌名"
                                maxLength={256}
                                disabled={saving}
                                autoFocus
                            />
                        </label>
                        <label>
                            <span>歌手</span>
                            <input
                                className="input"
                                value={fix.artist}
                                onChange={(event) => onChange('artist', event.target.value)}
                                placeholder="可留空"
                                maxLength={256}
                                disabled={saving}
                            />
                        </label>
                        <label>
                            <span>专辑</span>
                            <input
                                className="input"
                                value={fix.album}
                                onChange={(event) => onChange('album', event.target.value)}
                                placeholder="可留空"
                                maxLength={256}
                                disabled={saving}
                            />
                        </label>
                    </div>
                    <div className="music-fix-confirm">
                        <p>确认后会将歌曲信息写入音频文件标签，并将百度网盘文件重命名为：</p>
                        <div><code>{nextFilename}</code></div>
                        <div className="muted small">
                            原文件名：{currentFilename}{currentFilename !== nextFilename ? '（同名歌词文件会同步重命名）' : '（文件名保持不变）'}
                        </div>
                        {currentTagParts.length ? (
                            <div className="muted small">原标签：{currentTagParts.join(' · ')}</div>
                        ) : (
                            <div className="muted small">原标签：无</div>
                        )}
                    </div>
                    {fix.error ? <div className="banner error" role="alert">{fix.error}</div> : null}
                </div>
            ) : null}
        </Modal>
    );
}

export default function MusicPage({status}) {
    const [tracks, setTracks] = useState([]);
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [messageKind, setMessageKind] = useState('info');
    const [keyword, setKeyword] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const searchInputRef = useRef(null);
    const [folderPath, setFolderPath] = useState('');
    const [menuTrackId, setMenuTrackId] = useState('');
    const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
    const [autoRunning, setAutoRunning] = useState(false);
    const [autoText, setAutoText] = useState('');
    const [cacheStats, setCacheStats] = useState({audioBytes: 0, audioCount: 0, lyricCount: 0});
    const [confirm, setConfirm] = useState(null);
    const [tagEditor, setTagEditor] = useState(null);
    const [fixPreview, setFixPreview] = useState(null);
    const [onlineModal, setOnlineModal] = useState(null);
    const [lowQualityOnly, setLowQualityOnly] = useState(false);
    const [renameTrack, setRenameTrack] = useState(null);
    const [renaming, setRenaming] = useState(false);
    const messageTimerRef = useRef(null);

    const currentTrack = useMusicSelector((value) => value.currentTrack);
    const isPlaying = useMusicSelector((value) => value.isPlaying);
    const isPreparing = useMusicSelector((value) => value.isPreparing);
    const isStreaming = useMusicSelector((value) => value.isStreaming);
    const isBuffering = useMusicSelector((value) => value.isBuffering);
    const playerError = useMusicSelector((value) => value.playerError);
    const downloadProgress = useMusicSelector((value) => value.downloadProgress);
    const cacheInfo = useMusicSelector((value) => value.cacheInfo);

    useEffect(() => () => {
        if (messageTimerRef.current) window.clearTimeout(messageTimerRef.current);
    }, []);

    const showMessage = useCallback((text, kind = 'info') => {
        if (messageTimerRef.current) {
            window.clearTimeout(messageTimerRef.current);
            messageTimerRef.current = null;
        }
        setMessage(text);
        setMessageKind(kind);
        if (text) {
            messageTimerRef.current = window.setTimeout(() => {
                setMessage('');
                messageTimerRef.current = null;
            }, 7000);
        }
    }, []);

    useEffect(() => {
        if (!status?.authorized) return undefined;
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('music-auto-progress', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (!payload) return;
                const label = payload.kind === 'metadata'
                    ? '自动编辑音频标签'
                    : payload.kind === 'fix'
                        ? 'AI 纠正歌曲信息'
                        : payload.kind === 'names'
                            ? '纠正歌曲名'
                            : '自动搜索歌词';
                const done = Number(payload.done) || 0;
                const total = Number(payload.total) || 0;
                const title = payload.title ? `：${payload.title}` : '';
                setAutoText(`正在${label}（${done}/${total}）${title}`);
            }))
            .then((handle) => {
                if (disposed) handle?.();
                else unlisten = handle;
            })
            .catch(() => {});
        return () => {
            disposed = true;
            try {
                const result = unlisten?.();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch {
                /* ignore */
            }
        };
    }, [status?.authorized]);

    const refreshCacheStats = useCallback(async () => {
        if (!status?.authorized) return;
        try {
            const stats = await api.musicCacheStats();
            setCacheStats({
                audioBytes: Number(stats?.audioBytes) || 0,
                audioCount: Number(stats?.audioCount) || 0,
                lyricCount: Number(stats?.lyricCount) || 0,
            });
        } catch {
            /* 统计失败不影响曲库浏览 */
        }
    }, [status?.authorized]);

    const load = useCallback(async () => {
        if (!status?.authorized) return;
        setLoading(true);
        setError('');
        void refreshCacheStats();
        let hadCached = false;
        try {
            const cachedList = await api.cacheGet(MUSIC_LIST_CACHE).catch(() => null);
            if (cachedList) {
                try {
                    const parsed = JSON.parse(cachedList);
                    if (Array.isArray(parsed)) {
                        setTracks(parsed);
                        hadCached = parsed.length > 0;
                    }
                } catch {
                    /* 忽略损坏的曲库缓存 */
                }
            }
            try {
                const listed = await api.musicList();
                const raw = Array.isArray(listed) ? listed : [];
                setTracks(raw);
                await api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(raw)).catch(() => {});
                setOffline(false);
                setError('');
                enqueueAutoCache(raw, currentTrack?.id || null);
            } catch (err) {
                if (hadCached) {
                    setOffline(true);
                    setError(`无法访问百度网盘，已加载本机缓存曲库：${errorText(err)}`);
                } else {
                    setTracks([]);
                    setError(errorText(err));
                }
            }
        } finally {
            setLoading(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized, currentTrack?.id]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            setTracks([]);
            setError('');
            setOffline(false);
            setFolderPath('');
            setMenuTrackId('');
            setHeaderMenuOpen(false);
            setOnlineModal(null);
            setLowQualityOnly(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const mergedTracks = useMemo(
        () => (tracks || []).map((track) => {
            const override = cacheInfo?.[track.id];
            return override ? {...track, ...override} : track;
        }),
        [tracks, cacheInfo],
    );

    const lowQualityCount = useMemo(
        () => mergedTracks.filter((track) => isLowQuality(track, trackCacheInfo(track, cacheInfo))).length,
        [mergedTracks, cacheInfo],
    );

    const filteredTracks = useMemo(
        () => (lowQualityOnly
            ? mergedTracks.filter((track) => isLowQuality(track, trackCacheInfo(track, cacheInfo)))
            : mergedTracks),
        [mergedTracks, cacheInfo, lowQualityOnly],
    );

    useEffect(() => {
        if (!searchOpen) return;
        searchInputRef.current?.focus();
    }, [searchOpen]);

    const searching = !!keyword.trim();
    const closeSearch = useCallback(() => {
        setSearchOpen(false);
        setKeyword('');
    }, []);
    const searchTracks = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        if (!kw) return null;
        return sortTracksByName(filteredTracks.filter((track) => {
            const haystack = `${track.title || ''} ${track.artist || ''} ${track.album || ''} ${track.filename || ''} ${track.folder || ''}`.toLowerCase();
            return haystack.includes(kw);
        }));
    }, [filteredTracks, keyword]);

    const folderView = useMemo(
        () => folderViewData(filteredTracks, folderPath),
        [filteredTracks, folderPath],
    );

    const visibleTracks = useMemo(() => {
        if (searchTracks) return searchTracks;
        return orderedTracksForFolderView(filteredTracks, folderPath);
    }, [searchTracks, filteredTracks, folderPath]);

    const playableTracks = useMemo(() => {
        if (searchTracks) return searchTracks;
        return folderView.songs;
    }, [searchTracks, folderView]);

    useEffect(() => {
        if (!folderPath) return;
        const current = normalizeFolderPath(folderPath);
        const prefix = `${current}/`;
        const exists = mergedTracks.some((track) => {
            const folder = normalizeFolderPath(track.folder);
            return folder === current || folder.startsWith(prefix);
        });
        if (!exists && mergedTracks.length > 0) {
            const slash = current.lastIndexOf('/');
            setFolderPath(slash > 0 ? current.slice(0, slash) : '');
        }
    }, [mergedTracks, folderPath]);

    const cachedCount = useMemo(
        () => mergedTracks.filter((track) => {
            const info = trackCacheInfo(track, cacheInfo);
            return Number(info.cachedSize || 0) > 0;
        }).length,
        [mergedTracks, cacheInfo],
    );

    const listEntries = useMemo(() => {
        if (searchTracks) return searchTracks.map((track) => ({type: 'track', track}));
        const entries = folderView.folders.map((folder) => ({type: 'folder', folder}));
        for (const track of folderView.songs) entries.push({type: 'track', track});
        return entries;
    }, [searchTracks, folderView]);

    const handleRowClick = (track) => {
        setMenuTrackId('');
        playTrack(track, playableTracks);
    };

    const currentInView = !!currentTrack && playableTracks.some((track) => track.id === currentTrack.id);
    const playAllLabel = currentInView
        ? (isPlaying ? '暂停播放' : '继续播放')
        : '播放全部';

    const handlePlayAll = () => {
        setMenuTrackId('');
        if (!playableTracks.length) return;
        if (currentInView) {
            togglePlayPause();
            return;
        }
        playTrack(playableTracks[0], playableTracks);
    };

    const openFolder = (path) => {
        setMenuTrackId('');
        setFolderPath(path);
    };

    const goParentFolder = () => {
        const current = normalizeFolderPath(folderPath);
        const slash = current.lastIndexOf('/');
        setFolderPath(slash > 0 ? current.slice(0, slash) : '');
    };

    const runAuto = async (kind, target) => {
        if (autoRunning) return;
        setMenuTrackId('');
        setHeaderMenuOpen(false);
        setAutoRunning(true);
        setMessage('');
        const label = kind === 'metadata' ? '自动编辑音频标签' : '自动搜索歌词';
        const subject = target ? `《${target.title || '未命名音乐'}》` : '全部曲库';
        setAutoText(`正在${label}：${subject}，请稍候…`);
        try {
            const result = kind === 'metadata'
                ? await api.musicAutoMetadata(target?.id || null, !!target, true)
                : await api.musicAutoLyrics(target?.id || null, !!target);
            const total = Number(result?.total) || 0;
            const success = Number(result?.success) || 0;
            const skipped = Number(result?.skipped) || 0;
            const failed = Number(result?.failed) || 0;
            let summary = `${label}完成（共 ${total} 首）：成功 ${success} 首`;
            if (skipped) summary += `，跳过 ${skipped} 首`;
            if (failed) summary += `，失败 ${failed} 首`;
            const failures = Array.isArray(result?.failures) ? result.failures : [];
            if (failures.length) {
                const detail = failures.slice(0, 2).map((item) => `${item.title || '未知曲目'}：${item.message || '失败'}`).join('；');
                summary += `（${detail}${failures.length > 2 ? '…' : ''}）`;
            }
            showMessage(summary, failed > 0 && success === 0 ? 'error' : (failed > 0 ? 'warn' : 'info'));
            if (success > 0) {
                await load();
            }
        } catch (err) {
            showMessage(`${label}失败：${errorText(err)}`, 'error');
        } finally {
            setAutoRunning(false);
            setAutoText('');
        }
    };

    const runAiFixAll = async () => {
        if (autoRunning) return;
        setAutoRunning(true);
        setMessage('');
        setAutoText('正在调用 AI 与音乐网站校验全部曲库歌曲信息，请稍候…');
        try {
            const result = await api.musicAiFixAll();
            const total = Number(result?.total) || 0;
            const success = Number(result?.success) || 0;
            const skipped = Number(result?.skipped) || 0;
            const failed = Number(result?.failed) || 0;
            let summary = `AI 纠正歌曲信息完成（共 ${total} 首）：成功 ${success} 首`;
            if (skipped) summary += `，跳过 ${skipped} 首`;
            if (failed) summary += `，失败 ${failed} 首`;
            const failures = Array.isArray(result?.failures) ? result.failures : [];
            if (failures.length) {
                const detail = failures.slice(0, 2).map((item) => `${item.title || '未知曲目'}：${item.message || '失败'}`).join('；');
                summary += `（${detail}${failures.length > 2 ? '…' : ''}）`;
            }
            showMessage(summary, failed > 0 && success === 0 ? 'error' : (failed > 0 ? 'warn' : 'info'));
            if (success > 0) {
                await load();
            }
        } catch (err) {
            showMessage(`AI 纠正歌曲信息失败：${errorText(err)}`, 'error');
        } finally {
            setAutoRunning(false);
            setAutoText('');
        }
    };

    const askAiFixAll = () => {
        setHeaderMenuOpen(false);
        setConfirm({
            title: 'AI 纠正全部歌曲信息',
            message: `将依次处理全部 ${mergedTracks.length} 首歌曲：优先用本地歌曲信息在音乐网站校验，未命中时再调用 AI 完善；只有来源可靠且确有变化时才会写入音频标签，并重命名百度网盘音频与同名歌词。免费 AI 额度受限时会自动回退到音乐网站结果，处理过程可能需要一些时间，确定继续吗？`,
            confirmText: '开始纠正',
            action: async () => {
                setConfirm(null);
                void runAiFixAll();
            },
        });
    };

    const openTagEditor = async (track) => {
        setMenuTrackId('');
        setTagEditor({
            track,
            title: track.title || '',
            artist: track.artist || '',
            album: track.album || '',
            loading: true,
            saving: false,
            readError: '',
            error: '',
        });
        try {
            const result = await api.musicGetTags(
                track.id,
                track.path || track.remotePath,
                track.version,
                track.format,
            );
            setTagEditor((previous) => {
                if (!previous || previous.track.id !== track.id) return previous;
                return {
                    ...previous,
                    title: result?.title || track.title || '',
                    artist: result?.artist || '',
                    album: result?.album || '',
                    loading: false,
                    readError: '',
                };
            });
        } catch (err) {
            setTagEditor((previous) => {
                if (!previous || previous.track.id !== track.id) return previous;
                return {
                    ...previous,
                    loading: false,
                    readError: `读取音频标签失败：${errorText(err)}`,
                };
            });
        }
    };

    const changeTagEditor = (field, value) => {
        setTagEditor((previous) => (previous ? {...previous, [field]: value, error: ''} : previous));
    };

    const saveTagEditor = async () => {
        if (!tagEditor || tagEditor.loading || tagEditor.saving || tagEditor.readError) return;
        const title = String(tagEditor.title || '').trim();
        if (!title) {
            setTagEditor((previous) => (previous ? {...previous, error: '请填写歌名'} : previous));
            return;
        }
        const track = tagEditor.track;
        const artist = String(tagEditor.artist || '').trim();
        const album = String(tagEditor.album || '').trim();
        setTagEditor((previous) => (previous ? {...previous, saving: true, error: ''} : previous));
        try {
            const result = await api.musicUpdateTags(
                track.id,
                track.path || track.remotePath,
                track.version,
                track.format,
                title,
                artist,
                album,
            );
            const updatedTrack = {
                ...track,
                title: result?.title || title,
                artist: result?.artist || null,
                album: result?.album || null,
                duration: result?.duration ?? track.duration,
                version: result?.version || track.version,
                hasTags: result?.hasTags ?? true,
                cachedSize: result?.cachedSize ?? track.cachedSize,
                cachedVersion: result?.cachedVersion ?? null,
                cachedAt: result?.cachedAt ?? null,
                cacheStale: !!result?.cacheStale,
                cachedFilename: result?.cachedFilename ?? null,
                cachedFormat: result?.cachedFormat ?? track.cachedFormat,
                lyricCached: result?.lyricCached ?? track.lyricCached,
                lyricCachedVersion: result?.lyricCachedVersion ?? track.lyricCachedVersion,
            };
            updateTrackInfo(updatedTrack);
            setTagEditor(null);
            const nextTracks = tracks.map((item) => (
                item.id === updatedTrack.id ? {...item, ...updatedTrack} : item
            ));
            setTracks(nextTracks);
            api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(nextTracks)).catch(() => {});
            void refreshCacheStats();
            showMessage(`已更新《${updatedTrack.title || '未命名音乐'}》的音频标签`);
            await load();
        } catch (err) {
            setTagEditor((previous) => (
                previous ? {...previous, saving: false, error: errorText(err)} : previous
            ));
        }
    };

    const openRenameTrack = (track) => {
        setMenuTrackId('');
        setRenameTrack(track);
    };

    const renameRemoteTrackFiles = async (track, name) => {
        const oldName = String(track.filename || '').trim();
        const dot = name.lastIndexOf('.');
        const audioPath = track.path || track.remotePath;
        if (!audioPath) throw new Error('音频路径无效');
        await api.rename(audioPath, name);
        let lrcWarning = '';
        if (track.lrcPath && track.lrcFilename) {
            const oldLrcName = String(track.lrcFilename || '').trim();
            const lrcDot = oldLrcName.lastIndexOf('.');
            const lrcExt = lrcDot > 0 ? oldLrcName.slice(lrcDot) : '.lrc';
            const oldStem = oldName.slice(0, oldName.lastIndexOf('.'));
            const newStem = name.slice(0, dot);
            const newLrcName = `${newStem}${lrcExt}`;
            if (oldLrcName && oldStem && newLrcName !== oldLrcName) {
                try {
                    await api.rename(track.lrcPath, newLrcName);
                } catch (err) {
                    lrcWarning = `，歌词重命名失败：${errorText(err)}`;
                }
            }
        }
        if (currentTrack?.id === track.id) {
            try {
                await removeTrackCache(track);
            } catch {
                /* 旧缓存清理失败不影响云端重命名 */
            }
        } else {
            try {
                await api.musicRemoveCache(track.id);
            } catch {
                /* 旧缓存清理失败不影响云端重命名 */
            }
        }
        return lrcWarning;
    };

    const saveRenameTrack = async (rawName) => {
        const track = renameTrack;
        if (!track) return;
        const name = String(rawName || '').trim();
        const oldName = String(track.filename || '').trim();
        if (!name) throw new Error('请输入文件名');
        if (name === oldName) {
            setRenameTrack(null);
            return;
        }
        const oldExt = extensionOf(oldName || track.format);
        const dot = name.lastIndexOf('.');
        if (dot <= 0 || dot >= name.length - 1) {
            throw new Error(`请保留 .${oldExt} 扩展名`);
        }
        const newExt = name.slice(dot + 1).toLowerCase();
        if (newExt !== oldExt) {
            throw new Error(`不能修改扩展名，请保留 .${oldExt}`);
        }
        setRenaming(true);
        try {
            const lrcWarning = await renameRemoteTrackFiles(track, name);
            setRenameTrack(null);
            showMessage(`已重命名为 ${name}${lrcWarning}`, lrcWarning ? 'warn' : 'info');
            await load();
        } finally {
            setRenaming(false);
        }
    };

    const openCorrectTrackName = async (track) => {
        setMenuTrackId('');
        if (autoRunning) return;
        const audioPath = track.path || track.remotePath;
        if (!audioPath) {
            showMessage('音频路径无效', 'error');
            return;
        }
        setAutoRunning(true);
        setMessage('');
        setAutoText(`正在调用 AI 与音乐网站完善《${track.title || '未命名音乐'}》的歌曲信息…`);
        let preview = null;
        try {
            preview = await api.musicPreviewFixName(
                track.id,
                audioPath,
                track.version,
                track.format,
            );
        } catch (err) {
            showMessage(`读取歌曲信息失败：${errorText(err)}`, 'error');
        } finally {
            setAutoRunning(false);
            setAutoText('');
        }
        if (!preview) return;
        if (!preview.changed) {
            showMessage(`《${track.title || '未命名音乐'}》歌曲信息与文件名已符合规范`);
            return;
        }
        setFixPreview({
            track,
            preview,
            title: preview.title || track.title || '',
            artist: preview.artist || '',
            album: preview.album || '',
            saving: false,
            error: '',
        });
    };

    const changeFixPreview = (field, value) => {
        setFixPreview((previous) => (
            previous ? {...previous, [field]: value, error: ''} : previous
        ));
    };

    const submitFixPreview = async () => {
        if (!fixPreview || fixPreview.saving) return;
        const title = String(fixPreview.title || '').trim();
        if (!title) {
            setFixPreview((previous) => (previous ? {...previous, error: '请填写歌名'} : previous));
            return;
        }
        const track = fixPreview.track;
        const artist = String(fixPreview.artist || '').trim();
        const album = String(fixPreview.album || '').trim();
        const audioPath = track.path || track.remotePath;
        setFixPreview((previous) => (previous ? {...previous, saving: true, error: ''} : previous));
        try {
            const result = await api.musicApplyFix(
                track.id,
                audioPath,
                track.version,
                track.format,
                title,
                artist,
                album,
            );
            const renamed = !!result?.renamed || (!!result?.filename && result.filename !== track.filename);
            const warning = result?.warning ? `（${result.warning}）` : '';
            if (result?.id && result.id !== track.id) {
                if (currentTrack?.id === track.id) {
                    try {
                        await removeTrackCache(track);
                    } catch {
                        /* 旧缓存清理失败不影响云端修改 */
                    }
                }
            } else {
                updateTrackInfo({
                    ...track,
                    ...result,
                    id: track.id,
                });
            }
            setFixPreview(null);
            showMessage(
                renamed
                    ? `已更新歌曲信息并重命名为 ${result?.filename || track.filename}${warning}`
                    : `已更新《${result?.title || title}》的歌曲信息与音频标签${warning}`,
                warning ? 'warn' : 'info',
            );
            await load();
        } catch (err) {
            setFixPreview((previous) => (
                previous ? {...previous, saving: false, error: errorText(err)} : previous
            ));
        }
    };

    const openOnlineSearch = (track = null) => {
        setMenuTrackId('');
        setHeaderMenuOpen(false);
        setOnlineModal({track: track || null});
    };

    const handleOnlineDownloaded = async (result, song) => {
        const label = result?.title || song?.title || '未命名音乐';
        const detail = result?.quality ? `（${result.quality}）` : '';
        showMessage(`已下载《${label}》到 ${result?.path || MUSIC_DIR}${detail}`);
        await load();
        void refreshCacheStats();
    };

    const handleOnlineReplaced = async (result, track) => {
        try {
            await removeTrackCache(track);
        } catch {
            /* 旧缓存清理失败不影响网盘替换结果 */
        }
        const detail = [
            result?.format ? String(result.format).toUpperCase() : '',
            result?.quality || '',
        ].filter(Boolean).join(' · ');
        let text = `已替换《${result?.title || track?.title || '未命名音乐'}》为在线版本${detail ? `（${detail}）` : ''}`;
        if (result?.renamed && result?.filename) {
            text += `，文件已更新为 ${result.filename}`;
        }
        if (result?.warning) text += `（${result.warning}）`;
        showMessage(text, result?.warning ? 'warn' : 'info');
        await load();
        void refreshCacheStats();
    };

    const askRemoveCache = (track) => {
        setMenuTrackId('');
        setConfirm({
            title: '删除本地缓存',
            message: `确定删除《${track.title || '未命名音乐'}》的本地缓存吗？删除后仍可在线播放。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await removeTrackCache(track);
                void refreshCacheStats();
                setConfirm(null);
                showMessage(`已删除《${track.title || '未命名音乐'}》的本地缓存`);
            },
        });
    };

    const askDeleteTrack = (track) => {
        setMenuTrackId('');
        const paths = [track.path || track.remotePath, track.lrcPath]
            .filter(Boolean);
        setConfirm({
            title: '删除音乐',
            message: `确定删除《${track.title || '未命名音乐'}》吗？将同时删除百度网盘中的音频文件${track.hasLrc ? '、歌词' : ''}以及本机缓存，删除后不可恢复。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await api.remove(paths);
                try {
                    await removeTrackCache(track);
                } catch {
                    /* 本地缓存清理失败不影响云端删除 */
                }
                const remaining = tracks.filter((item) => item.id !== track.id);
                setTracks(remaining);
                api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(remaining)).catch(() => {});
                clearAutoCacheQueue();
                enqueueAutoCache(remaining, currentTrack?.id || null);
                setConfirm(null);
                void refreshCacheStats();
                showMessage(`已删除《${track.title || '未命名音乐'}》`);
            },
        });
    };

    const askClearCache = () => {
        setHeaderMenuOpen(false);
        const keepId = currentTrack?.id || null;
        const keepLabel = currentTrack?.title ? `《${currentTrack.title}》` : '';
        setConfirm({
            title: '清理本地缓存',
            message: `将删除本机已缓存的音乐与歌词${formatBytes(cacheStats.audioBytes) !== '0 B' ? `（约 ${formatBytes(cacheStats.audioBytes)}）` : ''}${keepId ? `，保留正在播放的${keepLabel || '曲目'}` : ''}。删除后仍可在线播放。`,
            confirmText: '清理',
            danger: true,
            action: async () => {
                const result = await api.musicCacheClear(keepId);
                clearAutoCacheQueue();
                const clearedIds = mergedTracks
                    .filter((track) => track.id !== keepId)
                    .map((track) => track.id);
                markCachesRemoved(clearedIds);
                setTracks((previous) => previous.map((track) => (
                    track.id === keepId
                        ? track
                        : {
                            ...track,
                            cachedSize: 0,
                            cachedVersion: null,
                            cachedAt: null,
                            cacheStale: false,
                            cachedFilename: null,
                            cachedFormat: track.format || null,
                            lyricCached: false,
                            lyricCachedVersion: null,
                        }
                )));
                setConfirm(null);
                await refreshCacheStats();
                showMessage(`已清理本地缓存，释放 ${formatBytes(Number(result?.removedBytes) || 0)}`);
            },
        });
    };

    useAndroidBack(() => {
        if (headerMenuOpen) {
            setHeaderMenuOpen(false);
            return true;
        }
        if (menuTrackId) {
            setMenuTrackId('');
            return true;
        }
        if (searchOpen) {
            closeSearch();
            return true;
        }
        if (folderPath) {
            goParentFolder();
            return true;
        }
        return false;
    }, {enabled: headerMenuOpen || !!menuTrackId || searchOpen || !!folderPath});

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>音乐</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                </div>
            </div>
        );
    }

    const rootPath = status?.rootPath || '/apps/个人工作台';

    return (
        <div className="page-pad music-page">
            <div className="page-header music-header">
                <div>
                    <h2>音乐</h2>
                    <p className="muted music-header-desc">
                        递归读取百度网盘 <code>{rootPath}/{MUSIC_DIR}</code> 目录（含子文件夹），支持在线缓存、歌词同步与睡眠定时。
                    </p>
                </div>
                <div className="music-header-actions">
                    <button
                        className="music-play-all"
                        onClick={handlePlayAll}
                        disabled={!playableTracks.length || (currentInView && isPreparing)}
                        title={playAllLabel}
                        aria-label={playAllLabel}
                    >
                        {currentInView && isPreparing
                            ? <span className="spinner small light"/>
                            : <MusicIcon name={currentInView && isPlaying ? 'pause' : 'play'} size={18}/>}
                    </button>
                    <button className="btn" onClick={load} disabled={loading || autoRunning}>
                        {loading ? '刷新中…' : '刷新'}
                    </button>
                    <div className="music-header-menu-wrap">
                        <button
                            className="btn"
                            onClick={() => setHeaderMenuOpen((value) => !value)}
                            disabled={autoRunning}
                            aria-label="更多操作"
                        >
                            更多 ⋯
                        </button>
                        {headerMenuOpen ? (
                            <div className="music-header-menu">
                                <button onClick={() => runAuto('lyrics', null)} disabled={autoRunning || !mergedTracks.length}>
                                    自动匹配全部歌词
                                </button>
                                <button onClick={() => runAuto('metadata', null)} disabled={autoRunning || !mergedTracks.length}>
                                    自动编辑全部音频标签
                                </button>
                                <button onClick={askAiFixAll} disabled={autoRunning || !mergedTracks.length}>
                                    AI 纠正全部歌曲信息
                                </button>
                                <button
                                    className={lowQualityOnly ? 'is-active' : ''}
                                    onClick={() => {
                                        setLowQualityOnly((value) => !value);
                                        setHeaderMenuOpen(false);
                                    }}
                                    disabled={!mergedTracks.length || (!lowQualityCount && !lowQualityOnly)}
                                >
                                    {lowQualityOnly ? '显示全部歌曲' : `仅显示低音质歌曲（${lowQualityCount}）`}
                                </button>
                                <button
                                    className="danger"
                                    onClick={askClearCache}
                                    disabled={autoRunning || (!cacheStats.audioCount && !cacheStats.lyricCount && !cachedCount)}
                                >
                                    清理本地缓存{`（${cachedCount} 首${cacheStats.audioBytes > 0 ? ` · ${formatBytes(cacheStats.audioBytes)}` : ''}）`}
                                </button>
                            </div>
                        ) : null}
                    </div>
                </div>
            </div>

            {headerMenuOpen ? <div className="music-menu-mask" onClick={() => setHeaderMenuOpen(false)}/> : null}

            <div className={`music-toolbar ${searchOpen || searching ? 'search-open' : ''}`}>
                <button
                    className="music-online-toggle"
                    onClick={() => openOnlineSearch(null)}
                    disabled={autoRunning}
                    aria-label="在线全网搜索下载歌曲"
                    title="在线全网搜索下载歌曲"
                >
                    <MusicIcon name="online" size={18}/>
                </button>
                <button
                    className="music-search-toggle"
                    onClick={() => {
                        if (searchOpen || searching) {
                            closeSearch();
                        } else {
                            setSearchOpen(true);
                        }
                    }}
                    aria-label={searchOpen || searching ? '关闭搜索' : '搜索音乐'}
                    title={searchOpen || searching ? '关闭搜索' : '搜索音乐'}
                >
                    <MusicIcon name={searchOpen || searching ? 'close' : 'search'} size={18}/>
                </button>
                <div className={`music-search books-search ${searchOpen || searching ? 'is-open' : ''}`}>
                    <span className="books-search-icon" aria-hidden="true">⌕</span>
                    <input
                        ref={searchInputRef}
                        className="input"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key !== 'Escape') return;
                            if (keyword) {
                                setKeyword('');
                            } else {
                                closeSearch();
                            }
                        }}
                        placeholder="搜索歌名、歌手、专辑或文件夹"
                        aria-label="搜索歌名、歌手、专辑或文件夹"
                    />
                    {keyword ? (
                        <button className="books-search-clear" onClick={() => setKeyword('')} aria-label="清空搜索">×</button>
                    ) : null}
                </div>
                <div className="music-summary muted small">
                    {searching ? `找到 ${visibleTracks.length} 首` : `共 ${visibleTracks.length} 首`}
                    {lowQualityOnly ? (
                        <button
                            className="music-low-filter-chip"
                            onClick={() => setLowQualityOnly(false)}
                            title="清除低音质筛选"
                        >
                            低音质 · 清除
                        </button>
                    ) : null}
                </div>
            </div>

            {folderPath && !searching ? (
                <div className="music-folder-nav">
                    <button className="music-folder-back" onClick={goParentFolder} aria-label="返回上级文件夹">← 返回</button>
                    <div className="music-breadcrumb">
                        <button onClick={() => setFolderPath('')}>音乐</button>
                        {normalizeFolderPath(folderPath).split('/').filter(Boolean).map((part, index, parts) => {
                            const path = parts.slice(0, index + 1).join('/');
                            return (
                                <React.Fragment key={path}>
                                    <span>/</span>
                                    <button onClick={() => setFolderPath(path)}>{part}</button>
                                </React.Fragment>
                            );
                        })}
                    </div>
                </div>
            ) : null}

            {offline ? <div className="banner warn">离线缓存模式：曲库列表与已缓存歌曲来自本机，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error">{error}</div> : null}
            {autoRunning ? (
                <div className="banner info music-auto-banner">
                    <span className="spinner small"/>
                    <span>{autoText || '正在自动处理曲库，请稍候…'}</span>
                </div>
            ) : null}
            {message ? <div className={`banner ${messageKind}`}>{message}</div> : null}

            {loading && mergedTracks.length === 0 ? (
                <div className="books-empty card">
                    <span className="spinner"/>
                    <div className="books-empty-title">正在加载音乐…</div>
                </div>
            ) : visibleTracks.length === 0 ? (
                <div className="books-empty card">
                    {keyword.trim() ? (
                        <>
                            <div className="books-empty-icon">⌕</div>
                            <div className="books-empty-title">没有找到匹配的音乐</div>
                            <div className="muted small">换个关键词试试，或清空搜索条件</div>
                            <button className="btn primary" onClick={() => setKeyword('')}>清空搜索</button>
                        </>
                    ) : (
                        <>
                            <div className="books-empty-icon">♫</div>
                            <div className="books-empty-title">音乐库为空</div>
                            <div className="muted small">请在「网盘」中上传音频文件到「音乐」目录，或直接在百度网盘 App 中增删文件</div>
                            <button className="btn primary" onClick={load} disabled={loading}>刷新</button>
                        </>
                    )}
                </div>
            ) : (
                <div className="music-list card flush">
                    {listEntries.map((entry) => {
                        if (entry.type === 'folder') {
                            const folder = entry.folder;
                            const open = () => openFolder(folder.path);
                            return (
                                <div
                                    key={`folder:${folder.path}`}
                                    className="music-folder-row"
                                    role="button"
                                    tabIndex={0}
                                    onClick={open}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' || event.key === ' ') {
                                            event.preventDefault();
                                            open();
                                        }
                                    }}
                                >
                                    <span className="music-folder-icon" aria-hidden="true">
                                        <MusicIcon name="folder" size={20}/>
                                    </span>
                                    <span className="music-folder-name">{folder.name}</span>
                                    <span className="music-folder-count">{folder.count} 首</span>
                                    <span className="music-folder-arrow" aria-hidden="true">›</span>
                                </div>
                            );
                        }
                        const track = entry.track;
                        const info = trackCacheInfo(track, cacheInfo);
                        const cached = Number(info.cachedSize || 0) > 0;
                        const stale = cached && !!info.cacheStale;
                        const current = currentTrack?.id === track.id;
                        const preparing = current && isPreparing;
                        const streaming = current && isStreaming && !isPreparing;
                        const playing = current && isPlaying && !isPreparing;
                        const formatInfo = formatSupportInfo(track.format || track.filename);
                        const quality = trackAudioQuality(track, info);
                        const qualityTitle = qualitySummary(track, info);
                        const qualityKnown = quality.tier !== 'unknown';
                        const menuOpen = menuTrackId === track.id;
                        const progressPercent = current && isPreparing
                            ? (downloadProgress?.percent ?? 0)
                            : null;
                        return (
                            <div
                                key={track.id}
                                className={`music-row ${current ? 'is-current' : ''}`}
                                role="button"
                                tabIndex={0}
                                onClick={() => handleRowClick(track)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault();
                                        handleRowClick(track);
                                    }
                                }}
                            >
                                <div className="music-row-art">
                                    <MusicArtwork track={track} size="row"/>
                                    {current ? (
                                        <span className="music-current-badge" aria-hidden="true">
                                            <MusicIcon name={playing ? 'note' : 'pause'} size={10}/>
                                        </span>
                                    ) : null}
                                </div>
                                <div className="music-row-main">
                                    <div className="music-row-title-line">
                                        <span className="music-row-title">{track.title || '未命名音乐'}</span>
                                        {current ? (
                                            <span className="music-current-tag" title={current && playerError ? playerError : undefined}>
                                                {preparing
                                                    ? `缓存中${progressPercent != null ? ` ${progressPercent}%` : ''}`
                                                    : current && playerError
                                                        ? '无法播放'
                                                        : streaming
                                                            ? (playing ? '在线播放' : isBuffering ? '在线缓冲中' : '在线播放已暂停')
                                                            : playing ? '播放中' : isBuffering ? '缓冲中' : '已暂停'}
                                            </span>
                                        ) : null}
                                    </div>
                                    <div className="music-row-sub">
                                        <span className="music-row-sub-text">{trackSubtitle(track)}</span>
                                        <span
                                            className={`music-format-tag ${formatInfo.supported === false ? 'is-warn' : ''}`.trim()}
                                            title={formatInfo.hint || undefined}
                                        >
                                            {String(track.format || 'audio').toUpperCase()}{formatInfo.supported === false ? ' ⚠' : ''}
                                        </span>
                                        {qualityKnown ? (
                                            <span
                                                className={`music-quality-tag ${qualityTierClass(quality.tier)}`.trim()}
                                                title={qualityTitle}
                                            >
                                                {qualityTierLabel(quality.tier)}
                                            </span>
                                        ) : null}
                                        {Number(track.duration) > 0 ? (
                                            <span className="music-duration">{formatDurationSeconds(track.duration)}</span>
                                        ) : null}
                                    </div>
                                    {track.folder ? (
                                        <div className="music-row-meta">
                                            <span className="music-folder-tag" title={`${MUSIC_DIR}/${track.folder}`}>
                                                {track.folder}
                                            </span>
                                        </div>
                                    ) : null}
                                </div>
                                <div className="music-row-actions" onClick={(event) => event.stopPropagation()}>
                                    <button
                                        className="music-row-more"
                                        onClick={() => setMenuTrackId(menuOpen ? '' : track.id)}
                                        aria-label="歌曲操作"
                                    >⋯</button>
                                    {menuOpen ? (
                                        <div className="music-row-menu" onClick={(event) => event.stopPropagation()}>
                                            {!cached && qualityTitle ? (
                                                <div className="music-row-menu-info">
                                                    <span>{qualityTitle}</span>
                                                </div>
                                            ) : null}
                                            {cached ? (
                                                <div className="music-row-menu-info">
                                                    <span>{stale ? `已缓存 ${formatBytes(info.cachedSize)} · 有新版本` : `已缓存 ${formatBytes(info.cachedSize)}`}</span>
                                                    {qualityTitle ? <span>{qualityTitle}</span> : null}
                                                    {track.hasLrc ? (
                                                        <span>{info.lyricCached ? '歌词已缓存' : '歌词未缓存'}</span>
                                                    ) : null}
                                                </div>
                                            ) : null}
                                            <button onClick={() => openRenameTrack(track)} disabled={autoRunning || renaming}>
                                                重命名文件
                                            </button>
                                            <button onClick={() => openTagEditor(track)} disabled={autoRunning || tagEditor?.saving}>
                                                编辑音频标签
                                            </button>
                                            <button onClick={() => openCorrectTrackName(track)} disabled={autoRunning || renaming}>
                                                AI 纠正歌曲信息
                                            </button>
                                            <button onClick={() => openOnlineSearch(track)} disabled={autoRunning || renaming}>
                                                在线更换更好版本
                                            </button>
                                            <button onClick={() => runAuto('lyrics', track)} disabled={autoRunning}>
                                                自动搜索歌词
                                            </button>
                                            <button onClick={() => runAuto('metadata', track)} disabled={autoRunning}>
                                                自动编辑音频标签
                                            </button>
                                            {cached ? (
                                                <button className="danger" onClick={() => askRemoveCache(track)}>
                                                    删除本地缓存
                                                </button>
                                            ) : null}
                                            <button className="danger" onClick={() => askDeleteTrack(track)}>
                                                删除音乐
                                            </button>
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {menuTrackId ? <div className="music-menu-mask" onClick={() => setMenuTrackId('')}/> : null}

            <TagEditorModal
                editor={tagEditor}
                onClose={() => setTagEditor(null)}
                onChange={changeTagEditor}
                onSave={saveTagEditor}
            />

            <FixNameModal
                fix={fixPreview}
                onClose={() => {
                    if (!fixPreview?.saving) setFixPreview(null);
                }}
                onChange={changeFixPreview}
                onConfirm={submitFixPreview}
            />

            <OnlineMusicModal
                open={!!onlineModal}
                replaceTrack={onlineModal?.track || null}
                defaultFolder={folderPath}
                onClose={() => setOnlineModal(null)}
                onDownloaded={handleOnlineDownloaded}
                onReplaced={handleOnlineReplaced}
            />

            <PromptModal
                open={!!renameTrack}
                title="重命名音频文件"
                label={renameTrack ? `当前文件：${MUSIC_DIR}/${renameTrack.folder ? `${renameTrack.folder}/` : ''}${renameTrack.filename || ''}（请保留 .${extensionOf(renameTrack.filename || renameTrack.format)} 扩展名，歌词文件会同步重命名）` : ''}
                initialValue={renameTrack?.filename || ''}
                confirmText="保存"
                busy={renaming}
                onCancel={() => setRenameTrack(null)}
                onConfirm={saveRenameTrack}
            />

            <ConfirmModal
                open={!!confirm}
                title={confirm?.title}
                message={confirm?.message}
                confirmText={confirm?.confirmText}
                danger={!!confirm?.danger}
                busy={renaming}
                onCancel={() => setConfirm(null)}
                onConfirm={async () => {
                    try {
                        await confirm.action();
                    } catch (err) {
                        setConfirm(null);
                        showMessage(`操作失败：${errorText(err)}`, 'error');
                    }
                }}
            />
        </div>
    );
}
