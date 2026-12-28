import React from 'react';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Slider from '@mui/material/Slider';
import Switch from '@mui/material/Switch';
import CheckIcon from '@mui/icons-material/Check';
import CloseIcon from '@mui/icons-material/Close';
import QueueMusicIcon from '@mui/icons-material/QueueMusic';
import {
    PLAY_MODES,
    clearNotice,
    clearSleepTimer,
    getPlaybackQueue,
    playModeLabel,
    playQueueTrack,
    playSibling,
    resolvePlayMode,
    seekTo,
    setPlayMode,
    setSleepTimer,
    setExclusiveMode,
    setReplayGainMode,
    stopAfterCurrentTrack,
    togglePlayPause,
    updatePlaybackSpeed,
    useMusicPlayer,
} from '../musicPlayer.js';
import {artworkVariant, currentLyricIndex, qualitySummary, qualityTierLabel, trackAudioQuality, trackCacheInfo, trackSubtitle} from '../music.js';
import {
    EQ_BANDS,
    EQ_GAIN_MAX,
    EQ_GAIN_MIN,
    EQ_PRESETS,
    audioFxGraphFailed,
    resetAudioFx,
    setAudioFxBand,
    setAudioFxEnabled,
    setAudioFxPreamp,
    setAudioFxPreset,
    useAudioFx,
} from '../audioFx.js';
import MusicArtwork from './MusicArtwork.jsx';
import MusicIcon from './MusicIcons.jsx';
import {useAndroidBack} from '../useAndroidBack.js';

function playModeIcon(mode) {
    if (mode === 'shuffle') return 'shuffle';
    if (mode === 'order') return 'order';
    return 'repeat';
}

