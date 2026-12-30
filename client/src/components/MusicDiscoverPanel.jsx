import React, {useCallback, useEffect, useRef, useState} from 'react';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import {save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {formatDurationSeconds} from '../music.js';
import MusicIcon from './MusicIcons.jsx';

const SOURCE_LABEL = 'HK0 无损';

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

export default function MusicDiscoverPanel({tracks = [], defaultFolder = '', onSaved}) {
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [preparingId, setPreparingId] = useState('');
    const [savingId, setSavingId] = useState('');
    const [exportingId, setExportingId] = useState('');
    const [preparedId, setPreparedId] = useState('');
    const [isPlaying, setIsPlaying] = useState(false);
    const [progress, setProgress] = useState(null);
    const loadSeqRef = useRef(0);
    const prepareReqRef = useRef(0);
    const itemsRef = useRef([]);
    const preparedRef = useRef(null);
    const seenIdsRef = useRef(new Set());
    const audioRef = useRef(null);
    const playSongRef = useRef(null);

    useEffect(() => {
        itemsRef.current = items;
    }, [items]);

    const ensureAudio = useCallback(() => {
        if (audioRef.current) return audioRef.current;
        const audio = new Audio();
        audio.preload = 'auto';
        audio.addEventListener('play', () => setIsPlaying(true));
        audio.addEventListener('pause', () => setIsPlaying(false));
        audio.addEventListener('ended', () => {
            setIsPlaying(false);
            const current = preparedRef.current;
            if (!current) return;
            const list = itemsRef.current || [];
            const index = list.findIndex((item) => item.id === current.song.id);
            if (index < 0 || list.length < 2) return;
            const next = list[(index + 1) % list.length];
            if (next && next.id !== current.song.id) {
                void playSongRef.current?.(next);
            }
        });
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
        const current = preparedRef.current;
        if (current && current.song.id === song.id) {
            if (audio.paused || audio.ended) {
                if (!audio.getAttribute('src')) {
                    const url = current.url || buildAudioUrl(current.meta?.fileName || '');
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

    useEffect(() => {
        playSongRef.current = playSong;
    }, [playSong]);

    const loadBatch = useCallback(async () => {
        const seq = ++loadSeqRef.current;
        stopAudio(true);
        setLoading(true);
        setError('');
        setNotice('');
        try {
            const exclude = buildExcludeKeys(tracks);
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
    }, [tracks, stopAudio]);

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
        // 只在发现面板挂载时加载一批；切到其他页签会卸载并停止试听。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handlePlay = (song) => {
        if (loading || preparingId || savingId || exportingId) return;
        void playSong(song);
    };

    const handleLocalDownload = async (song) => {
        if (loading || preparingId || savingId || exportingId) return;
        const current = preparedRef.current;
        const previewReady = current?.song.id === song.id && !!current?.meta?.id;
        const actualExt = (previewReady && current?.meta?.ext) || song.ext || 'flac';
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
        if (loading || preparingId || savingId || exportingId) return;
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
                previewId: previewReady ? current.meta.id : '',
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
        if (loading || preparingId || savingId || exportingId) return;
        const current = preparedRef.current;
        if (!current || current.song.id !== song.id || !current.meta?.id) {
            setError('请先点击播放，下载到本地后再保存');
            return;
        }
        setSavingId(song.id);
        setError('');
        setNotice('');
        try {
            const result = await api.musicOnlineSavePrepared(current.meta.id, defaultFolder || '');
            const sizeText = Number(result?.size) > 0 ? ` · ${formatBytes(Number(result.size))}` : '';
            const qualityText = result?.quality ? ` · ${result.quality}` : '';
            stopAudio(true);
            setItems((previous) => previous.filter((item) => item.id !== song.id));
            seenIdsRef.current.add(String(song.id));
            setNotice(
                `已保存《${result?.title || song.title}》到 ${result?.path || '音乐'}（${String(result?.format || '').toUpperCase()}${sizeText}${qualityText}）`,
            );
            try {
                await onSaved?.(result, song);
            } catch {
                /* 刷新曲库失败不影响保存结果 */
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

    return (
        <div className="discover-panel">
            <div className="discover-head">
                <div className="discover-head-copy">
                    <div className="discover-title">发现新歌</div>
                    <div className="muted small">
                        从 HK0 随机发现网盘曲库中还没有的歌曲，可随机试听或保存到网盘
                    </div>
                </div>
                <IconButton
                    className="discover-refresh"
                    onClick={() => loadBatch()}
                    disabled={loading || !!preparingId || !!savingId || !!exportingId}
                    aria-label={loading ? '发现中…' : '换一批'}
                    title={loading ? '发现中…' : '换一批'}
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
                <div className="list-state list-state-card" role="status">
                    <CircularProgress size={22} aria-hidden="true"/>
                    <span>正在发现网盘里没有的歌曲…</span>
                </div>
            ) : items.length === 0 ? (
                <div className="list-state list-state-card">
                    <MusicIcon name="discover" size={30}/>
                    <div className="list-state-title">暂时没有发现新歌</div>
                    <div className="muted small">换一批试试，或先在网盘曲库中删除一些歌曲</div>
                    <IconButton
                        className="music-icon-action is-primary"
                        onClick={() => loadBatch()}
                        disabled={loading}
                        aria-label="换一批"
                        title="换一批"
                    >
                        <MusicIcon name="refresh" size={18}/>
                    </IconButton>
                </div>
            ) : (
                <div className="discover-list" aria-busy={loading}>
                    {items.map((song, index) => {
                        const key = `hk0:${song.id}:${index}`;
                        const isPreparing = preparingId === song.id;
                        const isSaving = savingId === song.id;
                        const isExporting = exportingId === song.id;
                        const isPrepared = preparedId === song.id;
                        const isActive = isPrepared || isPreparing || isSaving || isExporting;
                        const subParts = [
                            song.artist || '未知歌手',
                            song.album,
                            Number(song.duration) > 0 ? formatDurationSeconds(song.duration) : '',
                            song.quality,
                        ].filter(Boolean);
                        const disabled = loading || !!preparingId || !!savingId || !!exportingId;
                        const canSave = isPrepared && !isSaving && !isExporting;
                        return (
                            <div
                                key={key}
                                className={`discover-row${isActive ? ' is-active' : ''}${isPrepared && isPlaying ? ' is-playing' : ''}`}
                            >
                                <button
                                    type="button"
                                    className="discover-row-main"
                                    onClick={() => handlePlay(song)}
                                    disabled={disabled}
                                    aria-label={isPrepared && isPlaying ? '暂停播放' : `播放 ${song.title || '未命名音乐'}`}
                                >
                                    <span className="discover-play-icon">
                                        {isPreparing
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name={isPrepared && isPlaying ? 'pause' : 'play'} size={18}/>}
                                    </span>
                                    <span className="discover-row-copy">
                                        <span className="online-result-title-line">
                                            <span className="online-result-title" title={song.title}>
                                                {song.title || '未命名音乐'}
                                            </span>
                                            <span className="online-source-badge source-hk0">{SOURCE_LABEL}</span>
                                            {isPrepared ? (
                                                <span className="online-paid-badge discover-prepared-badge" title="已下载到本地，可试听">
                                                    可试听
                                                </span>
                                            ) : null}
                                        </span>
                                        <span className="online-result-sub muted small" title={subParts.join(' · ')}>
                                            {subParts.join(' · ')}
                                        </span>
                                    </span>
                                </button>
                                <div className="discover-row-actions">
                                    <IconButton
                                        className={`online-result-btn online-preview-btn ${isPrepared ? 'is-active' : ''}`.trim()}
                                        size="small"
                                        onClick={() => handlePlay(song)}
                                        disabled={disabled}
                                        aria-label={isPreparing ? '加载中' : (isPrepared && isPlaying ? '暂停' : '播放')}
                                        title={isPreparing ? '加载中' : (isPrepared && isPlaying ? '暂停' : '试听')}
                                    >
                                        {isPreparing
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name={isPrepared && isPlaying ? 'pause' : 'play'} size={18}/>}
                                    </IconButton>
                                    <IconButton
                                        className="online-result-btn online-preview-btn"
                                        size="small"
                                        onClick={() => { void handleLocalDownload(song); }}
                                        disabled={disabled}
                                        aria-label={isExporting ? '下载本地中' : '下载到本地'}
                                        title={isExporting ? '下载本地中' : '下载到本地文件'}
                                    >
                                        {isExporting
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name="download" size={18}/>}
                                    </IconButton>
                                    <IconButton
                                        className="online-result-btn"
                                        size="small"
                                        onClick={() => { void handleSave(song); }}
                                        disabled={!canSave || disabled}
                                        aria-label={isSaving ? '保存中' : '保存到网盘'}
                                        title={canSave ? '保存到网盘' : '先试听下载到本地后再保存'}
                                    >
                                        {isSaving
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name="online" size={18}/>}
                                    </IconButton>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
