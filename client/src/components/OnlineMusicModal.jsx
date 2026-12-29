import React, {useCallback, useEffect, useRef, useState} from 'react';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import CloseIcon from '@mui/icons-material/Close';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {formatDurationSeconds} from '../music.js';
import {Modal} from './Modal.jsx';
import MusicIcon from './MusicIcons.jsx';

const SOURCE_LABELS = {
    hk0: 'HK0 无损',
    tunehub: 'TuneHub',
    gdstudio: 'GD 音乐台',
    xiaobai: '小白音乐',
    jamendo: 'Jamendo',
    ccmixter: 'ccMixter',
    opengameart: 'OpenGameArt',
    fma: 'FMA',
    wikimedia: '维基共享',
    server: '音乐服务',
    netease: '网易云',
    qq: 'QQ 音乐',
    kuwo: '酷我',
    kugou: '酷狗',
};

const FALLBACK_SOURCE_OPTIONS = [
    {value: '', label: '全部来源'},
    {value: 'hk0', label: 'HK0 无损'},
    {value: 'tunehub', label: 'TuneHub'},
    {value: 'gdstudio', label: 'GD 音乐台'},
];

function sourceLabel(value) {
    return SOURCE_LABELS[value] || value || '在线';
}

export default function OnlineMusicModal({
    open,
    replaceTrack = null,
    defaultFolder = '',
    onClose,
    onDownloaded,
    onReplaced,
}) {
    const [keyword, setKeyword] = useState('');
    const [source, setSource] = useState('');
    const [sourceOptions, setSourceOptions] = useState(FALLBACK_SOURCE_OPTIONS);
    const [results, setResults] = useState([]);
    const [sourceErrors, setSourceErrors] = useState([]);
    const [loading, setLoading] = useState(false);
    const [searched, setSearched] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(null);
    const [pending, setPending] = useState(null);
    const [progress, setProgress] = useState(null);
    const [minimized, setMinimized] = useState(false);
    const [previewKey, setPreviewKey] = useState('');
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewPlaying, setPreviewPlaying] = useState(false);
    const searchSeqRef = useRef(0);
    const previewAudioRef = useRef(null);
    const previewReqRef = useRef(0);

    const stopPreview = useCallback((resetKey = true) => {
        previewReqRef.current += 1;
        const audio = previewAudioRef.current;
        if (audio) {
            try { audio.pause(); } catch { /* ignore */ }
            try { audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
        }
        setPreviewLoading(false);
        setPreviewPlaying(false);
        if (resetKey) setPreviewKey('');
    }, []);

    const ensurePreviewAudio = useCallback(() => {
        if (previewAudioRef.current) return previewAudioRef.current;
        const audio = new Audio();
        audio.preload = 'none';
        audio.addEventListener('ended', () => {
            setPreviewPlaying(false);
            setPreviewKey('');
        });
        audio.addEventListener('pause', () => {
            setPreviewPlaying(false);
        });
        audio.addEventListener('play', () => {
            setPreviewPlaying(true);
        });
        audio.addEventListener('error', () => {
            // 忽略主动清空 src 触发的错误
            if (!previewAudioRef.current?.getAttribute('src')) return;
            setPreviewPlaying(false);
            setPreviewLoading(false);
            setPreviewKey('');
            setError('试听失败，请稍后重试或切换来源');
        });
        previewAudioRef.current = audio;
        return audio;
    }, []);

    const togglePreview = useCallback(async (song, key) => {
        if (busy || loading) return;
        const audio = ensurePreviewAudio();
        // 同一首：切换暂停/继续
        if (previewKey === key && !previewLoading) {
            if (audio.paused) {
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

        const req = ++previewReqRef.current;
        stopPreview(false);
        setPreviewKey(key);
        setPreviewLoading(true);
        setError('');
        try {
            const url = await api.musicOnlinePreviewUrl(song.id);
            if (req !== previewReqRef.current) return;
            audio.src = url;
            audio.currentTime = 0;
            await audio.play();
            if (req !== previewReqRef.current) return;
            setPreviewLoading(false);
            setPreviewPlaying(true);
        } catch (err) {
            if (req !== previewReqRef.current) return;
            stopPreview(true);
            setError(errorText(err) || '试听失败，请稍后重试');
        }
    }, [busy, loading, previewKey, previewLoading, ensurePreviewAudio, stopPreview]);

    const runSearch = useCallback(async (rawKeyword, rawSource) => {
        const kw = String(rawKeyword ?? '').trim();
        if (!kw) {
            setError('请输入搜索关键词');
            return;
        }
        stopPreview();
        const seq = ++searchSeqRef.current;
        setLoading(true);
        setError('');
        setNotice('');
        setPending(null);
        setSourceErrors([]);
        try {
            const data = await api.musicOnlineSearch(
                kw,
                rawSource || '',
                replaceTrack?.title || '',
                replaceTrack?.artist || '',
            );
            if (seq !== searchSeqRef.current) return;
            setResults(Array.isArray(data?.items) ? data.items : []);
            setSourceErrors(Array.isArray(data?.errors) ? data.errors : []);
            setSearched(true);
        } catch (err) {
            if (seq !== searchSeqRef.current) return;
            setResults([]);
            setSourceErrors([]);
            setSearched(true);
            setError(errorText(err));
        } finally {
            if (seq === searchSeqRef.current) setLoading(false);
        }
    }, [replaceTrack?.title, replaceTrack?.artist, stopPreview]);

    useEffect(() => {
        if (!open) {
            searchSeqRef.current += 1;
            setMinimized(false);
            stopPreview();
            return undefined;
        }
        stopPreview();
        setMinimized(false);
        const initialKeyword = replaceTrack
            ? [replaceTrack.title, replaceTrack.artist]
                .map((value) => String(value || '').trim())
                .filter(Boolean)
                .join(' ')
            : '';
        setKeyword(initialKeyword);
        setSource('');
        setResults([]);
        api.musicOnlineSources().then((data) => {
            const list = Array.isArray(data?.sources) ? data.sources : [];
            const options = [{value: '', label: '全部来源'}].concat(
                list
                    .filter((item) => item && item.id)
                    .map((item) => ({
                        value: String(item.id),
                        label: SOURCE_LABELS[String(item.id)] || item.name || String(item.id),
                    })),
            );
            if (options.length > 1) {
                setSourceOptions(options);
            } else {
                setSourceOptions(FALLBACK_SOURCE_OPTIONS);
            }
        }).catch(() => {
            setSourceOptions(FALLBACK_SOURCE_OPTIONS);
        });
        setSourceErrors([]);
        setSearched(false);
        setLoading(false);
        setError('');
        setNotice('');
        setBusy(null);
        setPending(null);
        setProgress(null);
        if (initialKeyword) {
            void runSearch(initialKeyword, '');
        }
        return () => {
            searchSeqRef.current += 1;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, replaceTrack?.id]);

    useEffect(() => {
        if (!open) return undefined;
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
                } else if (payload.phase === 'upload') {
                    setProgress({phase: 'upload', percent: null});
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
        };
    }, [open]);

    const performDownload = async (song, key) => {
        if (busy || loading) return;
        stopPreview();
        setBusy({key, action: 'download', song});
        setProgress({phase: 'prepare'});
        setError('');
        setNotice('');
        let result = null;
        try {
            result = await api.musicOnlineDownload({
                source: song.source,
                onlineId: song.id,
                ext: song.ext || '',
                title: song.title,
                artist: song.artist || '',
                album: song.album || '',
                quality: 'high',
                folder: defaultFolder || '',
                duration: song.duration || null,
            });
            const sizeText = Number(result?.size) > 0 ? ` · ${formatBytes(Number(result.size))}` : '';
            const qualityText = result?.quality ? ` · ${result.quality}` : '';
            setNotice(
                `已下载《${result?.title || song.title}》到 ${result?.path || '音乐'}（${String(result?.format || '').toUpperCase()}${sizeText}${qualityText}）`,
            );
            try {
                await onDownloaded?.(result, song);
            } catch {
                /* 列表刷新失败不影响下载结果 */
            }
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(null);
            setProgress(null);
        }
        return result;
    };

    const performReplace = async (song, key) => {
        if (busy || loading || !replaceTrack) return;
        stopPreview();
        setPending(null);
        setBusy({key, action: 'replace', song});
        setProgress({phase: 'prepare'});
        setError('');
        setNotice('');
        let replaced = false;
        try {
            const result = await api.musicOnlineReplace({
                trackId: replaceTrack.id,
                path: replaceTrack.path || replaceTrack.remotePath,
                version: replaceTrack.version,
                format: replaceTrack.format,
                source: song.source,
                onlineId: song.id,
                ext: song.ext || '',
                title: song.title || replaceTrack.title || '',
                artist: song.artist || replaceTrack.artist || '',
                album: song.album || replaceTrack.album || '',
                quality: 'high',
                duration: song.duration || replaceTrack.duration || null,
            });
            replaced = true;
            try {
                await onReplaced?.(result, replaceTrack, song);
            } catch {
                /* 列表刷新失败不影响替换结果 */
            }
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(null);
            setProgress(null);
        }
        if (replaced) onClose?.();
    };

    const handleAction = (song, key) => {
        if (busy || loading) return;
        setError('');
        setNotice('');
        setPending(null);
        if (replaceTrack) {
            setPending({song, key});
            return;
        }
        void performDownload(song, key);
    };

    const handleSource = (value) => {
        if (value === source || busy || loading) return;
        setSource(value);
        if (keyword.trim()) void runSearch(keyword, value);
    };

    if (!open) return null;

    const percent = progress?.phase === 'download' ? progress.percent : null;
    const busyName = busy ? `《${busy.song?.title || '未命名音乐'}》` : '';
    let busyText = '';
    if (busy) {
        if (progress?.phase === 'resolving') {
            busyText = `正在解析 ${sourceLabel(busy.song?.source)} 音源…`;
        } else if (progress?.phase === 'download') {
            busyText = percent != null
                ? `正在下载${busyName} ${percent}%…`
                : `正在下载${busyName}…`;
        } else if (progress?.phase === 'upload') {
            busyText = `正在上传${busyName} 到百度网盘…`;
        } else {
            busyText = `${busy.action === 'replace' ? '正在准备替换' : '正在准备下载'}${busyName}…`;
        }
    }
    const currentFormat = String(replaceTrack?.format || '').toUpperCase();
    const currentSize = Number(replaceTrack?.size) > 0 ? formatBytes(Number(replaceTrack.size)) : '';
    const currentDuration = Number(replaceTrack?.duration) > 0
        ? formatDurationSeconds(replaceTrack.duration)
        : '';
    const targetFolder = defaultFolder ? `音乐/${defaultFolder}` : '音乐';
    const partialErrors = sourceErrors.length
        ? sourceErrors.map((item) => `${sourceLabel(item.source)}：${item.message}`).join('；')
        : '';

    if (minimized) {
        return (
            <div className="online-bg-status" role="status" aria-live="polite">
                {busy ? <CircularProgress size={15} aria-hidden="true"/> : null}
                <span className="online-bg-text">
                    {busy ? busyText : (error || notice || '在线音乐操作已完成')}
                </span>
                <IconButton
                    size="small"
                    className="online-bg-open"
                    onClick={() => setMinimized(false)}
                    aria-label="查看"
                    title="查看"
                >
                    <MusicIcon name="down" size={18}/>
                </IconButton>
                {!busy ? (
                    <IconButton
                        size="small"
                        aria-label="关闭提示"
                        onClick={() => {
                            setMinimized(false);
                            onClose?.();
                        }}
                    >
                        <CloseIcon fontSize="small"/>
                    </IconButton>
                ) : null}
            </div>
        );
    }

    return (
        <Modal
            open={open}
            title={replaceTrack ? '在线搜索并更换歌曲' : '在线全网搜索下载'}
            width={720}
            onClose={busy ? () => setMinimized(true) : onClose}
            footer={(
                <IconButton
                    color="inherit"
                    onClick={busy ? () => setMinimized(true) : onClose}
                    aria-label={busy ? '后台运行' : '关闭'}
                    title={busy ? '后台运行' : '关闭'}
                >
                    <MusicIcon name={busy ? 'down' : 'close'} size={20}/>
                </IconButton>
            )}
        >
            <div className="online-music-modal">
                {replaceTrack ? (
                    <div className="online-current">
                        <div className="online-current-title">
                            为当前歌曲更换更好版本
                        </div>
                        <div className="online-current-main">
                            <strong>{replaceTrack.title || '未命名音乐'}</strong>
                            {replaceTrack.artist ? ` · ${replaceTrack.artist}` : ''}
                        </div>
                        <div className="muted small">
                            当前文件：{replaceTrack.filename || '—'}
                            {currentFormat ? ` · ${currentFormat}` : ''}
                            {currentSize ? ` · ${currentSize}` : ''}
                            {currentDuration ? ` · ${currentDuration}` : ''}
                        </div>
                        <div className="muted small">
                            替换后会按在线歌曲信息规范化文件名为「歌名 - 歌手」，重新写入歌名/歌手/专辑标签与网盘文件，同步重命名同名歌词并清理旧本地缓存。
                        </div>
                    </div>
                ) : (
                    <p className="field-hint">
                        通过音乐服务免费音源搜索，默认过滤翻唱/Live/伴奏等版本，优先下载 FLAC 无损保存到「{targetFolder}」并写入音频标签。
                    </p>
                )}

                <div className="online-search-row">
                    <TextField
                        className="jt-input"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value || '')}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' && !loading && !busy) {
                                void runSearch(keyword, source);
                            }
                        }}
                        placeholder="输入歌名、歌手，例如：晴天 周杰伦"
                        slotProps={{htmlInput: {'aria-label': '在线搜索歌曲关键词'}}}
                        disabled={!!busy}
                    />
                    <IconButton
                        className="online-search-btn"
                        onClick={() => runSearch(keyword, source)}
                        disabled={loading || !!busy || !keyword.trim()}
                        aria-label={loading ? '搜索中…' : '搜索'}
                        title={loading ? '搜索中…' : '搜索'}
                    >
                        {loading ? <CircularProgress size={16} color="inherit" aria-hidden="true"/> : <MusicIcon name="search" size={18}/>}
                    </IconButton>
                </div>

                <div className="online-filters">
                    <ToggleButtonGroup
                        exclusive
                        className="jt-segment online-sources"
                        value={source || 'all'}
                        onChange={(event, next) => {
                            if (!next) return;
                            handleSource(next === 'all' ? '' : next);
                        }}
                        aria-label="音乐来源"
                    >
                        {sourceOptions.map((option) => (
                            <ToggleButton
                                key={option.value || 'all'}
                                value={option.value || 'all'}
                                disabled={loading || !!busy}
                            >
                                <span>{option.label}</span>
                            </ToggleButton>
                        ))}
                    </ToggleButtonGroup>
                    <div className="online-quality">
                        <span>下载音质：由音乐服务自动选择，优先无损 FLAC</span>
                    </div>
                </div>

                {partialErrors ? (
                    <div className="banner warn" role="status">部分来源搜索失败：{partialErrors}</div>
                ) : null}
                {error ? <div className="banner error" role="alert">{error}</div> : null}
                {notice ? <div className="banner info" role="status">{notice}</div> : null}
                {busy ? (
                    <div className="banner info online-progress" role="status">
                        <CircularProgress size={15} aria-hidden="true"/>
                        <span className="online-progress-text">{busyText}</span>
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

                {pending ? (
                    <div className="online-confirm" role="status">
                        <div>
                            将用「{sourceLabel(pending.song.source)} · {pending.song.title}
                            {pending.song.quality ? ` · ${pending.song.quality}` : ''}」替换当前歌曲
                            《{replaceTrack?.title || '未命名音乐'}》，替换后旧音频文件会被删除。
                        </div>
                        <div className="online-confirm-actions">
                            <IconButton
                                className="online-confirm-btn"
                                size="small"
                                onClick={() => setPending(null)}
                                disabled={!!busy}
                                aria-label="取消替换"
                                title="取消替换"
                            >
                                <MusicIcon name="close" size={18}/>
                            </IconButton>
                            <IconButton
                                className="online-confirm-btn is-primary"
                                size="small"
                                onClick={() => performReplace(pending.song, pending.key)}
                                disabled={!!busy}
                                aria-label="确认替换"
                                title="确认替换"
                            >
                                <MusicIcon name="check" size={18}/>
                            </IconButton>
                        </div>
                    </div>
                ) : null}

                <div className="online-results" aria-busy={loading}>
                    {loading ? (
                        <div className="online-empty" role="status">
                            <CircularProgress size={15} aria-hidden="true"/>
                            <span>正在全网搜索歌曲…</span>
                        </div>
                    ) : results.length === 0 ? (
                        <div className="online-empty" role="status">
                            {searched
                                ? '没有找到匹配的歌曲，换个关键词或来源试试'
                                : '输入歌名或歌手后点击搜索'}
                        </div>
                    ) : results.map((song, index) => {
                        const key = `${song.source}:${song.id}:${index}`;
                        const isBusy = busy?.key === key;
                        const isPreviewActive = previewKey === key;
                        const isPreviewLoading = isPreviewActive && previewLoading;
                        const isPreviewPlaying = isPreviewActive && previewPlaying;
                        const subParts = [
                            song.artist || '未知歌手',
                            song.album,
                            Number(song.duration) > 0 ? formatDurationSeconds(song.duration) : '',
                            song.quality,
                        ].filter(Boolean);
                        return (
                            <div
                                className={`online-result-row ${isBusy ? 'is-busy' : ''} ${isPreviewActive ? 'is-previewing' : ''}`.trim()}
                                key={key}
                            >
                                <div className="online-result-main">
                                    <div className="online-result-title-line">
                                        <span className="online-result-title" title={song.title}>
                                            {song.title || '未命名音乐'}
                                        </span>
                                        <span className={`online-source-badge source-${song.source}`}>
                                            {sourceLabel(song.source)}
                                        </span>
                                        {song.paid ? (
                                            <span className="online-paid-badge" title="该音源标记为付费，可能仅提供试听，建议优先选择其他来源或其他版本">
                                                付费
                                            </span>
                                        ) : null}
                                    </div>
                                    <div className="online-result-sub muted small" title={subParts.join(' · ')}>
                                        {subParts.join(' · ')}
                                    </div>
                                </div>
                                <div className="online-result-actions">
                                    <IconButton
                                        size="small"
                                        className={`online-result-btn online-preview-btn ${isPreviewPlaying ? 'is-active' : ''}`.trim()}
                                        onClick={() => { void togglePreview(song, key); }}
                                        disabled={!!busy || loading || (previewLoading && !isPreviewActive)}
                                        aria-label={isPreviewLoading ? '试听加载中' : (isPreviewPlaying ? '暂停试听' : '试听')}
                                        title={isPreviewLoading ? '试听加载中' : (isPreviewPlaying ? '暂停试听' : '试听')}
                                    >
                                        {isPreviewLoading
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name={isPreviewPlaying ? 'pause' : 'play'} size={18}/>}
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        className="online-result-btn"
                                        onClick={() => handleAction(song, key)}
                                        disabled={!!busy || loading}
                                        aria-label={isBusy
                                            ? (busy.action === 'replace' ? '替换中' : '下载中')
                                            : (replaceTrack ? '替换' : '下载')}
                                        title={isBusy
                                            ? (busy.action === 'replace' ? '替换中' : '下载中')
                                            : (replaceTrack ? '替换' : '下载')}
                                    >
                                        {isBusy
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name={replaceTrack ? 'refresh' : 'online'} size={18}/>}
                                    </IconButton>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </Modal>
    );
}