export default function NowPlayingPlayer({onClose}) {
    const state = useMusicPlayer();
    const track = state.currentTrack;
    const playbackQueue = getPlaybackQueue();
    const playMode = resolvePlayMode(state);
    const [followLyrics, setFollowLyrics] = React.useState(true);
    const [viewMode, setViewMode] = React.useState('cover');
    const [showQueue, setShowQueue] = React.useState(false);
    const [showSpeed, setShowSpeed] = React.useState(false);
    const [showSleep, setShowSleep] = React.useState(false);
    const [showFx, setShowFx] = React.useState(false);
    const [showOutput, setShowOutput] = React.useState(false);
    const [modeMenuAnchor, setModeMenuAnchor] = React.useState(null);
    const [fxError, setFxError] = React.useState('');
    const fx = useAudioFx();
    const exoBackend = state.audioBackend === 'exoplayer';
    const [seekValue, setSeekValue] = React.useState(null);
    const seekRef = React.useRef(null);
    const lyricsRef = React.useRef(null);
    const activeLineRef = React.useRef(null);
    const overlayRef = React.useRef(null);
    const programmaticScrollRef = React.useRef(0);
    const lyricsScrollStateRef = React.useRef({trackId: null, index: null});

    React.useEffect(() => {
        const previous = document.activeElement;
        const overlay = overlayRef.current;
        const parent = overlay?.parentElement;
        const inerted = [];
        if (parent) {
            Array.from(parent.children).forEach((el) => {
                if (el === overlay) return;
                if (!el.hasAttribute('inert')) {
                    el.setAttribute('inert', '');
                    inerted.push(el);
                }
            });
        }
        overlay?.focus();
        return () => {
            inerted.forEach((el) => el.removeAttribute('inert'));
            if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
                try {
                    previous.focus();
                } catch {
                    // 忽略已卸载元素的聚焦异常
                }
            }
        };
    }, []);

    React.useEffect(() => {
        const handleKeyDown = (event) => {
            const sheetOpen = showQueue || showSpeed || showSleep || showFx || showOutput || !!modeMenuAnchor;
            if (event.key === 'Tab' && !sheetOpen) {
                const overlay = overlayRef.current;
                if (!overlay) return;
                const focusables = Array.from(overlay.querySelectorAll(
                    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
                )).filter((el) => el.offsetParent !== null || el === document.activeElement);
                if (!focusables.length) {
                    event.preventDefault();
                    overlay.focus();
                    return;
                }
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                const active = document.activeElement;
                if (!focusables.includes(active)) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus();
                    return;
                }
                if (event.shiftKey && active === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && active === last) {
                    event.preventDefault();
                    first.focus();
                }
                return;
            }
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            if (modeMenuAnchor) {
                event.preventDefault();
                setModeMenuAnchor(null);
                return;
            }
            if (showQueue) {
                event.preventDefault();
                setShowQueue(false);
                return;
            }
            if (showSpeed) {
                event.preventDefault();
                setShowSpeed(false);
                return;
            }
            if (showSleep) {
                event.preventDefault();
                setShowSleep(false);
                return;
            }
            if (showFx) {
                event.preventDefault();
                setShowFx(false);
                return;
            }
            if (showOutput) {
                event.preventDefault();
                setShowOutput(false);
                return;
            }
            onClose?.();
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [showQueue, showSpeed, showSleep, showFx, showOutput, modeMenuAnchor, onClose]);

    React.useEffect(() => {
        if (!track) onClose();
    }, [track, onClose]);

    React.useEffect(() => {
        setFollowLyrics(true);
        programmaticScrollRef.current = 0;
        lyricsScrollStateRef.current = {trackId: null, index: null};
        setShowSpeed(false);
        setShowSleep(false);
        setShowFx(false);
        setShowOutput(false);
        setModeMenuAnchor(null);
        setFxError('');
        seekRef.current = null;
        setSeekValue(null);
    }, [track?.id]);

    const lines = state.lyricLines || [];
    const lyricIndex = lines.length ? currentLyricIndex(lines, state.positionMs) : -1;
    const currentLyricText = lines.length
        ? (lyricIndex >= 0 ? lines[lyricIndex].text : lines[0].text)
        : '';

    React.useEffect(() => {
        if (viewMode !== 'lyrics' || !followLyrics || lyricIndex < 0) return;
        const container = lyricsRef.current;
        const active = activeLineRef.current;
        if (!container || !active) return;
        const containerRect = container.getBoundingClientRect();
        const activeRect = active.getBoundingClientRect();
        const target = container.scrollTop
            + (activeRect.top - containerRect.top)
            + activeRect.height / 2
            - container.clientHeight / 2;
        const top = Math.max(0, target);
        const scrollState = lyricsScrollStateRef.current;
        const instant = scrollState.trackId !== (track?.id || null) || scrollState.index == null;
        scrollState.trackId = track?.id || null;
        scrollState.index = lyricIndex;
        if (Math.abs(top - container.scrollTop) < 2) return;
        programmaticScrollRef.current = Date.now();
        const reduceMotion = typeof window !== 'undefined'
            && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (typeof container.scrollTo === 'function') {
            container.scrollTo({top, behavior: instant || reduceMotion ? 'auto' : 'smooth'});
        } else {
            container.scrollTop = top;
        }
    }, [lyricIndex, followLyrics, lines, track?.id, viewMode]);

    const handleLyricsScroll = React.useCallback(() => {
        if (Date.now() - programmaticScrollRef.current < 900) return;
        const container = lyricsRef.current;
        const active = activeLineRef.current;
        if (!container || !active) return;
        const containerRect = container.getBoundingClientRect();
        const activeRect = active.getBoundingClientRect();
        const distance = Math.abs(
            (activeRect.top + activeRect.height / 2)
            - (containerRect.top + containerRect.height / 2),
        );
        if (distance > Math.max(48, activeRect.height)) {
            setFollowLyrics(false);
        }
    }, []);

    useAndroidBack(() => {
        if (showQueue) {
            setShowQueue(false);
            return true;
        }
        if (showSpeed) {
            setShowSpeed(false);
            return true;
        }
        if (showSleep) {
            setShowSleep(false);
            return true;
        }
        if (showFx) {
            setShowFx(false);
            return true;
        }
        if (showOutput) {
            setShowOutput(false);
            return true;
        }
        onClose();
        return true;
    }, {priority: 50});

    if (!track) return null;

    const isPreparing = state.isPreparing;
    const isPlaying = state.isPlaying;
    const durationMs = Math.max(0, state.durationMs || 0);
    const sliderMax = Math.max(1000, durationMs || 1);
    const shownPosition = seekValue != null ? seekValue : state.positionMs;
    const percent = isPreparing
        ? (state.downloadProgress?.percent ?? 0)
        : (durationMs > 0 ? Math.min(100, Math.max(0, (shownPosition / durationMs) * 100)) : 0);
    const sleepLabel = state.sleepTimerRemainingMs != null
        ? `睡眠 ${formatSleepClock(state.sleepTimerRemainingMs)}`
        : state.sleepTimerAfterCurrent
            ? '本曲后停止'
            : '睡眠定时';
    const notice = state.playerError || state.notice;
    const qualityInfo = trackCacheInfo(track, state.cacheInfo);
    const audioQuality = trackAudioQuality(track, qualityInfo);
    const qualityText = qualitySummary(track, qualityInfo);
    const statusText = isPreparing
        ? `正在保存到本地${state.downloadProgress?.percent != null ? ` ${state.downloadProgress.percent}%` : '…'}`
        : state.isStreaming
            ? (state.isBuffering ? '在线缓冲中…' : '在线播放')
            : state.isBuffering
                ? '缓冲中…'
                : '本地播放';

    const onSeekInput = (value) => {
        seekRef.current = value;
        setSeekValue(value);
    };

    const commitSeek = () => {
        if (seekRef.current == null) return;
        const target = seekRef.current;
        seekRef.current = null;
        setSeekValue(null);
        seekTo(target);
    };

    const openQueue = () => setShowQueue(true);
    const toggleViewMode = () => {
        setViewMode((mode) => {
            const next = mode === 'cover' ? 'lyrics' : 'cover';
            if (next === 'lyrics') setFollowLyrics(true);
            return next;
        });
    };
    const coverLyricText = state.lyricLoading
        ? '正在加载歌词…'
        : (currentLyricText || (track.hasLrc ? '轻触封面查看歌词' : '该歌曲暂未附带歌词'));
    const artVariant = artworkVariant(track);

    return (
        <div
            className={`now-playing-overlay np-art-${artVariant}`}
            role="dialog"
            aria-modal="true"
            aria-label="正在播放"
            tabIndex={-1}
            ref={overlayRef}
            style={{outline: 'none'}}
        >
            <div className="now-playing-bg" aria-hidden="true">
                <span className="now-playing-glow glow-a"/>
                <span className="now-playing-glow glow-b"/>
                <div className="now-playing-cover-blur">
                    <MusicArtwork track={track} size="hero"/>
                </div>
            </div>

            <div className="now-playing-inner">
                <div className="now-playing-head">
                    <IconButton className="np-icon-btn" onClick={onClose} aria-label="收起播放器" title="收起播放器">
                        <MusicIcon name="down" size={25}/>
                    </IconButton>
                    <div className="now-playing-head-copy">
                        <span className="now-playing-head-title">正在播放</span>
                        <span className="now-playing-head-sub">
                            {playbackQueue.length} 首队列{playMode !== 'order' ? ` · ${playModeLabel(playMode)}` : ''}{state.isStreaming ? ' · 在线播放' : ''}
                        </span>
                    </div>
                    <IconButton className="np-icon-btn" onClick={openQueue} aria-label="播放队列" title="播放队列">
                        <MusicIcon name="queue" size={22}/>
                    </IconButton>
                </div>

                {notice ? (
                    <div className={`now-playing-notice ${state.playerError ? 'error' : 'warn'}`} role={state.playerError ? 'alert' : 'status'}>
                        <span>{notice}</span>
                        <IconButton
                            size="small"
                            className="notice-action"
                            onClick={clearNotice}
                            aria-label="关闭提示"
                            title="关闭提示"
                        >
                            <MusicIcon name="close" size={16}/>
                        </IconButton>
                    </div>
                ) : null}

                <div className={`now-playing-stage is-${viewMode}`}>
                    <button
                        type="button"
                        className="np-stage-toggle"
                        onClick={toggleViewMode}
                        aria-label={viewMode === 'lyrics' ? '切换到封面' : '切换到歌词'}
                        title={viewMode === 'lyrics' ? '切换到封面' : '切换到歌词'}
                    >
                        <MusicIcon name={viewMode === 'lyrics' ? 'album' : 'lyrics'} size={18}/>
                    </button>

                    {viewMode === 'cover' ? (
                        <div className="np-cover-view">
                            <div className="np-cover-wrap">
                                <button
                                    type="button"
                                    className="np-cover-btn"
                                    onClick={() => {
                                        setFollowLyrics(true);
                                        setViewMode('lyrics');
                                    }}
                                    aria-label="查看歌词"
                                    title="查看歌词"
                                >
                                    <MusicArtwork track={track} size="hero"/>
                                </button>
                            </div>
                            <button
                                type="button"
                                className={`np-lyric-teaser${currentLyricText && !state.lyricLoading ? ' has-lyric' : ''}`}
                                onClick={() => {
                                    setFollowLyrics(true);
                                    setViewMode('lyrics');
                                }}
                            >
                                {coverLyricText}
                            </button>
                        </div>
                    ) : lines.length ? (
                        <>
                            <div
                                className="music-lyrics"
                                ref={lyricsRef}
                                onScroll={handleLyricsScroll}
                                role="group"
                                tabIndex={0}
                                aria-label="歌词"
                            >
                                {lines.map((line, index) => {
                                    const active = index === lyricIndex;
                                    const distance = Math.abs(index - lyricIndex);
                                    return (
                                        <Button
                                            key={`${line.timeMs}-${index}`}
                                            ref={active ? activeLineRef : null}
                                            color="inherit"
                                            className={`music-lyric-line ${active ? 'is-active' : ''} ${distance <= 2 ? 'is-near' : ''}`}
                                            aria-current={active ? 'true' : undefined}
                                            onClick={() => {
                                                setFollowLyrics(true);
                                                seekTo(line.timeMs);
                                            }}
                                        >
                                            {line.text}
                                        </Button>
                                    );
                                })}
                            </div>
                            {!followLyrics && lyricIndex >= 0 ? (
                                <IconButton
                                    size="small"
                                    className="music-lyrics-resume"
                                    onClick={() => setFollowLyrics(true)}
                                    aria-label="回到当前歌词"
                                    title="回到当前歌词"
                                >
                                    <MusicIcon name="lyrics" size={18}/>
                                </IconButton>
                            ) : null}
                        </>
                    ) : (
                        <div className="music-lyrics-empty" role="status">
                            {state.lyricLoading ? (
                                <>
                                    <CircularProgress size={22} aria-hidden="true"/>
                                    <span className="music-lyrics-empty-hint">正在加载歌词…</span>
                                </>
                            ) : (
                                <>
                                    <MusicIcon name="note" size={36} className="music-lyrics-empty-icon"/>
                                    <span className="music-lyrics-empty-title">暂无歌词</span>
                                    <span className="music-lyrics-empty-hint">
                                        {track.hasLrc ? '歌词文件读取失败' : '该歌曲暂未附带歌词'}
                                    </span>
                                </>
                            )}
                        </div>
                    )}
                </div>

                <div className="now-playing-details">
                    <div className="now-playing-info">
                        <div className="now-playing-title">{track.title || '未命名音乐'}</div>
                        <div className="now-playing-sub">{trackSubtitle(track)}</div>
                        <div className="now-playing-meta">
                            <span className={`np-meta-chip${isPlaying ? ' is-playing' : ''}`}>
                                <span className="np-status-dot" aria-hidden="true"/>
                                <span>{statusText}{playMode !== 'order' ? ` · ${playModeLabel(playMode)}` : ''}</span>
                            </span>
                            {qualityText && audioQuality.tier !== 'unknown' ? (
                                <span className="np-meta-quality">
                                    <span className={`np-quality-tag is-${String(audioQuality.tier || '').toLowerCase()}`}>
                                        {qualityTierLabel(audioQuality.tier)}
                                    </span>
                                    <span>{qualityText}</span>
                                </span>
                            ) : null}
                        </div>
                    </div>

                    <div className="now-playing-progress">
                        <Slider
                            className="jt-player-range"
                            min={0}
                            max={sliderMax}
                            step={100}
                            value={Math.min(sliderMax, Math.max(0, isPreparing ? 0 : shownPosition))}
                            onChange={(event, value) => onSeekInput(Number(value))}
                            onChangeCommitted={commitSeek}
                            disabled={!durationMs || isPreparing}
                            aria-label="播放进度"
                            getAriaValueText={(value) => `${formatPlayTime(value)} / ${formatPlayTime(durationMs)}`}
                        />
                        <div className="now-playing-times">
                            <span>{formatPlayTime(isPreparing ? 0 : shownPosition)}</span>
                            <span>{formatPlayTime(durationMs)}</span>
                        </div>
                    </div>

                    <div className="now-playing-controls">
                        <IconButton className="player-skip-btn" onClick={() => playSibling(-1)} aria-label="上一首" title="上一首">
                            <MusicIcon name="prev" size={28}/>
                        </IconButton>
                        <Button
                            variant="contained"
                            className="player-play-btn"
                            onClick={togglePlayPause}
                            disabled={isPreparing}
                            aria-label={isPlaying ? '暂停' : '播放'}
                            title={isPlaying ? '暂停' : '播放'}
                        >
                            {isPreparing
                                ? <CircularProgress size={26} color="inherit" aria-hidden="true"/>
                                : <MusicIcon name={isPlaying ? 'pause' : 'play'} size={32}/>}
                        </Button>
                        <IconButton className="player-skip-btn" onClick={() => playSibling(1)} aria-label="下一首" title="下一首">
                            <MusicIcon name="next" size={28}/>
                        </IconButton>
                    </div>

                    <div className={`now-playing-actions ${state.exclusiveSupported ? 'has-output' : ''}`.trim()}>
                        <IconButton
                            className={`player-tool-btn player-mode-tool${playMode !== 'order' ? ' is-active' : ''}`}
                            onClick={(event) => setModeMenuAnchor(event.currentTarget)}
                            aria-haspopup="menu"
                            aria-expanded={!!modeMenuAnchor}
                            aria-label={`播放模式：${playModeLabel(playMode)}`}
                            title={`播放模式：${playModeLabel(playMode)}`}
                        >
                            <MusicIcon name={playModeIcon(playMode)} size={20}/>
                        </IconButton>
                        <IconButton
                            className="player-tool-btn"
                            onClick={openQueue}
                            aria-label="播放队列"
                            title="播放队列"
                        >
                            <MusicIcon name="queue" size={20}/>
                        </IconButton>
                        <IconButton
                            className={`player-tool-btn ${viewMode === 'lyrics' ? 'is-active' : ''}`}
                            onClick={toggleViewMode}
                            aria-label={viewMode === 'lyrics' ? '切换到封面' : '切换到歌词'}
                            title={viewMode === 'lyrics' ? '切换到封面' : '切换到歌词'}
                        >
                            <MusicIcon name={viewMode === 'lyrics' ? 'album' : 'lyrics'} size={20}/>
                        </IconButton>
                        <IconButton
                            className={`player-tool-btn ${state.playbackSpeed !== 1 ? 'is-active' : ''}`}
                            onClick={() => setShowSpeed(true)}
                            aria-label={`播放速度 ${formatSpeedLabel(state.playbackSpeed)}x`}
                            title={`播放速度 ${formatSpeedLabel(state.playbackSpeed)}x`}
                        >
                            <MusicIcon name="speed" size={20}/>
                        </IconButton>
                        <IconButton
                            className={`player-tool-btn ${state.sleepTimerRemainingMs != null || state.sleepTimerAfterCurrent ? 'is-active' : ''}`}
                            onClick={() => setShowSleep(true)}
                            aria-label={`睡眠定时：${sleepLabel}`}
                            title={`睡眠定时：${sleepLabel}`}
                        >
                            <MusicIcon name="timer" size={20}/>
                        </IconButton>
                        <IconButton
                            className={`player-tool-btn ${fx.enabled ? 'is-active' : ''}`}
                            onClick={() => {
                                setFxError('');
                                setShowFx(true);
                            }}
                            aria-label="均衡器与音效"
                            title="均衡器与音效"
                        >
                            <MusicIcon name="fx" size={20}/>
                        </IconButton>
                        {state.exclusiveSupported ? (
                            <IconButton
                                className={`player-tool-btn ${state.exclusiveMode ? 'is-active' : ''}`}
                                onClick={() => setShowOutput(true)}
                                aria-label={state.exclusiveMode ? '独占输出' : '共享输出'}
                                title={`音频输出：${state.exclusiveMode ? '独占输出' : '共享输出'}`}
                            >
                                <MusicIcon name="output" size={20}/>
                            </IconButton>
                        ) : null}
                    </div>
                </div>
            </div>

            <Menu
                open={!!modeMenuAnchor}
                anchorEl={modeMenuAnchor}
                onClose={() => setModeMenuAnchor(null)}
                className="music-more-menu music-mode-menu"
                anchorOrigin={{vertical: 'top', horizontal: 'center'}}
                transformOrigin={{vertical: 'bottom', horizontal: 'center'}}
            >
                {PLAY_MODES.map((mode) => (
                    <MenuItem
                        key={mode}
                        selected={mode === playMode}
                        className="music-mode-menu-item"
                        onClick={() => {
                            setPlayMode(mode);
                            setModeMenuAnchor(null);
                        }}
                    >
                        <MusicIcon name={playModeIcon(mode)} size={18}/>
                        <span>{playModeLabel(mode)}</span>
                        {mode === playMode ? <MusicIcon name="check" size={16} className="music-mode-check"/> : null}
                    </MenuItem>
                ))}
            </Menu>

            <SheetDialog
                open={showQueue}
                onClose={() => setShowQueue(false)}
                title="播放队列"
                closeLabel="关闭播放队列"
                maxHeight="82vh"
            >
                <div className="jt-sheet-hint muted small">
                    {playbackQueue.length} 首{state.shuffleEnabled ? ' · 随机播放顺序' : ''} · 本地歌曲离线播放，其余歌曲按需保存
                </div>
                {playbackQueue.length === 0 ? (
                    <div className="list-state">
                        <QueueMusicIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                        <span>播放队列为空</span>
                    </div>
                ) : (
                    <List className="music-sheet-list" disablePadding>
                        {playbackQueue.map((item) => {
                            const current = item.id === track.id;
                            const info = trackCacheInfo(item, state.cacheInfo);
                            const cached = Number(info.cachedSize || 0) > 0;
                            return (
                                <ListItemButton
                                    key={item.id}
                                    className={current ? 'music-queue-row is-current' : 'music-queue-row'}
                                    onClick={() => {
                                        if (current) {
                                            setShowQueue(false);
                                        } else {
                                            playQueueTrack(item, state.queue);
                                            setShowQueue(false);
                                        }
                                    }}
                                >
                                    <div className="music-queue-art">
                                        <MusicArtwork track={item} size="sm"/>
                                    </div>
                                    <ListItemText
                                        primary={<span className="music-queue-title">{item.title || '未命名音乐'}</span>}
                                        secondary={<span className="music-queue-sub">{trackSubtitle(item)} · {cached ? '本地' : '云端'}</span>}
                                        sx={{m: 0, minWidth: 0}}
                                    />
                                    {current ? <Chip size="small" color="primary" label="当前" className="music-pill"/> : null}
                                </ListItemButton>
                            );
                        })}
                    </List>
                )}
            </SheetDialog>

            <SheetDialog
                open={showSpeed}
                onClose={() => setShowSpeed(false)}
                title="播放速度"
                closeLabel="关闭播放速度"
                maxHeight="55vh"
            >
                <List className="music-sheet-list" disablePadding>
                    {PLAYBACK_SPEED_OPTIONS.map((speed) => {
                        const selected = Math.abs(state.playbackSpeed - speed) < 0.001;
                        return (
                            <ListItemButton
                                key={speed}
                                className="music-sheet-row"
                                onClick={() => {
                                    updatePlaybackSpeed(speed);
                                    setShowSpeed(false);
                                }}
                            >
                                <ListItemText primary={`${formatSpeedLabel(speed)}x`} />
                                {selected ? <CheckIcon color="primary" fontSize="small" aria-label="当前选择"/> : null}
                            </ListItemButton>
                        );
                    })}
                </List>
                <div className="jt-sheet-hint muted small">倍速设置仅影响当前设备，不会改变音频文件本身。</div>
            </SheetDialog>

            <SheetDialog
                open={showSleep}
                onClose={() => setShowSleep(false)}
                title="睡眠定时"
                closeLabel="关闭睡眠定时"
                maxHeight="72vh"
            >
                {state.sleepTimerRemainingMs != null ? (
                    <div className="jt-sheet-hint accent">将在 {formatPlayTime(state.sleepTimerRemainingMs)} 后暂停播放</div>
                ) : state.sleepTimerAfterCurrent ? (
                    <div className="jt-sheet-hint accent">将在当前歌曲播放结束后停止</div>
                ) : null}
                <List className="music-sheet-list" disablePadding>
                    {[15, 30, 45, 60].map((minutes) => (
                        <ListItemButton
                            key={minutes}
                            className="music-sheet-row"
                            onClick={() => {
                                setSleepTimer(minutes);
                                setShowSleep(false);
                            }}
                        >
                            <ListItemText primary={`${minutes} 分钟后暂停`} />
                        </ListItemButton>
                    ))}
                    <ListItemButton
                        className="music-sheet-row"
                        onClick={() => {
                            stopAfterCurrentTrack();
                            setShowSleep(false);
                        }}
                    >
                        <ListItemText primary="播完当前歌曲后停止" />
                        {state.sleepTimerAfterCurrent ? <CheckIcon color="primary" fontSize="small" aria-label="当前选择"/> : null}
                    </ListItemButton>
                    <ListItemButton
                        className="music-sheet-row"
                        disabled={state.sleepTimerRemainingMs == null && !state.sleepTimerAfterCurrent}
                        onClick={() => {
                            clearSleepTimer();
                            setShowSleep(false);
                        }}
                    >
                        <ListItemText primary="关闭定时" sx={{color: 'error.main'}} />
                    </ListItemButton>
                </List>
            </SheetDialog>

            <SheetDialog
                open={showFx}
                onClose={() => setShowFx(false)}
                title="均衡器 / 音效"
                closeLabel="关闭音效面板"
                className="jt-fx-sheet-modal"
                maxHeight="92vh"
            >
                <div className="music-fx-panel">
                    <div className="jt-sheet-hint muted small">关闭时完全直通，不经过任何音频处理</div>
                    {state.exclusiveMode ? (
                        <div className="banner warn">独占模式已旁路全部音效与 DSP，切换为共享模式后生效</div>
                    ) : null}
                    {exoBackend ? (
                        <div className="banner warn">Android 原生 ExoPlayer 播放器暂不支持均衡器与 ReplayGain，已保持直通播放</div>
                    ) : ((state.audioBackend !== 'libmpv' && audioFxGraphFailed()) || fxError) ? (
                        <div className="banner warn">当前环境不支持网页音频音效，已保持直通播放</div>
                    ) : null}
                    <List className="music-fx-switch-list" disablePadding>
                        <ListItem
                            className="music-fx-switch-row"
                            secondaryAction={(
                                <Switch
                                    edge="end"
                                    checked={!exoBackend && !!fx.enabled}
                                    disabled={exoBackend}
                                    onChange={() => {
                                        if (exoBackend) return;
                                        setFxError('');
                                        const ok = setAudioFxEnabled(!fx.enabled);
                                        if (!ok) setFxError('unsupported');
                                    }}
                                    slotProps={{input: {'aria-label': '启用音效'}}}
                                />
                            )}
                        >
                            <ListItemText primary="启用音效" />
                        </ListItem>
                        <ListItem
                            className="music-fx-switch-row"
                            secondaryAction={(
                                <Switch
                                    edge="end"
                                    checked={state.replayGain !== 'off'}
                                    onChange={() => setReplayGainMode(state.replayGain === 'off' ? 'track' : 'off')}
                                    disabled={!state.audioBackend || state.audioBackend !== 'libmpv'}
                                    slotProps={{input: {'aria-label': 'ReplayGain 响度归一化'}}}
                                />
                            )}
                        >
                            <ListItemText
                                primary="ReplayGain 响度归一化"
                                secondary="按曲目标签自动调整播放响度"
                            />
                        </ListItem>
                    </List>
                    <div className="music-fx-presets" role="group" aria-label="音效预设">
                        {Object.entries(EQ_PRESETS).filter(([key]) => key !== 'custom').map(([key, preset]) => (
                            <Button
                                key={key}
                                variant={fx.preset === key ? 'contained' : 'outlined'}
                                size="small"
                                disabled={exoBackend}
                                className="music-fx-preset"
                                onClick={() => setAudioFxPreset(key)}
                            >
                                {preset.label}
                            </Button>
                        ))}
                    </div>
                    <div className="music-fx-preamp">
                        <span className="music-fx-band-label">前级增益</span>
                        <Slider
                            min={-6}
                            max={6}
                            step={0.5}
                            value={exoBackend ? 0 : fx.preamp}
                            disabled={exoBackend}
                            onChange={(event, value) => setAudioFxPreamp(Number(value))}
                            aria-label="前级增益"
                        />
                        <span className="music-fx-band-value">{exoBackend ? 0 : (fx.preamp > 0 ? `+${fx.preamp}` : fx.preamp)}dB</span>
                    </div>
                    <div className="music-fx-bands">
                        {EQ_BANDS.map((frequency, index) => (
                            <label className="music-fx-band" key={frequency}>
                                <span className="music-fx-band-value">
                                    {exoBackend ? 0 : (fx.bands[index] > 0 ? `+${fx.bands[index]}` : fx.bands[index])}
                                </span>
                                <Slider
                                    min={EQ_GAIN_MIN}
                                    max={EQ_GAIN_MAX}
                                    step={0.5}
                                    value={exoBackend ? 0 : fx.bands[index]}
                                    disabled={exoBackend}
                                    onChange={(event, value) => setAudioFxBand(index, Number(value))}
                                    aria-label={`${frequency}Hz 增益`}
                                    orientation="vertical"
                                />
                                <span className="music-fx-band-label">
                                    {frequency >= 1000 ? `${frequency / 1000}k` : frequency}
                                </span>
                            </label>
                        ))}
                    </div>
                    <IconButton
                        className="music-fx-reset"
                        disabled={exoBackend}
                        onClick={() => resetAudioFx()}
                        aria-label="重置为原声"
                        title="重置为原声"
                    >
                        <MusicIcon name="refresh" size={18}/>
                    </IconButton>
                </div>
            </SheetDialog>

            <SheetDialog
                open={showOutput}
                onClose={() => setShowOutput(false)}
                title="音频输出"
                closeLabel="关闭音频输出设置"
                maxHeight="60vh"
            >
                <div className="jt-sheet-hint muted small">
                    桌面端使用 libmpv + WASAPI 输出；独占模式绕过系统混音器与全部 DSP 音效，仅建议外接 DAC/声卡时开启，蓝牙/内置扬声器请保持共享模式。
                </div>
                <List className="music-sheet-list" disablePadding>
                    <ListItemButton
                        className="music-sheet-row"
                        onClick={() => {
                            setExclusiveMode(false);
                            setShowOutput(false);
                        }}
                    >
                        <ListItemText
                            primary="共享模式（默认）"
                            secondary="经过系统混音器，音效与响度处理生效"
                        />
                        {!state.exclusiveMode ? <CheckIcon color="primary" fontSize="small" aria-label="当前选择"/> : null}
                    </ListItemButton>
                    <ListItemButton
                        className="music-sheet-row"
                        onClick={() => {
                            setExclusiveMode(true);
                            setShowOutput(false);
                        }}
                    >
                        <ListItemText
                            primary="WASAPI 独占模式"
                            secondary="绕过系统混音器与全部音效/DSP，仅建议外接 DAC/声卡"
                        />
                        {state.exclusiveMode ? <CheckIcon color="primary" fontSize="small" aria-label="当前选择"/> : null}
                    </ListItemButton>
                </List>
            </SheetDialog>
        </div>
    );
}

