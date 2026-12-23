import React from 'react';
import {
    clearNotice,
    clearSleepTimer,
    cycleRepeatMode,
    playSibling,
    playTrack,
    seekTo,
    setSleepTimer,
    stopAfterCurrentTrack,
    togglePlayPause,
    toggleShuffle,
    updatePlaybackSpeed,
    useMusicPlayer,
} from '../musicPlayer.js';
import {currentLyricIndex, qualitySummary, qualityTierClass, qualityTierLabel, trackAudioQuality, trackCacheInfo, trackSubtitle} from '../music.js';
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

export default function NowPlayingPlayer({onClose}) {
    const state = useMusicPlayer();
    const track = state.currentTrack;
    const [showLyrics, setShowLyrics] = React.useState(false);
    const [showQueue, setShowQueue] = React.useState(false);
    const [showSpeed, setShowSpeed] = React.useState(false);
    const [showSleep, setShowSleep] = React.useState(false);
    const [showFx, setShowFx] = React.useState(false);
    const [fxError, setFxError] = React.useState('');
    const fx = useAudioFx();
    const [seekValue, setSeekValue] = React.useState(null);
    const seekRef = React.useRef(null);
    const lyricsRef = React.useRef(null);
    const activeLineRef = React.useRef(null);

    React.useEffect(() => {
        if (!track) onClose();
    }, [track, onClose]);

    React.useEffect(() => {
        setShowLyrics(false);
        setShowSpeed(false);
        setShowSleep(false);
        setShowFx(false);
        setFxError('');
        seekRef.current = null;
        setSeekValue(null);
    }, [track?.id]);

    const lines = state.lyricLines || [];
    const lyricIndex = lines.length ? currentLyricIndex(lines, state.positionMs) : -1;
    const currentLyric = lyricIndex >= 0 ? lines[lyricIndex]?.text : '';

    React.useEffect(() => {
        if (!showLyrics || lyricIndex < 0) return;
        const container = lyricsRef.current;
        const active = activeLineRef.current;
        if (container && active) {
            const top = active.offsetTop - container.clientHeight / 2 + active.clientHeight / 2;
            if (typeof container.scrollTo === 'function') {
                container.scrollTo({top: Math.max(0, top), behavior: 'smooth'});
            } else {
                container.scrollTop = Math.max(0, top);
            }
        }
    }, [lyricIndex, showLyrics, lines]);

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
        ? `正在缓存${state.downloadProgress?.percent != null ? ` ${state.downloadProgress.percent}%` : '…'}`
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

    return (
        <div className="now-playing-overlay" role="dialog" aria-modal="true" aria-label="正在播放">
            <div className="now-playing-inner">
                <div className="now-playing-head">
                    <button className="reader-icon-btn" onClick={onClose} aria-label="收起播放器">
                        <MusicIcon name="down" size={24}/>
                    </button>
                    <div className="now-playing-head-title">正在播放</div>
                    <span className="now-playing-head-spacer"/>
                </div>

                {notice ? (
                    <div className={`now-playing-notice ${state.playerError ? 'error' : 'warn'}`} role="status">
                        <span>{notice}</span>
                        <button className="notice-action" onClick={clearNotice}>知道了</button>
                    </div>
                ) : null}

                <div className="now-playing-stage">
                    {showLyrics && lines.length ? (
                        <div className="music-lyrics" ref={lyricsRef}>
                            {lines.map((line, index) => {
                                const active = index === lyricIndex;
                                const distance = Math.abs(index - lyricIndex);
                                return (
                                    <button
                                        key={`${line.timeMs}-${index}`}
                                        ref={active ? activeLineRef : null}
                                        className={`music-lyric-line ${active ? 'is-active' : ''} ${distance <= 2 ? 'is-near' : ''}`}
                                        onClick={() => seekTo(line.timeMs)}
                                    >
                                        {line.text}
                                    </button>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="music-cover-stage">
                            <MusicArtwork track={track} size="large" icon="♫"/>
                        </div>
                    )}
                </div>

                <div className="now-playing-info">
                    <div className="now-playing-title">{track.title || '未命名音乐'}</div>
                    <div className="now-playing-sub">
                        {trackSubtitle(track)} · {statusText}
                    </div>
                    {qualityText && audioQuality.tier !== 'unknown' ? (
                        <div className="now-playing-quality">
                            <span className={`music-quality-tag ${qualityTierClass(audioQuality.tier)}`.trim()}>
                                {qualityTierLabel(audioQuality.tier)}
                            </span>
                            <span className="muted small">{qualityText}</span>
                        </div>
                    ) : null}
                    {lines.length ? (
                        <div className="now-playing-lyric-row">
                            <button
                                className="now-playing-current-lyric"
                                onClick={() => setShowLyrics((value) => !value)}
                                title="切换歌词"
                            >
                                {currentLyric || '歌词'}
                            </button>
                            <button
                                className="lyric-toggle-btn"
                                onClick={() => setShowLyrics((value) => !value)}
                                aria-label={showLyrics ? '显示封面' : '显示歌词'}
                            >
                                {showLyrics ? '封面' : '歌词'}
                            </button>
                        </div>
                    ) : (
                        <div className="now-playing-lyric-empty muted small">暂无歌词</div>
                    )}
                </div>

                <div className="now-playing-progress">
                    <input
                        className="music-slider reader-slider"
                        type="range"
                        min="0"
                        max={sliderMax}
                        step="100"
                        value={Math.min(sliderMax, Math.max(0, isPreparing ? 0 : shownPosition))}
                        onChange={(event) => onSeekInput(Number(event.target.value))}
                        onPointerUp={commitSeek}
                        onTouchEnd={commitSeek}
                        onMouseUp={commitSeek}
                        onKeyUp={commitSeek}
                        disabled={!durationMs || isPreparing}
                        aria-label="播放进度"
                    />
                    <div className="now-playing-times">
                        <span>{formatPlayTime(isPreparing ? 0 : shownPosition)}</span>
                        <span>{formatPlayTime(durationMs)}</span>
                    </div>
                </div>

                <div className="now-playing-controls">
                    <button
                        className={`player-mode-btn ${state.shuffleEnabled ? 'is-active' : ''}`}
                        onClick={toggleShuffle}
                        aria-label={state.shuffleEnabled ? '随机播放已开启' : '随机播放已关闭'}
                        title={state.shuffleEnabled ? '随机播放已开启' : '随机播放'}
                    ><MusicIcon name="shuffle" size={20}/></button>
                    <button className="player-skip-btn" onClick={() => playSibling(-1)} aria-label="上一首">
                        <MusicIcon name="prev" size={26}/>
                    </button>
                    <button
                        className="player-play-btn"
                        onClick={togglePlayPause}
                        disabled={isPreparing}
                        aria-label={isPlaying ? '暂停' : '播放'}
                    >
                        {isPreparing ? <span className="spinner small light"/> : <MusicIcon name={isPlaying ? 'pause' : 'play'} size={30}/>}
                    </button>
                    <button className="player-skip-btn" onClick={() => playSibling(1)} aria-label="下一首">
                        <MusicIcon name="next" size={26}/>
                    </button>
                    <button
                        className={`player-mode-btn ${state.repeatMode !== 'off' ? 'is-active' : ''}`}
                        onClick={cycleRepeatMode}
                        aria-label={`循环模式：${repeatLabel(state.repeatMode)}`}
                        title={`循环模式：${repeatLabel(state.repeatMode)}`}
                    >
                        <MusicIcon name="repeat" size={20}/>
                        {state.repeatMode === 'one' ? <span className="repeat-badge">1</span> : null}
                    </button>
                </div>

                <div className="now-playing-actions">
                    <button className="player-action-btn" onClick={openQueue}>
                        <MusicIcon name="queue" size={16}/>
                        <span>播放队列</span>
                    </button>
                    <button
                        className={`player-action-btn ${state.playbackSpeed !== 1 ? 'is-active' : ''}`}
                        onClick={() => setShowSpeed(true)}
                    >
                        <MusicIcon name="speed" size={16}/>
                        <span>倍速 {formatSpeedLabel(state.playbackSpeed)}x</span>
                    </button>
                    <button
                        className={`player-action-btn ${state.sleepTimerRemainingMs != null || state.sleepTimerAfterCurrent ? 'is-active' : ''}`}
                        onClick={() => setShowSleep(true)}
                    >
                        <MusicIcon name="timer" size={16}/>
                        <span>{sleepLabel}</span>
                    </button>
                    <button
                        className={`player-action-btn ${fx.enabled ? 'is-active' : ''}`}
                        onClick={() => {
                            setFxError('');
                            setShowFx(true);
                        }}
                    >
                        <MusicIcon name="fx" size={16}/>
                        <span>音效</span>
                    </button>
                </div>
            </div>

            {showQueue ? (
                <div className="music-sheet-mask" onClick={() => setShowQueue(false)}>
                    <div className="music-sheet" onClick={(event) => event.stopPropagation()}>
                        <div className="music-sheet-head">
                            <div>
                                <div className="music-sheet-title">播放队列</div>
                                <div className="muted small">{state.queue.length} 首 · 已缓存歌曲离线播放，其余歌曲在线缓存</div>
                            </div>
                            <button className="icon-btn" onClick={() => setShowQueue(false)} aria-label="关闭播放队列">×</button>
                        </div>
                        <div className="music-sheet-body">
                            {state.queue.length === 0 ? (
                                <div className="muted small music-sheet-empty">播放队列为空</div>
                            ) : (
                                state.queue.map((item) => {
                                    const current = item.id === track.id;
                                    const info = trackCacheInfo(item, state.cacheInfo);
                                    const cached = Number(info.cachedSize || 0) > 0;
                                    return (
                                        <button
                                            key={item.id}
                                            className={`music-queue-row ${current ? 'is-current' : ''}`}
                                            onClick={() => {
                                                if (current) {
                                                    setShowQueue(false);
                                                } else {
                                                    playTrack(item, state.queue);
                                                    setShowQueue(false);
                                                }
                                            }}
                                        >
                                            <MusicArtwork track={item} size="sm"/>
                                            <span className="music-queue-main">
                                                <span className="music-queue-title">{item.title || '未命名音乐'}</span>
                                                <span className="music-queue-sub">
                                                    {trackSubtitle(item)} · {cached ? '已缓存' : '未缓存'}
                                                </span>
                                            </span>
                                            {current ? <span className="music-queue-current">当前</span> : null}
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    </div>
                </div>
            ) : null}

            {showSpeed ? (
                <div className="music-sheet-mask" onClick={() => setShowSpeed(false)}>
                    <div className="music-sheet" onClick={(event) => event.stopPropagation()}>
                        <div className="music-sheet-head">
                            <div className="music-sheet-title">播放速度</div>
                            <button className="icon-btn" onClick={() => setShowSpeed(false)} aria-label="关闭播放速度">×</button>
                        </div>
                        <div className="music-sheet-body">
                            {PLAYBACK_SPEED_OPTIONS.map((speed) => (
                                <button
                                    key={speed}
                                    className={`music-option ${Math.abs(state.playbackSpeed - speed) < 0.001 ? 'is-selected' : ''}`}
                                    onClick={() => {
                                        updatePlaybackSpeed(speed);
                                        setShowSpeed(false);
                                    }}
                                >
                                    <span>{formatSpeedLabel(speed)}x</span>
                                    {Math.abs(state.playbackSpeed - speed) < 0.001 ? <span className="music-option-check">✓</span> : null}
                                </button>
                            ))}
                            <div className="muted small music-sheet-hint">倍速设置仅影响当前设备，不会改变音频文件本身。</div>
                        </div>
                    </div>
                </div>
            ) : null}

            {showSleep ? (
                <div className="music-sheet-mask" onClick={() => setShowSleep(false)}>
                    <div className="music-sheet" onClick={(event) => event.stopPropagation()}>
                        <div className="music-sheet-head">
                            <div className="music-sheet-title">睡眠定时</div>
                            <button className="icon-btn" onClick={() => setShowSleep(false)} aria-label="关闭睡眠定时">×</button>
                        </div>
                        <div className="music-sheet-body">
                            {state.sleepTimerRemainingMs != null ? (
                                <div className="music-sheet-hint accent">
                                    将在 {formatPlayTime(state.sleepTimerRemainingMs)} 后暂停播放
                                </div>
                            ) : state.sleepTimerAfterCurrent ? (
                                <div className="music-sheet-hint accent">将在当前歌曲播放结束后停止</div>
                            ) : null}
                            {[15, 30, 45, 60].map((minutes) => (
                                <button
                                    key={minutes}
                                    className="music-option"
                                    onClick={() => {
                                        setSleepTimer(minutes);
                                        setShowSleep(false);
                                    }}
                                >
                                    <span>{minutes} 分钟后暂停</span>
                                </button>
                            ))}
                            <button
                                className={`music-option ${state.sleepTimerAfterCurrent ? 'is-selected' : ''}`}
                                onClick={() => {
                                    stopAfterCurrentTrack();
                                    setShowSleep(false);
                                }}
                            >
                                <span>播完当前歌曲后停止</span>
                                {state.sleepTimerAfterCurrent ? <span className="music-option-check">✓</span> : null}
                            </button>
                            <button
                                className="music-option danger"
                                disabled={state.sleepTimerRemainingMs == null && !state.sleepTimerAfterCurrent}
                                onClick={() => {
                                    clearSleepTimer();
                                    setShowSleep(false);
                                }}
                            >
                                <span>关闭定时</span>
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}

            {showFx ? (
                <div className="music-sheet-mask" onClick={() => setShowFx(false)}>
                    <div className="music-sheet music-fx-sheet" onClick={(event) => event.stopPropagation()}>
                        <div className="music-sheet-head">
                            <div>
                                <div className="music-sheet-title">均衡器 / 音效</div>
                                <div className="muted small">关闭时完全直通，不经过任何音频处理</div>
                            </div>
                            <button className="icon-btn" onClick={() => setShowFx(false)} aria-label="关闭音效面板">×</button>
                        </div>
                        <div className="music-sheet-body">
                            {audioFxGraphFailed() || fxError ? (
                                <div className="music-sheet-hint accent">当前环境不支持网页音频音效，已保持直通播放</div>
                            ) : null}
                            <button
                                className={`music-fx-toggle ${fx.enabled ? 'is-on' : ''}`.trim()}
                                onClick={() => {
                                    setFxError('');
                                    const ok = setAudioFxEnabled(!fx.enabled);
                                    if (!ok) setFxError('unsupported');
                                }}
                            >
                                <span>启用音效</span>
                                <span className="music-fx-switch" aria-hidden="true">{fx.enabled ? '已开启' : '已关闭'}</span>
                            </button>
                            <div className="music-fx-presets" role="group" aria-label="音效预设">
                                {Object.entries(EQ_PRESETS).filter(([key]) => key !== 'custom').map(([key, preset]) => (
                                    <button
                                        key={key}
                                        className={`music-fx-preset ${fx.preset === key ? 'is-selected' : ''}`.trim()}
                                        onClick={() => setAudioFxPreset(key)}
                                    >
                                        {preset.label}
                                    </button>
                                ))}
                            </div>
                            <div className="music-fx-preamp">
                                <span className="music-fx-band-label">前级增益</span>
                                <input
                                    type="range"
                                    min="-6"
                                    max="6"
                                    step="0.5"
                                    value={fx.preamp}
                                    onChange={(event) => setAudioFxPreamp(Number(event.target.value))}
                                    aria-label="前级增益"
                                />
                                <span className="music-fx-band-value">{fx.preamp > 0 ? `+${fx.preamp}` : fx.preamp}dB</span>
                            </div>
                            <div className="music-fx-bands">
                                {EQ_BANDS.map((frequency, index) => (
                                    <label className="music-fx-band" key={frequency}>
                                        <span className="music-fx-band-value">
                                            {fx.bands[index] > 0 ? `+${fx.bands[index]}` : fx.bands[index]}
                                        </span>
                                        <input
                                            type="range"
                                            min={EQ_GAIN_MIN}
                                            max={EQ_GAIN_MAX}
                                            step="0.5"
                                            value={fx.bands[index]}
                                            onChange={(event) => setAudioFxBand(index, Number(event.target.value))}
                                            aria-label={`${frequency}Hz 增益`}
                                        />
                                        <span className="music-fx-band-label">
                                            {frequency >= 1000 ? `${frequency / 1000}k` : frequency}
                                        </span>
                                    </label>
                                ))}
                            </div>
                            <button className="music-option" onClick={() => resetAudioFx()}>
                                <span>重置为原声</span>
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}
        </div>
    );
}

const PLAYBACK_SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0];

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

function repeatLabel(mode) {
    if (mode === 'all') return '列表循环';
    if (mode === 'one') return '单曲循环';
    return '顺序播放';
}
