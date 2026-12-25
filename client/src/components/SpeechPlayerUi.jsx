import React from 'react';
import {
    changeSpeechVoice,
    closeSpeechOverlay,
    nextSpeechSentence,
    openSpeechOverlay,
    prevSpeechSentence,
    revealSpeechText,
    setSpeechRate,
    setSpeechSleepTimer,
    setSpeechVolume,
    stopSpeech,
    toggleSpeechPlayback,
    useSpeechPlayer,
} from '../speechPlayer.js';
import {
    SPEECH_RATES,
    SPEECH_SLEEP_OPTIONS,
    SPEECH_VOICES,
    SPEECH_VOLUMES,
    formatSleepRemaining,
    formatSpeechRate,
    formatSpeechVoice,
    formatSpeechVolume,
} from '../speech.js';
import {READER_THEME} from '../books.js';
import {useAndroidBack} from '../useAndroidBack.js';

function readerThemeStyle(theme) {
    const active = theme || READER_THEME;
    return {
        '--reader-bg': active.bg,
        '--reader-fg': active.fg,
        '--reader-sub': active.sub,
        '--reader-border': active.border,
        '--reader-panel': active.panel,
    };
}

export function PauseIcon({size = 20}) {
    return (
        <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
            <rect x="7" y="5" width="3.5" height="14" rx="1"/>
            <rect x="13.5" y="5" width="3.5" height="14" rx="1"/>
        </svg>
    );
}

export function PlayIcon({size = 20}) {
    return (
        <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
            <path d="M8 5l11 7-11 7V5z"/>
        </svg>
    );
}

export function SkipIcon({direction = 1}) {
    return (
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"
             style={direction < 0 ? {transform: 'scaleX(-1)'} : undefined}
             aria-hidden="true">
            <path d="M6 6l8 6-8 6V6z"/>
            <rect x="16" y="6" width="2.4" height="12" rx="1"/>
        </svg>
    );
}

export function speechBusyLabel(busy) {
    switch (busy) {
        case 'loading':
            return '正在加载离线语音模型…';
        case 'voice':
            return '正在切换音色…';
        case 'rate':
            return '正在调整语速…';
        case 'buffering':
            return '正在合成语音…';
        default:
            return '';
    }
}

function speechSubtitle(speech, paused) {
    if (speech.starting) return '正在准备听书…';
    if (paused) return '已暂停';
    const busyText = speechBusyLabel(speech.busy);
    if (busyText) return busyText;
    return speech.chapterTitle ? `正在朗读 · ${speech.chapterTitle}` : '正在朗读…';
}

/** 阅读器顶栏下方的听书条（跟随阅读主题） */
export function ReaderSpeechMiniBar({theme}) {
    const speech = useSpeechPlayer();
    if (!speech.book || (speech.status === 'idle' && !speech.starting)) return null;
    const paused = speech.status === 'paused';
    const busyText = paused || speech.starting ? '' : speechBusyLabel(speech.busy);
    return (
        <div className="speech-mini" style={readerThemeStyle(theme)} role="region" aria-label="正在听书">
            <button
                className="speech-mini-info speech-mini-info-btn"
                onClick={() => openSpeechOverlay()}
                aria-label="打开听书播放器"
                title="打开听书播放器"
            >
                <div className="speech-mini-title">{speech.chapterTitle || speech.book?.title || '听书'}</div>
                <div className={`speech-mini-sub${busyText ? ' is-busy' : ''}`}>
                    {speech.starting ? '正在准备听书…' : (paused ? '已暂停' : (busyText || '正在朗读…'))}
                </div>
            </button>
            <button className="speech-mini-btn" onClick={prevSpeechSentence} aria-label="上一句" title="上一句">
                <SkipIcon direction={-1}/>
            </button>
            <button
                className="speech-mini-btn speech-mini-toggle"
                onClick={toggleSpeechPlayback}
                disabled={speech.starting}
                aria-label={paused ? '继续听书' : '暂停听书'}
                title={paused ? '继续听书' : '暂停听书'}
            >
                {paused ? <PlayIcon size={20}/> : <PauseIcon/>}
            </button>
            <button className="speech-mini-btn" onClick={nextSpeechSentence} aria-label="下一句" title="下一句">
                <SkipIcon direction={1}/>
            </button>
            <button className="speech-mini-btn speech-mini-close" onClick={stopSpeech} aria-label="停止听书" title="停止听书">×</button>
        </div>
    );
}