const PLAYBACK_SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0];

function SheetDialog({open, onClose, title, closeLabel, className = '', maxHeight = '82vh', children}) {
    return (
        <Dialog
            open={open}
            onClose={onClose}
            className={`jt-sheet-modal ${className}`.trim()}
            aria-label={title}
            fullWidth
            maxWidth="sm"
            PaperProps={{
                sx: {
                    width: '100%',
                    maxWidth: 560,
                    maxHeight: {xs: maxHeight, sm: `min(${maxHeight}, calc(100vh - 32px))`},
                    m: 0,
                    mb: {xs: 0, sm: 2},
                    borderRadius: {xs: '22px 22px 0 0', sm: '22px'},
                    display: 'flex',
                    flexDirection: 'column',
                    overflow: 'hidden',
                    background: 'var(--panel)',
                    boxShadow: '0 18px 48px rgba(12, 24, 19, 0.22)',
                },
            }}
            sx={{'& .MuiDialog-container': {alignItems: 'flex-end'}}}
        >
            <div className="jt-sheet-handle" aria-hidden="true"/>
            <DialogTitle
                className="jt-sheet-title"
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1,
                    px: 2.25,
                    pt: 0.5,
                    pb: 1,
                    fontSize: 16,
                    fontWeight: 700,
                    borderBottom: '1px solid',
                    borderColor: 'divider',
                }}
            >
                <span>{title}</span>
                <IconButton onClick={onClose} aria-label={closeLabel} size="small">
                    <CloseIcon/>
                </IconButton>
            </DialogTitle>
            <DialogContent sx={{px: 0, py: 0, overflowY: 'auto', flex: 1, pb: 'var(--jt-safe-bottom)'}}>
                {children}
            </DialogContent>
        </Dialog>
    );
}

function formatSpeedLabel(speed) {
    const value = Number(speed) || 1;
    if (Math.abs(value - 1) < 0.001) return '1.0';
    return String(Number(value.toFixed(2)));
}

function formatPlayTime(ms) {
    const total = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function formatSleepClock(ms) {
    const total = Math.ceil(Math.max(0, Number(ms) || 0) / 1000);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
