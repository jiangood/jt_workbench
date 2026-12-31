import React, {useCallback, useEffect, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import TextField from '@mui/material/TextField';
import CloseIcon from '@mui/icons-material/Close';
import {save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {formatDurationSeconds} from '../music.js';
import {Modal} from './Modal.jsx';
import MusicIcon from './MusicIcons.jsx';

const SOURCE_LABELS = {
    hk0: 'HK0 无损',
    migu: '咪咕无损',
    netease: '网易云无损',
};

function sourceLabel(value) {
    return SOURCE_LABELS[value] || value || 'HK0';
}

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

export default function OnlineMusicModal({
    open,
    embedded = false,
    defaultFolder = '',
    onClose,
    onDownloaded,
}) {
    const [keyword, setKeyword] = useState('');
    const [results, setResults] = useState([]);
    const [playlist, setPlaylist] = useState(null);
    const [sourceErrors, setSourceErrors] = useState([]);
    const [loading, setLoading] = useState(false);
    const [searched, setSearched] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(null);
    const [progress, setProgress] = useState(null);
    const [minimized, setMinimized] = useState(false);
    const [preparingKey, setPreparingKey] = useState('');
    const [prepared, setPrepared] = useState(null); // {key,song,previewId,fileName,...}
    const [previewPlaying, setPreviewPlaying] = useState(false);
    const [batch, setBatch] = useState(null); // {total,processed,success,failed,currentTitle,running}
    const searchSeqRef = useRef(0);
    const previewAudioRef = useRef(null);
    const previewReqRef = useRef(0);
    const batchCancelRef = useRef(false);
    const batchRunning = !!batch?.running;

    const stopPreview = useCallback((resetPrepared = true) => {
        previewReqRef.current += 1;
        const audio = previewAudioRef.current;
        if (audio) {
            try { audio.pause(); } catch { /* ignore */ }
            try { audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
        }
        setPreviewPlaying(false);
        setPreparingKey('');
        if (resetPrepared) setPrepared(null);
    }, []);

    const ensurePreviewAudio = useCallback(() => {
        if (previewAudioRef.current) return previewAudioRef.current;
        const audio = new Audio();
        audio.preload = 'auto';
        audio.addEventListener('ended', () => setPreviewPlaying(false));
        audio.addEventListener('pause', () => setPreviewPlaying(false));
        audio.addEventListener('play', () => setPreviewPlaying(true));
        audio.addEventListener('error', () => {
            if (!previewAudioRef.current?.getAttribute('src')) return;
            setPreviewPlaying(false);
            setError('本地试听播放失败，请重试');
        });
        previewAudioRef.current = audio;
        return audio;
    }, []);

    const runSearch = useCallback(async (rawKeyword) => {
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
        setSourceErrors([]);
        setPlaylist(null);
        try {
            const data = await api.musicOnlineSearch(kw);
            if (seq !== searchSeqRef.current) return;
            setResults(Array.isArray(data?.items) ? data.items : []);
            setPlaylist(data?.playlist || null);
            setSourceErrors(Array.isArray(data?.errors) ? data.errors : []);
            setSearched(true);
        } catch (err) {
            if (seq !== searchSeqRef.current) return;
            setResults([]);
            setPlaylist(null);
            setSourceErrors([]);
            setSearched(true);
            setError(errorText(err));
        } finally {
            if (seq === searchSeqRef.current) setLoading(false);
        }
    }, [stopPreview]);

    useEffect(() => {
        if (!open) {
            searchSeqRef.current += 1;
            batchCancelRef.current = true;
            setMinimized(false);
            stopPreview();
            return undefined;
        }
        stopPreview();
        setMinimized(false);
        setKeyword('');
        setResults([]);
        setPlaylist(null);
        setSourceErrors([]);
        setSearched(false);
        setLoading(false);
        setError('');
        setNotice('');
        setBusy(null);
        setProgress(null);
        setBatch(null);
        batchCancelRef.current = false;
        return () => {
            searchSeqRef.current += 1;
            batchCancelRef.current = true;
            stopPreview(true);
        };
    }, [open, stopPreview]);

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

    const prepareAndPreview = async (song, key) => {
        if (busy || loading || batchRunning) return;
        const audio = ensurePreviewAudio();
        // 已准备好同一首：切换播放/暂停
        if (prepared?.key === key && prepared?.previewId) {
            if (audio.paused) {
                if (!audio.getAttribute('src')) {
                    const url = buildAudioUrl(prepared.fileName);
                    if (url) audio.src = url;
                }
                try { await audio.play(); } catch { setError('试听播放失败，请重试'); }
            } else {
                audio.pause();
            }
            return;
        }

        stopPreview(false);
        const req = ++previewReqRef.current;
        setPrepared(null);
        setPreparingKey(key);
        setError('');
        setNotice('');
        setProgress({phase: 'prepare'});
        try {
            const meta = await api.musicOnlinePreparePreview({
                source: song.source,
                onlineId: song.id,
                ext: song.ext || '',
                title: song.title,
                artist: song.artist || '',
                album: song.album || '',
                quality: 'high',
                duration: song.duration || null,
            });
            if (req !== previewReqRef.current) return;
            const fileName = String(meta?.fileName || '');
            const url = buildAudioUrl(fileName);
            if (!url) throw new Error('无法创建本地试听地址');
            const nextPrepared = {
                key,
                song,
                previewId: String(meta?.id || ''),
                fileName,
                title: String(meta?.title || song.title || ''),
                artist: String(meta?.artist || song.artist || ''),
                album: String(meta?.album || song.album || ''),
                ext: String(meta?.ext || song.ext || ''),
                size: Number(meta?.size) || 0,
                duration: Number(meta?.duration) || Number(song.duration) || 0,
                quality: String(meta?.quality || song.quality || ''),
            };
            setPrepared(nextPrepared);
            setPreparingKey('');
            setProgress(null);
            audio.src = url;
            audio.currentTime = 0;
            try {
                await audio.play();
                if (req !== previewReqRef.current) return;
                setNotice('已下载到本地，可试听后再保存');
            } catch {
                if (req !== previewReqRef.current) return;
                setNotice('已下载到本地，点击播放按钮即可试听');
            }
        } catch (err) {
            if (req !== previewReqRef.current) return;
            stopPreview(true);
            setPreparingKey('');
            setProgress(null);
            setError(errorText(err) || '下载试听失败，请稍后重试');
        }
    };

    const performSave = async (song, key) => {
        if (busy || loading || batchRunning) return;
        if (!prepared || prepared.key !== key || !prepared.previewId) {
            setError('请先点击试听，下载到本地后再保存');
            return;
        }
        stopPreview(false);
        setBusy({key, action: 'download', song});
        setProgress({phase: 'upload', percent: null});
        setError('');
        setNotice('');
        let result = null;
        try {
            result = await api.musicOnlineSavePrepared(prepared.previewId, defaultFolder || '');
            const sizeText = Number(result?.size) > 0 ? ` · ${formatBytes(Number(result.size))}` : '';
            const qualityText = result?.quality ? ` · ${result.quality}` : '';
            setNotice(
                `已保存《${result?.title || song.title}》到 ${result?.path || '音乐'}（${String(result?.format || '').toUpperCase()}${sizeText}${qualityText}）`,
            );
            setPrepared(null);
            try {
                await onDownloaded?.(result, song);
            } catch {
                /* 列表刷新失败不影响保存结果 */
            }
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(null);
            setProgress(null);
        }
        return result;
    };

    const performLocalDownload = async (song, key) => {
        if (busy || loading || preparingKey || batchRunning) return;
        const previewReady = prepared?.key === key && !!prepared?.previewId;
        const actualExt = (previewReady && prepared?.ext) || song.ext || 'flac';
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
        if (busy || loading || preparingKey || batchRunning) return;
        setError('');
        setNotice('');
        setBusy({key, action: 'local', song});
        setProgress(null);
        try {
            const result = await api.musicOnlineDownloadLocal({
                source: song.source,
                onlineId: song.id,
                ext: actualExt,
                title: song.title,
                artist: song.artist || '',
                album: song.album || '',
                quality: 'high',
                duration: song.duration || null,
                targetPath: String(target),
                previewId: previewReady ? prepared.previewId : '',
            });
            const sizeText = Number(result?.size) > 0 ? `（${formatBytes(Number(result.size))}）` : '';
            const qualityText = result?.quality ? ` · ${result.quality}` : '';
            setNotice(`已下载《${result?.title || song.title}》到本地：${result?.target || target}${sizeText}${qualityText}`);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(null);
            setProgress(null);
        }
    };

    const handleAction = (song, key) => {
        if (busy || loading || batchRunning) return;
        if (!prepared || prepared.key !== key) {
            setError('请先点击试听，下载到本地后再操作');
            return;
        }
        setError('');
        setNotice('');
        void performSave(song, key);
    };

    const downloadPlaylist = async () => {
        if (busy || loading || preparingKey || batchRunning) return;
        if (!results.length) return;
        stopPreview();
        batchCancelRef.current = false;
        setError('');
        setNotice('');
        setProgress(null);
        const list = results.slice();
        setBatch({
            total: list.length,
            processed: 0,
            success: 0,
            failed: 0,
            currentTitle: list[0]?.title || '',
            running: true,
        });
        let success = 0;
        let failed = 0;
        let firstError = '';
        for (let index = 0; index < list.length; index += 1) {
            if (batchCancelRef.current) break;
            const song = list[index];
            setBatch((prev) => ({
                ...(prev || {total: list.length}),
                currentTitle: song.title || '',
            }));
            try {
                await api.musicOnlineDownload({
                    source: song.source,
                    onlineId: song.id,
                    ext: song.ext || 'flac',
                    title: song.title,
                    artist: song.artist || '',
                    album: song.album || '',
                    quality: 'high',
                    folder: defaultFolder || '',
                    duration: song.duration || null,
                });
                success += 1;
            } catch (err) {
                failed += 1;
                if (!firstError) firstError = errorText(err);
            }
            if (batchCancelRef.current) break;
            setBatch({
                total: list.length,
                processed: index + 1,
                success,
                failed,
                currentTitle: list[index + 1]?.title || '',
                running: true,
            });
        }
        const stopped = batchCancelRef.current;
        setBatch(null);
        setProgress(null);
        setNotice(
            `歌单批量下载${stopped ? '已停止' : '已完成'}：成功 ${success} 首，失败 ${failed} 首${firstError ? `（${firstError}）` : ''}`,
        );
        if (success > 0) {
            try {
                await onDownloaded?.(
                    {
                        title: `${success} 首歌曲`,
                        path: `音乐${defaultFolder ? `/${defaultFolder}` : ''}`,
                    },
                    null,
                );
            } catch {
                /* 刷新曲库失败不影响下载结果 */
            }
        }
    };

    const cancelBatch = () => {
        batchCancelRef.current = true;
        setBatch((prev) => (prev ? {...prev, currentTitle: `${prev.currentTitle || ''}（当前歌曲完成后停止）`} : prev));
    };

    if (!open && !embedded) return null;

    const percent = progress?.phase === 'download' ? progress.percent : null;
    const busyName = busy ? `《${busy.song?.title || '未命名音乐'}》` : '';
    let busyText = '';
    if (busy) {
        if (progress?.phase === 'resolving') {
            busyText = `正在解析 ${sourceLabel(busy.song?.source)} 音源…`;
        } else if (progress?.phase === 'download') {
            const destination = busy.action === 'local' ? '到本地' : '';
            busyText = percent != null
                ? `正在下载${busyName}${destination} ${percent}%…`
                : `正在下载${busyName}${destination}…`;
        } else if (progress?.phase === 'upload') {
            busyText = `正在上传${busyName} 到百度网盘…`;
        } else if (busy.action === 'local') {
            busyText = `正在下载${busyName} 到本地…`;
        } else {
            busyText = `正在准备保存${busyName}…`;
        }
    } else if (preparingKey) {
        if (progress?.phase === 'resolving') busyText = '正在解析音源，准备本地试听…';
        else if (progress?.phase === 'download') busyText = percent != null ? `正在下载到本地试听 ${percent}%…` : '正在下载到本地试听…';
        else busyText = '正在准备本地试听…';
    }
    const targetFolder = defaultFolder ? `音乐/${defaultFolder}` : '音乐';
    const partialErrors = sourceErrors.length
        ? sourceErrors.map((item) => `${sourceLabel(item.source)}：${item.message}`).join('；')
        : '';

    if (!embedded && minimized) {
        const batchText = batchRunning
            ? `正在批量下载歌单 ${Math.min((batch?.processed || 0) + 1, batch?.total || 1)}/${batch?.total || 0}：${batch?.currentTitle || ''}`
            : '';
        return (
            <div className="online-bg-status" role="status" aria-live="polite">
                {(busy || batchRunning) ? <CircularProgress size={15} aria-hidden="true"/> : null}
                <span className="online-bg-text">
                    {batchRunning ? batchText : (busy ? busyText : (error || notice || '在线音乐操作已完成'))}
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
                {!(busy || batchRunning) ? (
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

    const panelContent = (
            <div className="online-music-modal">
                {embedded ? null : (
                    <p className="field-hint">
                        支持歌名/歌手搜索，也支持粘贴网易云歌曲或歌单链接；网易云链接仅下载无损完整版并过滤试听片段，保存到「{targetFolder}」。
                    </p>
                )}

                <div className="online-search-row">
                    <TextField
                        className="jt-input"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value || '')}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' && !loading && !busy && !preparingKey && !batchRunning) {
                                void runSearch(keyword);
                            }
                        }}
                        placeholder="输入歌名、歌手，或粘贴网易云歌曲/歌单链接"
                        slotProps={{htmlInput: {'aria-label': '在线搜索歌曲关键词或网易云链接'}}}
                        disabled={!!busy || !!preparingKey || batchRunning}
                    />
                    <IconButton
                        className="online-search-btn"
                        onClick={() => runSearch(keyword)}
                        disabled={loading || !!busy || !!preparingKey || batchRunning || !keyword.trim()}
                        aria-label={loading ? '搜索中…' : '搜索'}
                        title={loading ? '搜索中…' : '搜索'}
                    >
                        {loading ? <CircularProgress size={16} color="inherit" aria-hidden="true"/> : <MusicIcon name="search" size={18}/>}
                    </IconButton>
                </div>

                {partialErrors ? (
                    <div className="banner warn" role="status">搜索告警：{partialErrors}</div>
                ) : null}
                {error ? <div className="banner error" role="alert">{error}</div> : null}
                {notice ? <div className="banner info" role="status">{notice}</div> : null}
                {batchRunning ? (
                    <div className="banner info online-progress" role="status">
                        <CircularProgress size={15} aria-hidden="true"/>
                        <span className="online-progress-text">
                            正在批量下载歌单 {Math.min((batch?.processed || 0) + 1, batch?.total || 1)}/{batch?.total || 0}：
                            {batch?.currentTitle || '准备中'}
                            （成功 {batch?.success || 0}，失败 {batch?.failed || 0}）
                        </span>
                        {percent != null ? <span className="online-progress-percent">{percent}%</span> : null}
                        <Button size="small" variant="outlined" color="inherit" onClick={cancelBatch}>
                            停止
                        </Button>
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
                {(busy || preparingKey) ? (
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


                {playlist ? (
                    <div className="online-playlist-head">
                        <div className="online-playlist-copy">
                            <div className="online-playlist-title" title={playlist.name}>
                                网易云歌单：{playlist.name}
                            </div>
                            <div className="muted small">
                                {playlist.creator ? `${playlist.creator} · ` : ''}
                                共 {playlist.trackCount || results.length} 首 · 逐首解析无损完整版
                            </div>
                        </div>
                        <Button
                            className="online-playlist-download"
                            variant="contained"
                            size="small"
                            onClick={() => { void downloadPlaylist(); }}
                            disabled={loading || !!busy || !!preparingKey || batchRunning || results.length === 0}
                        >
                            下载全部到网盘
                        </Button>
                    </div>
                ) : null}

                <div className="online-results" aria-busy={loading}>
                    {loading ? (
                        <div className="online-empty" role="status">
                            <CircularProgress size={15} aria-hidden="true"/>
                            <span>正在搜索 / 解析网易云链接…</span>
                        </div>
                    ) : results.length === 0 ? (
                        <div className="online-empty" role="status">
                            {searched
                                ? '没有找到匹配的歌曲，换个关键词或网易云链接试试'
                                : '输入歌名、歌手，或粘贴网易云歌曲/歌单链接后点击搜索'}
                        </div>
                    ) : results.map((song, index) => {
                        const key = `${song.source}:${song.id}:${index}`;
                        const isBusy = busy?.key === key;
                        const isPreparing = preparingKey === key;
                        const isPrepared = prepared?.key === key && !!prepared?.previewId;
                        const isPreviewPlaying = isPrepared && previewPlaying;
                        const subParts = [
                            song.artist || '未知歌手',
                            song.album,
                            Number(song.duration) > 0 ? formatDurationSeconds(song.duration) : '',
                            song.quality,
                        ].filter(Boolean);
                        return (
                            <div
                                className={`online-result-row ${isBusy ? 'is-busy' : ''} ${isPrepared ? 'is-previewing' : ''}`.trim()}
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
                                        className={`online-result-btn online-preview-btn ${isPreviewPlaying || isPrepared ? 'is-active' : ''}`.trim()}
                                        onClick={() => { void prepareAndPreview(song, key); }}
                                        disabled={!!busy || loading || batchRunning || (!!preparingKey && !isPreparing) }
                                        aria-label={isPreparing ? '下载试听中' : (isPreviewPlaying ? '暂停试听' : (isPrepared ? '继续试听' : '下载并试听'))}
                                        title={isPreparing ? '下载试听中' : (isPreviewPlaying ? '暂停试听' : (isPrepared ? '继续试听' : '下载并试听'))}
                                    >
                                        {isPreparing
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name={isPreviewPlaying ? 'pause' : 'play'} size={18}/>}
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        className="online-result-btn online-preview-btn"
                                        onClick={() => { void performLocalDownload(song, key); }}
                                        disabled={!!busy || loading || batchRunning || !!preparingKey}
                                        aria-label={busy?.key === key && busy?.action === 'local' ? '下载本地中' : '下载到本地'}
                                        title={busy?.key === key && busy?.action === 'local' ? '下载本地中' : '下载到本地文件'}
                                    >
                                        {busy?.key === key && busy?.action === 'local'
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name="download" size={18}/>}
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        className="online-result-btn"
                                        onClick={() => handleAction(song, key)}
                                        disabled={!!busy || loading || batchRunning || !!preparingKey || !isPrepared}
                                        aria-label={isBusy ? '保存中' : '保存到网盘'}
                                        title={!isPrepared
                                            ? '请先试听后再操作'
                                            : (isBusy ? '保存中' : '保存到网盘')}
                                    >
                                        {isBusy
                                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                                            : <MusicIcon name="online" size={18}/>}
                                    </IconButton>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
    );
    if (embedded) {
        return (
            <div className="online-music-embedded">
                {panelContent}
            </div>
        );
    }
    return (
        <Modal
            open={open}
            title="在线全网搜索下载"
            width={720}
            onClose={(busy || batchRunning) ? () => setMinimized(true) : onClose}
            footer={(
                <IconButton
                    color="inherit"
                    onClick={(busy || batchRunning) ? () => setMinimized(true) : onClose}
                    aria-label={(busy || batchRunning) ? '后台运行' : '关闭'}
                    title={(busy || batchRunning) ? '后台运行' : '关闭'}
                >
                    <MusicIcon name={(busy || batchRunning) ? 'down' : 'close'} size={20}/>
                </IconButton>
            )}
        >
            {panelContent}
        </Modal>
    );
}