/** 应用顶部/桌面停靠栏听书条：样式与音乐迷你条保持一致 */
export function GlobalSpeechMiniBar({className = '', hidden = false}) {
    const speech = useSpeechPlayer();
    if (!speech.book || (speech.status === 'idle' && !speech.starting)) return null;
    const paused = speech.status === 'paused';
    const busyText = paused || speech.starting ? '' : speechBusyLabel(speech.busy);
    const subtitle = speech.starting
        ? '正在准备听书…'
        : paused
            ? '已暂停'
            : (busyText || speech.chapterTitle || '正在朗读…');
    const progress = speech.chapterCount > 0 && speech.chapterIndex >= 0
        ? Math.min(100, Math.max(0, ((speech.chapterIndex + 1) / speech.chapterCount) * 100))
        : (speech.starting ? 0 : 100);
    return (
        <div className={`music-mini speech-global-mini ${className} ${hidden ? 'is-hidden' : ''}`.trim()}
             role="region" aria-label="正在听书">
            <div className="music-mini-progress">
                <div style={{width: `${progress}%`}}/>
            </div>
            <div
                className="music-mini-body"
                role="button"
                tabIndex={0}
                onClick={() => openSpeechOverlay()}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        openSpeechOverlay();
                    }
                }}
            >
                <div className={`speech-mini-cover${speech.coverUrl ? ' has-cover' : ''}`}>
                    {speech.coverUrl ? (
                        <img className="speech-mini-cover-img" src={speech.coverUrl} alt="" draggable={false}/>
                    ) : (
                        String(speech.book?.title || '听').trim().slice(0, 1) || '听'
                    )}
                </div>
                <div className="music-mini-info">
                    <div className="music-mini-title-row">
                        <span className="music-mini-title">{speech.book?.title || '听书'}</span>
                    </div>
                    <div className="music-mini-sub">{subtitle}</div>
                </div>
                <button
                    className="music-mini-btn"
                    onClick={(event) => {
                        event.stopPropagation();
                        toggleSpeechPlayback();
                    }}
                    aria-label={paused ? '继续听书' : '暂停听书'}
                    title={paused ? '继续听书' : '暂停听书'}
                    disabled={speech.starting}
                >
                    {speech.starting || speech.busy === 'loading' || speech.busy === 'buffering'
                        ? <span className="spinner small"/>
                        : <>{paused ? <PlayIcon size={18}/> : <PauseIcon size={18}/>}</>}
                </button>
                <button
                    className="music-mini-btn music-mini-close"
                    onClick={(event) => {
                        event.stopPropagation();
                        stopSpeech();
                    }}
                    aria-label="停止听书"
                    title="停止听书"
                >×</button>
            </div>
        </div>
    );
}

function SpeechSliderRow({label, options, value, valueText, onChange}) {
    const index = Math.max(0, options.findIndex((item) => item.value === value));
    const current = options[index] || options[0];
    return (
        <div className="speech-slider-row">
            <span className="speech-slider-label">{label}</span>
            <input
                type="range"
                className="speech-slider"
                min={0}
                max={options.length - 1}
                step={1}
                value={index}
                aria-label={label}
                aria-valuetext={valueText}
                onChange={(e) => onChange(options[Number(e.target.value)]?.value)}
            />
            <span className="speech-slider-value">{valueText || current?.label}</span>
        </div>
    );
}

