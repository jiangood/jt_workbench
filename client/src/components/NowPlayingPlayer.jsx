import React from 'react';
import {
    IonBadge,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonModal,
    IonRange,
    IonTitle,
    IonToggle,
    IonToolbar,
} from '@ionic/react';
import {checkmarkOutline, closeOutline, listOutline} from 'ionicons/icons';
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
import {currentLyricIndex, qualitySummary, qualityTierLabel, trackAudioQuality, trackCacheInfo, trackSubtitle} from '../music.js';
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
                    <IonButton fill="clear" className="reader-icon-btn" onClick={onClose} aria-label="收起播放器">
                        <MusicIcon name="down" size={24}/>
                    </IonButton>
                    <div className="now-playing-head-title">正在播放</div>
                    <span className="now-playing-head-spacer"/>
                </div>

                {notice ? (
                    <div className={`now-playing-notice ${state.playerError ? 'error' : 'warn'}`} role="status">
                        <span>{notice}</span>
                        <IonButton fill="clear" size="small" className="notice-action" onClick={clearNotice}>知道了</IonButton>
                    </div>
                ) : null}

                <div className="now-playing-stage">
                    {showLyrics && lines.length ? (
                        <div className="music-lyrics" ref={lyricsRef}>
                            {lines.map((line, index) => {
                                const active = index === lyricIndex;
                                const distance = Math.abs(index - lyricIndex);
                                return (
                                    <IonButton
                                        key={`${line.timeMs}-${index}`}
                                        ref={active ? activeLineRef : null}
                                        fill="clear"
                                        className={`music-lyric-line ${active ? 'is-active' : ''} ${distance <= 2 ? 'is-near' : ''}`}
                                        onClick={() => seekTo(line.timeMs)}
                                    >
                                        {line.text}
                                    </IonButton>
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
                            <IonBadge color={QUALITY_COLORS[String(audioQuality.tier || '').toLowerCase()] || 'medium'}>
                                {qualityTierLabel(audioQuality.tier)}
                            </IonBadge>
                            <span className="muted small">{qualityText}</span>
                        </div>
                    ) : null}
                    {lines.length ? (
                        <div className="now-playing-lyric-row">
                            <IonButton
                                fill="clear"
                                className="now-playing-current-lyric"
                                onClick={() => setShowLyrics((value) => !value)}
                                title="切换歌词"
                            >
                                {currentLyric || '歌词'}
                            </IonButton>
                            <IonButton
                                fill="clear"
                                size="small"
                                className="lyric-toggle-btn"
                                onClick={() => setShowLyrics((value) => !value)}
                                aria-label={showLyrics ? '显示封面' : '显示歌词'}
                            >
                                {showLyrics ? '封面' : '歌词'}
                            </IonButton>
                        </div>
                    ) : (
                        <div className="now-playing-lyric-empty muted small">暂无歌词</div>
                    )}
                </div>

                <div className="now-playing-progress">
                    <IonRange
                        className="jt-player-range"
                        min={0}
                        max={sliderMax}
                        step={100}
                        value={Math.min(sliderMax, Math.max(0, isPreparing ? 0 : shownPosition))}
                        onIonInput={(event) => onSeekInput(Number(event.detail.value))}
                        onIonChange={commitSeek}
                        disabled={!durationMs || isPreparing}
                        aria-label="播放进度"
                    />
                    <div className="now-playing-times">
                        <span>{formatPlayTime(isPreparing ? 0 : shownPosition)}</span>
                        <span>{formatPlayTime(durationMs)}</span>
                    </div>
                </div>

                <div className="now-playing-controls">
                    <IonButton
                        fill="clear"
                        className={`player-mode-btn ${state.shuffleEnabled ? 'is-active' : ''}`}
                        onClick={toggleShuffle}
                        aria-label={state.shuffleEnabled ? '随机播放已开启' : '随机播放已关闭'}
                        title={state.shuffleEnabled ? '随机播放已开启' : '随机播放'}
                    ><MusicIcon name="shuffle" size={20}/></IonButton>
                    <IonButton fill="clear" className="player-skip-btn" onClick={() => playSibling(-1)} aria-label="上一首">
                        <MusicIcon name="prev" size={26}/>
                    </IonButton>
                    <IonButton
                        className="player-play-btn"
                        onClick={togglePlayPause}
                        disabled={isPreparing}
                        aria-label={isPlaying ? '暂停' : '播放'}
                    >
                        {isPreparing ? <span className="spinner small light"/> : <MusicIcon name={isPlaying ? 'pause' : 'play'} size={30}/>}
                    </IonButton>
                    <IonButton fill="clear" className="player-skip-btn" onClick={() => playSibling(1)} aria-label="下一首">
                        <MusicIcon name="next" size={26}/>
                    </IonButton>
                    <IonButton
                        fill="clear"
                        className={`player-mode-btn ${state.repeatMode !== 'off' ? 'is-active' : ''}`}
                        onClick={cycleRepeatMode}
                        aria-label={`循环模式：${repeatLabel(state.repeatMode)}`}
                        title={`循环模式：${repeatLabel(state.repeatMode)}`}
                    >
                        <MusicIcon name="repeat" size={20}/>
                        {state.repeatMode === 'one' ? <span className="repeat-badge">1</span> : null}
                    </IonButton>
                </div>

                <div className="now-playing-actions">
                    <IonButton fill="clear" className="player-action-btn" onClick={openQueue}>
                        <span className="player-action-inner">
                            <MusicIcon name="queue" size={16}/>
                            <span>播放队列</span>
                        </span>
                    </IonButton>
                    <IonButton
                        fill="clear"
                        className={`player-action-btn ${state.playbackSpeed !== 1 ? 'is-active' : ''}`}
                        onClick={() => setShowSpeed(true)}
                    >
                        <span className="player-action-inner">
                            <MusicIcon name="speed" size={16}/>
                            <span>倍速 {formatSpeedLabel(state.playbackSpeed)}x</span>
                        </span>
                    </IonButton>
                    <IonButton
                        fill="clear"
                        className={`player-action-btn ${state.sleepTimerRemainingMs != null || state.sleepTimerAfterCurrent ? 'is-active' : ''}`}
                        onClick={() => setShowSleep(true)}
                    >
                        <span className="player-action-inner">
                            <MusicIcon name="timer" size={16}/>
                            <span>{sleepLabel}</span>
                        </span>
                    </IonButton>
                    <IonButton
                        fill="clear"
                        className={`player-action-btn ${fx.enabled ? 'is-active' : ''}`}
                        onClick={() => {
                            setFxError('');
                            setShowFx(true);
                        }}
                    >
                        <span className="player-action-inner">
                            <MusicIcon name="fx" size={16}/>
                            <span>音效</span>
                        </span>
                    </IonButton>
                </div>
            </div>

            <IonModal
                isOpen={showQueue}
                onDidDismiss={() => setShowQueue(false)}
                className="jt-sheet-modal"
                breakpoints={[0, 0.82]}
                initialBreakpoint={0.82}
                handle
            >
                <IonHeader className="ion-no-border">
                    <IonToolbar>
                        <IonTitle>播放队列</IonTitle>
                        <IonButtons slot="end">
                            <IonButton onClick={() => setShowQueue(false)} aria-label="关闭播放队列">
                                <IonIcon slot="icon-only" icon={closeOutline}/>
                            </IonButton>
                        </IonButtons>
                    </IonToolbar>
                </IonHeader>
                <IonContent>
                    <div className="jt-sheet-hint muted small">
                        {state.queue.length} 首 · 已缓存歌曲离线播放，其余歌曲在线缓存
                    </div>
                    {state.queue.length === 0 ? (
                        <div className="list-state">
                            <IonIcon icon={listOutline} className="list-state-icon" aria-hidden="true"/>
                            <span>播放队列为空</span>
                        </div>
                    ) : (
                        <IonList lines="full">
                            {state.queue.map((item) => {
                                const current = item.id === track.id;
                                const info = trackCacheInfo(item, state.cacheInfo);
                                const cached = Number(info.cachedSize || 0) > 0;
                                return (
                                    <IonItem
                                        key={item.id}
                                        button
                                        detail={false}
                                        className={current ? 'music-queue-row is-current' : 'music-queue-row'}
                                        onClick={() => {
                                            if (current) {
                                                setShowQueue(false);
                                            } else {
                                                playTrack(item, state.queue);
                                                setShowQueue(false);
                                            }
                                        }}
                                    >
                                        <div slot="start" className="music-queue-art">
                                            <MusicArtwork track={item} size="sm"/>
                                        </div>
                                        <IonLabel className="ion-text-wrap">
                                            <h3 className="music-queue-title">{item.title || '未命名音乐'}</h3>
                                            <p className="music-queue-sub">{trackSubtitle(item)} · {cached ? '已缓存' : '未缓存'}</p>
                                        </IonLabel>
                                        {current ? <IonBadge slot="end" color="primary">当前</IonBadge> : null}
                                    </IonItem>
                                );
                            })}
                        </IonList>
                    )}
                </IonContent>
            </IonModal>

            <IonModal
                isOpen={showSpeed}
                onDidDismiss={() => setShowSpeed(false)}
                className="jt-sheet-modal"
                breakpoints={[0, 0.55]}
                initialBreakpoint={0.55}
                handle
            >
                <IonHeader className="ion-no-border">
                    <IonToolbar>
                        <IonTitle>播放速度</IonTitle>
                        <IonButtons slot="end">
                            <IonButton onClick={() => setShowSpeed(false)} aria-label="关闭播放速度">
                                <IonIcon slot="icon-only" icon={closeOutline}/>
                            </IonButton>
                        </IonButtons>
                    </IonToolbar>
                </IonHeader>
                <IonContent>
                    <IonList lines="full">
                        {PLAYBACK_SPEED_OPTIONS.map((speed) => {
                            const selected = Math.abs(state.playbackSpeed - speed) < 0.001;
                            return (
                                <IonItem
                                    key={speed}
                                    button
                                    detail={false}
                                    onClick={() => {
                                        updatePlaybackSpeed(speed);
                                        setShowSpeed(false);
                                    }}
                                >
                                    <IonLabel>{formatSpeedLabel(speed)}x</IonLabel>
                                    {selected ? <IonIcon slot="end" icon={checkmarkOutline} color="primary" aria-label="当前选择"/> : null}
                                </IonItem>
                            );
                        })}
                    </IonList>
                    <div className="jt-sheet-hint muted small">倍速设置仅影响当前设备，不会改变音频文件本身。</div>
                </IonContent>
            </IonModal>

            <IonModal
                isOpen={showSleep}
                onDidDismiss={() => setShowSleep(false)}
                className="jt-sheet-modal"
                breakpoints={[0, 0.72]}
                initialBreakpoint={0.72}
                handle
            >
                <IonHeader className="ion-no-border">
                    <IonToolbar>
                        <IonTitle>睡眠定时</IonTitle>
                        <IonButtons slot="end">
                            <IonButton onClick={() => setShowSleep(false)} aria-label="关闭睡眠定时">
                                <IonIcon slot="icon-only" icon={closeOutline}/>
                            </IonButton>
                        </IonButtons>
                    </IonToolbar>
                </IonHeader>
                <IonContent>
                    {state.sleepTimerRemainingMs != null ? (
                        <div className="jt-sheet-hint accent">将在 {formatPlayTime(state.sleepTimerRemainingMs)} 后暂停播放</div>
                    ) : state.sleepTimerAfterCurrent ? (
                        <div className="jt-sheet-hint accent">将在当前歌曲播放结束后停止</div>
                    ) : null}
                    <IonList lines="full">
                        {[15, 30, 45, 60].map((minutes) => (
                            <IonItem
                                key={minutes}
                                button
                                detail={false}
                                onClick={() => {
                                    setSleepTimer(minutes);
                                    setShowSleep(false);
                                }}
                            >
                                <IonLabel>{minutes} 分钟后暂停</IonLabel>
                            </IonItem>
                        ))}
                        <IonItem
                            button
                            detail={false}
                            onClick={() => {
                                stopAfterCurrentTrack();
                                setShowSleep(false);
                            }}
                        >
                            <IonLabel>播完当前歌曲后停止</IonLabel>
                            {state.sleepTimerAfterCurrent ? <IonIcon slot="end" icon={checkmarkOutline} color="primary" aria-label="当前选择"/> : null}
                        </IonItem>
                        <IonItem
                            button
                            detail={false}
                            disabled={state.sleepTimerRemainingMs == null && !state.sleepTimerAfterCurrent}
                            onClick={() => {
                                clearSleepTimer();
                                setShowSleep(false);
                            }}
                        >
                            <IonLabel color="danger">关闭定时</IonLabel>
                        </IonItem>
                    </IonList>
                </IonContent>
            </IonModal>

            <IonModal
                isOpen={showFx}
                onDidDismiss={() => setShowFx(false)}
                className="jt-sheet-modal jt-fx-sheet-modal"
                breakpoints={[0, 0.92]}
                initialBreakpoint={0.92}
                handle
            >
                <IonHeader className="ion-no-border">
                    <IonToolbar>
                        <IonTitle>均衡器 / 音效</IonTitle>
                        <IonButtons slot="end">
                            <IonButton onClick={() => setShowFx(false)} aria-label="关闭音效面板">
                                <IonIcon slot="icon-only" icon={closeOutline}/>
                            </IonButton>
                        </IonButtons>
                    </IonToolbar>
                </IonHeader>
                <IonContent>
                    <div className="music-fx-panel">
                        <div className="jt-sheet-hint muted small">关闭时完全直通，不经过任何音频处理</div>
                        {audioFxGraphFailed() || fxError ? (
                            <div className="banner warn">当前环境不支持网页音频音效，已保持直通播放</div>
                        ) : null}
                        <IonList inset className="music-fx-switch-list">
                            <IonItem>
                                <IonLabel>启用音效</IonLabel>
                                <IonToggle
                                    slot="end"
                                    checked={!!fx.enabled}
                                    onIonChange={() => {
                                        setFxError('');
                                        const ok = setAudioFxEnabled(!fx.enabled);
                                        if (!ok) setFxError('unsupported');
                                    }}
                                    aria-label="启用音效"
                                />
                            </IonItem>
                        </IonList>
                        <div className="music-fx-presets" role="group" aria-label="音效预设">
                            {Object.entries(EQ_PRESETS).filter(([key]) => key !== 'custom').map(([key, preset]) => (
                                <IonButton
                                    key={key}
                                    fill={fx.preset === key ? 'solid' : 'outline'}
                                    size="small"
                                    className="music-fx-preset"
                                    onClick={() => setAudioFxPreset(key)}
                                >
                                    {preset.label}
                                </IonButton>
                            ))}
                        </div>
                        <div className="music-fx-preamp">
                            <span className="music-fx-band-label">前级增益</span>
                            <IonRange
                                min={-6}
                                max={6}
                                step={0.5}
                                value={fx.preamp}
                                onIonInput={(event) => setAudioFxPreamp(Number(event.detail.value))}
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
                                    <IonRange
                                        min={EQ_GAIN_MIN}
                                        max={EQ_GAIN_MAX}
                                        step={0.5}
                                        value={fx.bands[index]}
                                        onIonInput={(event) => setAudioFxBand(index, Number(event.detail.value))}
                                        aria-label={`${frequency}Hz 增益`}
                                    />
                                    <span className="music-fx-band-label">
                                        {frequency >= 1000 ? `${frequency / 1000}k` : frequency}
                                    </span>
                                </label>
                            ))}
                        </div>
                        <IonButton fill="outline" expand="block" onClick={() => resetAudioFx()}>
                            重置为原声
                        </IonButton>
                    </div>
                </IonContent>
            </IonModal>
        </div>
    );
}

const PLAYBACK_SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0];
const QUALITY_COLORS = {
    hires: 'tertiary',
    lossless: 'primary',
    high: 'secondary',
    standard: 'medium',
    low: 'danger',
};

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
