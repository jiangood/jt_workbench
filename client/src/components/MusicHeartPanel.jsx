import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import {save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {formatDurationSeconds} from '../music.js';
import MusicIcon from './MusicIcons.jsx';

function buildAudioUrl(fileName) {
    try {
        const internals = window.__TAURI_INTERNALS__;
        if (internals && typeof internals.convertFileSrc === 'function') {
            return internals.convertFileSrc(fileName, 'jtaudio');
        }
    } catch {
        /* ignore */
    }
    return '';
}

function buildExcludeKeys(tracks) {
    const list = [];
    const seen = new Set();
    for (const track of tracks || []) {
        const title = String(track?.title || '').trim();
        if (!title) continue;
        const artist = String(track?.artist || '').trim();
        const key = `${title}\t${artist}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(key);
    }
    return list;
}

function resolveCoverUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (raw.startsWith('//')) return `https:${raw}`;
    if (raw.startsWith('http://')) return `https://${raw.slice(7)}`;
    return raw;
}

export default function MusicHeartPanel({tracks = [], defaultFolder = '', onSaved}) {
    const [items, setItems] = useState([]);
    const [index, setIndex] = useState(0);
    const [loading, setLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [preparingId, setPreparingId] = useState('');
    const [savingId, setSavingId] = useState('');
    const [exportingId, setExportingId] = useState('');
    const [preparedId, setPreparedId] = useState('');
    const [isPlaying, setIsPlaying] = useState(false);
    const [progress, setProgress] = useState(null);
    const [coverFailedId, setCoverFailedId] = useState('');
    const loadSeqRef = useRef(0);
    const moreSeqRef = useRef(0);
    const prepareReqRef = useRef(0);
    const itemsRef = useRef([]);
    const tracksRef = useRef(tracks);
    const preparedRef = useRef(null);
    const seenIdsRef = useRef(new Set());
    const audioRef = useRef(null);

    useEffect(() => {
        itemsRef.current = items;
    }, [items]);

    useEffect(() => {
        tracksRef.current = tracks;
    }, [tracks]);

    const current = items[index] || null;

    const ensureAudio = useCallback(() => {
        if (audioRef.current) return audioRef.current;
        const audio = new Audio();
        audio.preload = 'auto';
        audio.addEventListener('play', () => setIsPlaying(true));
        audio.addEventListener('pause', () => setIsPlaying(false));
        audio.addEventListener('ended', () => setIsPlaying(false));
        audio.addEventListener('error', () => {
            if (!audioRef.current?.getAttribute('src')) return;
            setIsPlaying(false);
        });
        audioRef.current = audio;
        return audio;
    }, []);

    const stopAudio = useCallback((clearPrepared = true) => {
        prepareReqRef.current += 1;
        const audio = audioRef.current;
        if (audio) {
            try {
                audio.pause();
            } catch {
                /* ignore */
            }
            try {
                audio.removeAttribute('src');
                audio.load();
            } catch {
                /* ignore */
            }
        }
        setPreparingId('');
        setIsPlaying(false);
        setProgress(null);
        if (clearPrepared) {
            preparedRef.current = null;
            setPreparedId('');
        }
    }, []);

    const playSong = useCallback(async (song) => {
        if (!song?.id) return;
        const audio = ensureAudio();
        const prepared = preparedRef.current;
        if (prepared && prepared.song.id === song.id) {
            if (audio.paused || audio.ended) {
                if (!audio.getAttribute('src')) {
                    const url = prepared.url || buildAudioUrl(prepared.meta?.fileName || '');
                    if (!url) {
                        setError('无法创建本地试听地址');
                        return;
                    }
                    audio.src = url;
                }
                if (audio.ended) {
                    try {
                        audio.currentTime = 0;
                    } catch {
                        /* ignore */
                    }
                }
                try {
                    await audio.play();
                } catch {
                    setError('试听播放失败，请重试');
                }
            } else {
                audio.pause();
            }
            return;
        }
        stopAudio(false);
        const req = ++prepareReqRef.current;
        setError('');
        setNotice('');
        setPreparingId(song.id);
        setProgress({phase: 'prepare', percent: null});
        try {
            const meta = await api.musicOnlinePreparePreview({
                source: 'hk0',
                onlineId: song.id,
                ext: song.ext || '',
                title: song.title,
                artist: song.artist || '',
                album: song.album || '',
                quality: 'high',
                duration: song.duration || null,
            });
            if (req !== prepareReqRef.current) return;
            const url = buildAudioUrl(String(meta?.fileName || ''));
            if (!url) throw new Error('无法创建本地试听地址');
            setItems((previous) => previous.map((item) => (
                item.id === song.id
                    ? {
                        ...item,
                        quality: meta?.quality || item.quality,
                        ext: meta?.ext || item.ext,
                        cover: item.cover || meta?.cover || null,
                    }
                    : item
            )));
            preparedRef.current = {song, meta, url};
            setPreparedId(song.id);
            setPreparingId('');
            setProgress(null);
            audio.src = url;
            audio.currentTime = 0;
            try {
                await audio.play();
                setNotice(`正在播放《${meta?.title || song.title}》${meta?.quality ? ` · ${meta.quality}` : ''}`);
            } catch {
                setNotice('已下载到本地，点击播放按钮即可试听');
            }
        } catch (err) {
            if (req !== prepareReqRef.current) return;
            preparedRef.current = null;
            setPreparedId('');
            setPreparingId('');
            setProgress(null);
            setError(errorText(err) || '试听准备失败，请稍后重试');
        }
    }, [ensureAudio, stopAudio]);

    const loadBatch = useCallback(async ({keepNotice = false} = {}) => {
        const seq = ++loadSeqRef.current;
        moreSeqRef.current += 1;
        setLoadingMore(false);
        stopAudio(true);
        setIndex(0);
        setLoading(true);
        setError('');
        if (!keepNotice) setNotice('');
        try {
            const exclude = buildExcludeKeys(tracksRef.current);
            const excludeIds = Array.from(seenIdsRef.current);
            const data = await api.musicOnlineDiscover(exclude, excludeIds, 12);
            if (seq !== loadSeqRef.current) return;
            const list = Array.isArray(data?.items) ? data.items : [];
            for (const item of list) {
                if (item?.id) seenIdsRef.current.add(String(item.id));
            }
            setItems(list);
        } catch (err) {
            if (seq !== loadSeqRef.current) return;
            setItems([]);
            setError(errorText(err));
        } finally {
            if (seq === loadSeqRef.current) setLoading(false);
        }
    }, [stopAudio]);

    useEffect(() => {
        void loadBatch();
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('music-online-progress', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (!payload?.phase) return;
                if (payload.phase === 'download') {
                    setProgress({
                        phase: 'download',
                        percent: payload.percent ?? null,
                        received: Number(payload.received) || 0,
                        total: payload.total ?? null,
                    });
                } else if (payload.phase === 'resolving') {
                    setProgress({phase: 'resolving', percent: null});
                }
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
            prepareReqRef.current += 1;
            loadSeqRef.current += 1;
            moreSeqRef.current += 1;
            const audio = audioRef.current;
            if (audio) {
                try {
                    audio.pause();
                } catch {
                    /* ignore */
                }
                try {
                    audio.removeAttribute('src');
                    audio.load();
                } catch {
                    /* ignore */
                }
            }
            preparedRef.current = null;
        };
        // 只在心动面板挂载时加载一批；切到其他页签会卸载并停止试听。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handlePlay = (song) => {
        if (loading || loadingMore || preparingId || savingId || exportingId) return;
        void playSong(song);
    };

    const handleNext = async () => {
        if (loading || loadingMore || preparingId || savingId || exportingId) return;
        setError('');
        setNotice('');
        stopAudio(true);
        if (index + 1 < items.length) {
            setIndex(index + 1);
            return;
        }
        const seq = ++moreSeqRef.current;
        setLoadingMore(true);
        try {
            const exclude = buildExcludeKeys(tracksRef.current);
            const excludeIds = Array.from(seenIdsRef.current);
            const data = await api.musicOnlineDiscover(exclude, excludeIds, 12);
            if (seq !== moreSeqRef.current) return;
            const list = Array.isArray(data?.items) ? data.items : [];
            for (const item of list) {
                if (item?.id) seenIdsRef.current.add(String(item.id));
            }
            if (!list.length) {
                setNotice('暂时没有更多心动推荐了，换一批试试');
                return;
            }
            setItems((previous) => [...previous, ...list]);
            setIndex(index + 1);
        } catch (err) {
            if (seq === moreSeqRef.current) setError(errorText(err));
        } finally {
            if (seq === moreSeqRef.current) setLoadingMore(false);
        }
    };

    const handleLocalDownload = async (song) => {
        if (loading || loadingMore || preparingId || savingId || exportingId) return;
        const prepared = preparedRef.current;
        const previewReady = prepared?.song.id === song.id && !!prepared?.meta?.id;
        const actualExt = (previewReady && prepared?.meta?.ext) || song.ext || 'flac';
        const clean = (value) => String(value || '').replace(/[\\/:*?"<>|]/g, '_').trim();
        const base = [clean(song.title), clean(song.artist)].filter(Boolean).join(' - ') || 'music';
        let target = '';
        try {
            target = await save({defaultPath: `${base}.${actualExt}`});
        } catch (err) {
            setError(errorText(err));
            return;
        }
        if (!target) return;
        if (loading || loadingMore || preparingId || savingId || exportingId) return;
        setExportingId(song.id);
        setError('');
        setNotice('');
        try {
            const result = await api.musicOnlineDownloadLocal({
                source: 'hk0',
                onlineId: song.id,
                ext: actualExt,
                title: song.title,
                artist: song.artist || '',
                album: song.album || '',
                quality: 'high',
                duration: song.duration || null,
                targetPath: String(target),
                previewId: previewReady ? prepared.meta.id : '',
            });
            const sizeText = Number(result?.size) > 0 ? `（${formatBytes(Number(result.size))}）` : '';
            const qualityText = result?.quality ? ` · ${result.quality}` : '';
            setNotice(`已下载《${result?.title || song.title}》到本地：${result?.target || target}${sizeText}${qualityText}`);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setExportingId('');
        }
    };

    const handleSave = async (song) => {
        if (loading || loadingMore || preparingId || savingId || exportingId) return;
        const prepared = preparedRef.current;
        if (!prepared || prepared.song.id !== song.id || !prepared.meta?.id) {
            setError('请先点击播放试听，准备好后再收藏到网盘');
            return;
        }
        setSavingId(song.id);
        setError('');
        setNotice('');
        try {
            const result = await api.musicOnlineSavePrepared(prepared.meta.id, defaultFolder || '');
            const sizeText = Number(result?.size) > 0 ? ` · ${formatBytes(Number(result.size))}` : '';
            const qualityText = result?.quality ? ` · ${result.quality}` : '';
            stopAudio(true);
            const remaining = (itemsRef.current || []).filter((item) => item.id !== song.id);
            itemsRef.current = remaining;
            seenIdsRef.current.add(String(song.id));
            setItems(remaining);
            setNotice(
                `已收藏《${result?.title || song.title}》到 ${result?.path || '音乐'}（${String(result?.format || '').toUpperCase()}${sizeText}${qualityText}）`,
            );
            try {
                await onSaved?.(result, song);
            } catch {
                /* 刷新曲库失败不影响收藏结果 */
            }
            if (!remaining.length) {
                setIndex(0);
                await loadBatch({keepNotice: true});
            } else {
                setIndex((previous) => Math.min(previous, remaining.length - 1));
            }
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSavingId('');
        }
    };

    const preparingSong = preparingId ? items.find((item) => item.id === preparingId) : null;
    const percent = progress?.phase === 'download' ? progress.percent : null;
    let preparingText = '';
    if (preparingId) {
        if (progress?.phase === 'resolving') preparingText = '正在解析 HK0 音源…';
        else if (progress?.phase === 'download') {
            preparingText = percent != null
                ? `正在下载《${preparingSong?.title || '歌曲'}》试听 ${percent}%…`
                : `正在下载《${preparingSong?.title || '歌曲'}》试听…`;
        } else preparingText = '正在准备本地试听…';
    }

    const currentId = current?.id || '';
    const isPreparing = !!currentId && preparingId === currentId;
    const isSaving = !!currentId && savingId === currentId;
    const isExporting = !!currentId && exportingId === currentId;
    const isPrepared = !!currentId && preparedId === currentId;
    const busy = loading || loadingMore || !!preparingId || !!savingId || !!exportingId;
    const canSave = isPrepared && !isSaving && !isExporting;
    const cover = resolveCoverUrl(current?.cover);
    const showCover = !!cover && coverFailedId !== currentId;
    const tags = useMemo(() => {
        if (!current) return [];
        return [
            current.quality,
            Number(current.duration) > 0 ? formatDurationSeconds(current.duration) : '',
            current.paid ? '付费' : '',
        ].filter(Boolean);
    }, [current]);

    return (
        <div className="heart-panel">
            <div className="heart-head">
                <div className="heart-head-copy">
                    <div className="heart-head-title">
                        <MusicIcon name="heartFilled" size={19}/>
                        <span>心动</span>
                    </div>
                    <div className="muted small">为你随机推荐曲库中没有的歌曲，遇见喜欢的一首就收藏到网盘</div>
                </div>
                <IconButton
                    className="heart-refresh"
                    onClick={() => { void loadBatch(); }}
                    disabled={loading || loadingMore || !!preparingId || !!savingId || !!exportingId}
                    aria-label={loading ? '换一批中…' : '换一批'}
                    title={loading ? '换一批中…' : '换一批'}
                >
                    {loading
                        ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                        : <MusicIcon name="refresh" size={18}/>}
                </IconButton>
            </div>

            {preparingId ? (
                <div className="banner info online-progress" role="status">
                    <CircularProgress size={15} aria-hidden="true"/>
                    <span className="online-progress-text">{preparingText}</span>
                    {progress?.phase === 'download' && percent != null ? (
                        <span className="online-progress-percent">{percent}%</span>
                    ) : null}
                    {progress?.phase === 'download' ? (
                        <LinearProgress
                            className="online-progress-track"
                            variant={percent == null ? 'indeterminate' : 'determinate'}
                            value={percent != null ? Math.max(0, Math.min(100, percent)) : 0}
                            aria-hidden="true"
                        />
                    ) : null}
                </div>
            ) : null}
            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {notice ? <div className="banner info" role="status">{notice}</div> : null}

            {loading ? (
                <div className="heart-state" role="status">
                    <CircularProgress size={24} aria-hidden="true"/>
                    <span>正在寻找让你心动的歌…</span>
                </div>
            ) : !current ? (
                <div className="heart-state">
                    <MusicIcon name="heart" size={36}/>
                    <div className="list-state-title">暂时没有心动推荐</div>
                    <div className="muted small">换一批试试，说不定下一首就是你的心动</div>
                    <IconButton
                        className="heart-state-refresh"
                        onClick={() => { void loadBatch(); }}
                        disabled={loading}
                        aria-label="换一批"
                        title="换一批"
                    >
                        <MusicIcon name="refresh" size={18}/>
                    </IconButton>
                </div>
            ) : (
                <div className={`heart-stage${isPrepared && isPlaying ? ' is-playing' : ''}`}>
                    {showCover ? (
                        <div
                            className="heart-stage-bg"
                            style={{backgroundImage: `url(${JSON.stringify(cover)})`}}
                            aria-hidden="true"
                        />
                    ) : (
                        <div className="heart-stage-bg is-fallback" aria-hidden="true"/>
                    )}
                    <div className="heart-card">
                        <div className="heart-cover-wrap">
                            {showCover ? (
                                <img
                                    className="heart-cover"
                                    src={cover}
                                    alt=""
                                    draggable={false}
                                    onError={() => setCoverFailedId(currentId)}
                                />
                            ) : (
                                <div className="heart-cover-fallback" aria-hidden="true">
                                    <MusicIcon name="note" size={64}/>
                                </div>
                            )}
                            <span className="heart-cover-tag">
                                <MusicIcon name="heartFilled" size={13}/>
                                心动推荐
                            </span>
                        </div>
                        <div className="heart-info">
                            <div className="heart-tags">
                                <span className="online-source-badge source-hk0">HK0 无损</span>
                                {tags.map((tag) => (
                                    <span key={tag} className="heart-tag">{tag}</span>
                                ))}
                            </div>
                            <div className="heart-title" title={current.title || '未命名音乐'}>
                                {current.title || '未命名音乐'}
                            </div>
                            <div className="heart-artist" title={current.artist || '未知歌手'}>
                                {current.artist || '未知歌手'}
                            </div>
                            {current.album ? (
                                <div className="heart-album" title={current.album}>
                                    《{current.album}》
                                </div>
                            ) : null}
                            <div className="heart-actions">
                                <Button
                                    variant="contained"
                                    className="heart-play-btn"
                                    onClick={() => handlePlay(current)}
                                    disabled={busy}
                                    startIcon={isPreparing
                                        ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                                        : <MusicIcon name={isPrepared && isPlaying ? 'pause' : 'play'} size={20}/>}
                                >
                                    {isPreparing
                                        ? '准备试听中…'
                                        : isPrepared && isPlaying
                                            ? '暂停试听'
                                            : isPrepared
                                                ? '继续试听'
                                                : '播放试听'}
                                </Button>
                                <Button
                                    variant="outlined"
                                    className="heart-save-btn"
                                    onClick={() => { void handleSave(current); }}
                                    disabled={!canSave || loading || loadingMore}
                                    startIcon={isSaving
                                        ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                                        : <MusicIcon name="heartFilled" size={18}/>}
                                >
                                    {isSaving ? '收藏中…' : '收藏到网盘'}
                                </Button>
                                <IconButton
                                    className="heart-icon-btn"
                                    onClick={() => { void handleLocalDownload(current); }}
                                    disabled={busy}
                                    aria-label={isExporting ? '下载本地中' : '下载到本地'}
                                    title={isExporting ? '下载本地中' : '下载到本地文件'}
                                >
                                    {isExporting
                                        ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                                        : <MusicIcon name="download" size={20}/>}
                                </IconButton>
                                <Button
                                    variant="text"
                                    className="heart-next-btn"
                                    onClick={() => { void handleNext(); }}
                                    disabled={busy}
                                    startIcon={loadingMore
                                        ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                        : <MusicIcon name="next" size={20}/>}
                                >
                                    {loadingMore ? '加载中…' : '换一首'}
                                </Button>
                            </div>
                            <div className="heart-hint muted small">
                                先播放试听，下载到本地后即可收藏到网盘{defaultFolder ? `（音乐/${defaultFolder}）` : '（音乐）'}。
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