export function SpeechPlayerOverlay() {
    const speech = useSpeechPlayer();
    const open = speech.overlayOpen && !!speech.book;
    useAndroidBack(() => {
        closeSpeechOverlay();
        return true;
    }, {enabled: open, priority: 80});
    React.useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            closeSpeechOverlay();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [open]);
    if (!open) return null;
    const paused = speech.status === 'paused';
    const busyLabel = paused || speech.starting ? '' : speechBusyLabel(speech.busy);
    const title = String(speech.book?.title || '听书');
    const coverChar = title.trim().slice(0, 1) || '听';
    return (
        <div className="speech-player-overlay" style={readerThemeStyle(READER_THEME)}
             role="dialog" aria-modal="true" aria-label="听书播放器">
            <div className="speech-player-inner">
                <div className="speech-player-head">
                    <button className="reader-icon-btn" onClick={revealSpeechText} aria-label="查看原文" title="查看原文">
                        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
                             strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M6 9l6 6 6-6"/>
                        </svg>
                    </button>
                    <div className="speech-player-head-title">正在听书</div>
                    <span className="speech-player-head-spacer"/>
                </div>
                {speech.notice ? <div className="speech-player-notice" role="status">{speech.notice}</div> : null}
                <div className="speech-player-stage">
                    <div className={`speech-player-cover ${paused ? 'is-paused' : ''}${speech.coverUrl ? ' has-cover' : ''}`}>
                        {speech.coverUrl ? (
                            <img
                                className="speech-player-cover-img"
                                src={speech.coverUrl}
                                alt=""
                                draggable={false}
                            />
                        ) : coverChar}
                    </div>
                </div>
                <div className="speech-player-info">
                    <div className="speech-player-title">{title}</div>
                    <div className="speech-player-sub">
                        {speech.chapterTitle || (speech.starting ? '正在准备听书…' : (paused ? '已暂停' : '正在朗读…'))}
                    </div>
                    <div className={`speech-player-status${busyLabel || speech.starting ? ' is-busy' : ''}`}>
                        {speech.starting || busyLabel ? (
                            <>
                                <span className="spinner small speech-spinner" aria-hidden="true"/>
                                <span>{speech.starting ? '正在准备听书…' : busyLabel}</span>
                            </>
                        ) : (
                            `${paused ? '已暂停' : '正在朗读'} · ${formatSpeechVoice(speech.voice)} · ${formatSpeechRate(speech.rate)} · ${formatSpeechVolume(speech.volume)}`
                        )}
                    </div>
                    {speech.text ? (
                        <div className="speech-player-text" title={speech.text}>{speech.text}</div>
                    ) : <div className="speech-player-text is-empty" aria-hidden="true"/>}
                </div>
                <div className="speech-player-controls">
                    <button className="speech-player-skip" onClick={prevSpeechSentence} aria-label="上一句" title="上一句">
                        <SkipIcon direction={-1}/>
                    </button>
                    <button className="speech-player-toggle" onClick={toggleSpeechPlayback}
                            disabled={speech.starting}
                            aria-label={paused ? '继续听书' : '暂停听书'} title={paused ? '继续听书' : '暂停听书'}>
                        {paused ? <PlayIcon size={30}/> : <PauseIcon size={28}/>}
                    </button>
                    <button className="speech-player-skip" onClick={nextSpeechSentence} aria-label="下一句" title="下一句">
                        <SkipIcon direction={1}/>
                    </button>
                </div>
                <div className="speech-player-actions">
                    <button className="speech-player-action primary" onClick={revealSpeechText}>查看原文</button>
                    <button className="speech-player-action" onClick={stopSpeech}>停止听书</button>
                </div>
                <div className="speech-player-settings">
                    {SPEECH_VOICES.length > 1 ? (
                        <div className="reader-setting-row speech-setting-row speech-setting-voices">
                            <span className="reader-setting-label">音色</span>
                            <div className="reader-choice-list">
                                {SPEECH_VOICES.map((item) => (
                                    <button
                                        key={String(item.value)}
                                        className={`reader-choice ${speech.voice === item.value ? 'active' : ''}`}
                                        onClick={() => void changeSpeechVoice(item.value)}
                                    >
                                        {item.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    ) : null}
                    <SpeechSliderRow
                        label="语速"
                        options={SPEECH_RATES.map((rate) => ({value: rate, label: formatSpeechRate(rate)}))}
                        value={speech.rate}
                        valueText={formatSpeechRate(speech.rate)}
                        onChange={setSpeechRate}
                    />
                    <SpeechSliderRow
                        label="音量"
                        options={SPEECH_VOLUMES.map((item) => ({value: item.value, label: item.label}))}
                        value={speech.volume}
                        valueText={formatSpeechVolume(speech.volume)}
                        onChange={setSpeechVolume}
                    />
                    <SpeechSliderRow
                        label="定时"
                        options={SPEECH_SLEEP_OPTIONS}
                        value={speech.sleepMinutes}
                        valueText={speech.sleepMinutes > 0 ? `${speech.sleepMinutes} 分钟` : '关闭'}
                        onChange={setSpeechSleepTimer}
                    />
                    {speech.sleepMinutes > 0 ? (
                        <div className="speech-sleep-hint" role="status">
                            将在 {formatSleepRemaining(speech.sleepRemainingMs)} 后自动停止
                        </div>
                    ) : null}
                </div>
                <p className="field-hint speech-player-tip">
                    端侧离线语音（Piper VITS 中文音色可选，每个音色约 20MB），首次使用某音色按需下载模型并校验，之后全程离线；
                    支持锁屏与通知栏控制，语速即时生效。
                </p>
            </div>
        </div>
    );
}

/** 全局听书轻提示（非播放器状态下展示失败/提示信息） */
export function SpeechGlobalToast() {
    const speech = useSpeechPlayer();
    if (!speech.notice || speech.overlayOpen) return null;
    return (
        <div className="speech-global-toast" role="status">{speech.notice}</div>
    );
}
