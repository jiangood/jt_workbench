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

function DownIcon() {
    return (
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor"
             strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6 9l6 6 6-6"/>
        </svg>
    );
}

function MoreIcon() {
    return (
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
            <circle cx="12" cy="5.5" r="1.7"/>
            <circle cx="12" cy="12" r="1.7"/>
            <circle cx="12" cy="18.5" r="1.7"/>
        </svg>
    );
}

function AlarmIcon() {
    return (
        <svg viewBox="0 0 24 24" width="25" height="25" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="13" r="7.2"/>
            <path d="M5.2 4.4L2.8 6.8M18.8 4.4l2.4 2.4M12 9.6v3.7l2.4 1.5"/>
        </svg>
    );
}

function VoiceWaveIcon({size = 25}) {
    return (
        <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9"/>
            <path d="M8 10.2v3.6M11 7.8v8.4M14 9.2v5.6M17 10.6v2.8"/>
        </svg>
    );
}

function SpeedIcon() {
    return (
        <svg viewBox="0 0 24 24" width="25" height="25" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4.2 17.2a8.8 8.8 0 1 1 15.6 0"/>
            <path d="M12 13l4.1-4.2"/>
            <circle cx="12" cy="13" r="1.4" fill="currentColor" stroke="none"/>
        </svg>
    );
}

function VolumeIcon() {
    return (
        <svg viewBox="0 0 24 24" width="25" height="25" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 9.6h3.2L12 5.8v12.4l-4.8-3.8H4z"/>
            <path d="M15.4 9.2a4 4 0 0 1 0 5.6M18.1 6.6a7.7 7.7 0 0 1 0 10.8"/>
        </svg>
    );
}

function BookOpenIcon() {
    return (
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 6.6C10.2 5.2 8 4.7 4.8 4.8v12.5c3.2-.1 5.4.4 7.2 1.8 1.8-1.4 4-1.9 7.2-1.8V4.8C16 4.7 13.8 5.2 12 6.6z"/>
            <path d="M12 6.6v12.5"/>
        </svg>
    );
}

function StopIcon() {
    return (
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="6.5" y="6.5" width="11" height="11" rx="2.2"/>
        </svg>
    );
}

function CheckIcon() {
    return (
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor"
             strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.2 8.2l3.1 3.1 6.5-6.6"/>
        </svg>
    );
}

function CloseIcon() {
    return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
             strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18"/>
        </svg>
    );
}

/** 圆形箭头内带「句」字，表示按句快退/快进，对应参考图里的 15 秒按钮位置 */
function SentenceSkipIcon({direction = 1}) {
    return (
        <svg viewBox="0 0 32 32" width="28" height="28" fill="none" aria-hidden="true">
            <g transform={direction < 0 ? 'translate(32 0) scale(-1 1)' : undefined}
               stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M25.5 16a9.5 9.5 0 1 1-2.78-6.72"/>
                <path d="M17.3 9.3h5.5V3.8"/>
            </g>
            <text x="16" y="20.2" textAnchor="middle" fontSize="10.5" fontWeight="600"
                  fill="currentColor" stroke="none">句</text>
        </svg>
    );
}

const LISTEN_SHEET_TITLES = {
    timer: '定时关闭',
    voice: '朗读音色',
    rate: '朗读语速',
    volume: '朗读音量',
    all: '播放设置',
};

function shortSpeechVoice(voice) {
    return formatSpeechVoice(voice).replace(/\s*·\s*/g, ' ');
}

function shortSpeechVolume(volume) {
    const numeric = Number(volume);
    const item = SPEECH_VOLUMES.find((option) => Math.abs(option.value - numeric) < 0.001) || SPEECH_VOLUMES[0];
    return item.label;
}

export function SpeechPlayerOverlay() {
    const speech = useSpeechPlayer();
    const [sheet, setSheet] = React.useState('');
    const open = speech.overlayOpen && !!speech.book;

    useAndroidBack(() => {
        if (sheet) {
            setSheet('');
            return true;
        }
        closeSpeechOverlay();
        return true;
    }, {enabled: open, priority: 80});

    React.useEffect(() => {
        if (!open) setSheet('');
    }, [open]);

    React.useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
            if (event.key !== 'Escape' || speech.modelModal?.open) return;
            event.preventDefault();
            event.stopPropagation();
            if (sheet) setSheet('');
            else closeSpeechOverlay();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [open, sheet, speech.modelModal?.open]);

    if (!open) return null;

    const paused = speech.status === 'paused';
    const busyLabel = paused || speech.starting ? '' : speechBusyLabel(speech.busy);
    const title = String(speech.book?.title || '听书');
    const coverChar = title.trim().slice(0, 1) || '听';
    const statusLabel = speech.starting ? '正在准备听书…' : paused ? '已暂停' : (busyLabel || '正在朗读');
    const metaText = `${statusLabel}${speech.chapterTitle ? ` · ${speech.chapterTitle}` : ''}`;
    const chapterIndex = Number(speech.chapterIndex);
    const chapterCount = Math.max(0, Number(speech.chapterCount) || 0);
    const hasChapter = chapterCount > 0 && Number.isFinite(chapterIndex) && chapterIndex >= 0;
    const unit = String(speech.book?.format || '').toLowerCase() === 'pdf' ? '页' : '章';
    const progressPercent = hasChapter
        ? Math.min(100, Math.max(0, ((Math.min(chapterIndex + 1, chapterCount)) / chapterCount) * 100))
        : 0;
    const progressLabel = hasChapter
        ? `第 ${Math.min(chapterIndex + 1, chapterCount)} / ${chapterCount} ${unit}`
        : (speech.starting ? '正在准备…' : '准备朗读');
    const cardOverline = speech.starting ? '正在准备' : paused ? '已暂停' : (busyLabel || '正在朗读');
    const cardTitle = speech.chapterTitle || title;
    const cardText = speech.text
        || (speech.starting ? '正在打开书籍并准备语音…' : paused ? '点击播放继续听书' : '正在生成朗读内容…');
    const sheetTitle = LISTEN_SHEET_TITLES[sheet] || '播放设置';
    const quickActions = [
        {
            key: 'timer',
            Icon: AlarmIcon,
            label: speech.sleepMinutes > 0 ? `定时 ${formatSleepRemaining(speech.sleepRemainingMs)}` : '定时关闭',
            ariaLabel: speech.sleepMinutes > 0
                ? `定时关闭，剩余 ${formatSleepRemaining(speech.sleepRemainingMs)}，点击调整`
                : '定时关闭，点击设置',
            active: speech.sleepMinutes > 0,
        },
        {
            key: 'voice',
            Icon: VoiceWaveIcon,
            label: shortSpeechVoice(speech.voice),
            ariaLabel: `当前音色 ${formatSpeechVoice(speech.voice)}，点击切换`,
            active: false,
        },
        {
            key: 'rate',
            Icon: SpeedIcon,
            label: `语速 ${formatSpeechRate(speech.rate)}`,
            ariaLabel: `当前语速 ${formatSpeechRate(speech.rate)}，点击调整`,
            active: false,
        },
        {
            key: 'volume',
            Icon: VolumeIcon,
            label: `音量 ${shortSpeechVolume(speech.volume)}`,
            ariaLabel: `当前音量 ${formatSpeechVolume(speech.volume)}，点击调整`,
            active: false,
        },
    ];

    const timerChoices = (
        <>
            <div className="listen-choice-grid" role="group" aria-label="定时关闭时长">
                {SPEECH_SLEEP_OPTIONS.map((item) => {
                    const active = speech.sleepMinutes === item.value;
                    return (
                        <button
                            key={item.value}
                            type="button"
                            className={`listen-choice${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            onClick={() => setSpeechSleepTimer(item.value)}
                        >
                            {item.value > 0 ? `${item.value} 分钟` : '关闭'}
                        </button>
                    );
                })}
            </div>
            <p className="listen-setting-hint">
                {speech.sleepMinutes > 0
                    ? `将在 ${formatSleepRemaining(speech.sleepRemainingMs)} 后自动停止朗读`
                    : '到点后自动停止朗读，不影响已经保存的阅读进度'}
            </p>
        </>
    );

    const voiceChoices = (
        <>
            <div className="listen-voice-list" role="radiogroup" aria-label="朗读音色">
                {SPEECH_VOICES.map((item, index) => {
                    const active = speech.voice === item.value;
                    return (
                        <button
                            key={String(item.value)}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`listen-voice-option${active ? ' is-active' : ''}`}
                            onClick={() => {
                                if (!active) void changeSpeechVoice(item.value);
                            }}
                        >
                            <span className={`listen-voice-avatar${index === 0 ? '' : ' is-alt'}`} aria-hidden="true">
                                <VoiceWaveIcon size={20}/>
                            </span>
                            <span className="listen-voice-copy">
                                <strong>{item.label}</strong>
                                <small>{index === 0 ? '清晰自然，适合长时间听书' : '沉稳有力，适合历史与纪实'}</small>
                            </span>
                            <span className="listen-radio" aria-hidden="true">{active ? <CheckIcon/> : null}</span>
                        </button>
                    );
                })}
            </div>
            <p className="listen-setting-hint">
                切换未下载的音色时会先下载约 20MB 的离线模型，下载完成后即可完全离线朗读。
            </p>
        </>
    );

    const rateChoices = (
        <>
            <div className="listen-choice-grid" role="group" aria-label="朗读语速">
                {SPEECH_RATES.map((rate) => {
                    const active = Math.abs(Number(speech.rate) - rate) < 0.001;
                    return (
                        <button
                            key={rate}
                            type="button"
                            className={`listen-choice${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            onClick={() => setSpeechRate(rate)}
                        >
                            {formatSpeechRate(rate)}
                        </button>
                    );
                })}
            </div>
            <p className="listen-setting-hint">语速调整后立即生效，并会记住本次选择。</p>
        </>
    );

    const volumeChoices = (
        <>
            <div className="listen-choice-grid" role="group" aria-label="朗读音量">
                {SPEECH_VOLUMES.map((item) => {
                    const active = Math.abs(Number(speech.volume) - item.value) < 0.001;
                    return (
                        <button
                            key={item.value}
                            type="button"
                            className={`listen-choice listen-choice-stack${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            onClick={() => setSpeechVolume(item.value)}
                        >
                            <strong>{item.label}</strong>
                            <small>{item.hint}</small>
                        </button>
                    );
                })}
            </div>
            <p className="listen-setting-hint">音量使用系统音频增益，在嘈杂环境或外放时可适当调高。</p>
        </>
    );

    let sheetBody = null;
    if (sheet === 'all') {
        sheetBody = (
            <>
                <div className="listen-setting-block">
                    <h3>朗读音色</h3>
                    {voiceChoices}
                </div>
                <div className="listen-setting-block">
                    <h3>语速</h3>
                    {rateChoices}
                </div>
                <div className="listen-setting-block">
                    <h3>音量</h3>
                    {volumeChoices}
                </div>
                <div className="listen-setting-block">
                    <h3>定时关闭</h3>
                    {timerChoices}
                </div>
            </>
        );
    } else if (sheet === 'timer') {
        sheetBody = timerChoices;
    } else if (sheet === 'voice') {
        sheetBody = voiceChoices;
    } else if (sheet === 'rate') {
        sheetBody = rateChoices;
    } else if (sheet === 'volume') {
        sheetBody = volumeChoices;
    }

    return (
        <div className="speech-player-overlay" role="dialog" aria-modal="true"
             aria-label={`听书播放器：${title}`}>
            <div className="listen-shell">
                <div className="listen-content">
                    <header className="listen-header">
                        <button
                            type="button"
                            className="listen-icon-btn listen-header-left"
                            onClick={() => closeSpeechOverlay()}
                            aria-label="收起听书界面"
                            title="收起"
                        >
                            <DownIcon/>
                        </button>
                        <div className="listen-tabs" role="tablist" aria-label="听书视图">
                            <button type="button" role="tab" aria-selected="true" className="listen-tab is-active">
                                听书
                            </button>
                            <button type="button" role="tab" aria-selected="false" className="listen-tab"
                                    onClick={() => revealSpeechText()}>
                                原文
                            </button>
                        </div>
                        <button
                            type="button"
                            className="listen-icon-btn listen-header-right"
                            onClick={() => setSheet('all')}
                            aria-label="打开播放设置"
                            title="播放设置"
                        >
                            <MoreIcon/>
                        </button>
                    </header>

                    {speech.notice ? <div className="listen-notice" role="status">{speech.notice}</div> : null}

                    <div className="listen-hero">
                        <div className={`listen-cover${paused ? ' is-paused' : ''}`}>
                            {speech.coverUrl ? (
                                <img src={speech.coverUrl} alt="" draggable={false}/>
                            ) : coverChar}
                        </div>
                    </div>

                    <h1 className="listen-title" title={title}>{title}</h1>
                    <div className="listen-meta" title={metaText}>{metaText}</div>

                    <div className="listen-quick-row" role="toolbar" aria-label="听书快捷设置">
                        {quickActions.map(({key, Icon, label, ariaLabel, active}) => (
                            <button
                                key={key}
                                type="button"
                                className={`listen-quick${active ? ' is-active' : ''}`}
                                onClick={() => setSheet(key)}
                                aria-label={ariaLabel}
                                title={ariaLabel}
                            >
                                <span className="listen-quick-icon" aria-hidden="true"><Icon/></span>
                                <span className="listen-quick-label">{label}</span>
                            </button>
                        ))}
                    </div>

                    <div className="listen-progress-row">
                        <button
                            type="button"
                            className="listen-step-btn"
                            onClick={prevSpeechSentence}
                            aria-label="上一句"
                            title="上一句"
                        >
                            <SentenceSkipIcon direction={-1}/>
                        </button>
                        <div className="listen-progress">
                            <div
                                className="listen-progress-track"
                                role="progressbar"
                                aria-label={`朗读进度，${progressLabel}`}
                                aria-valuemin="0"
                                aria-valuemax={chapterCount || 0}
                                aria-valuenow={hasChapter ? Math.min(chapterIndex + 1, chapterCount) : 0}
                                aria-valuetext={progressLabel}
                            >
                                <div className="listen-progress-fill" style={{width: `${progressPercent}%`}}/>
                            </div>
                            <div className="listen-progress-pill" aria-hidden="true">{progressLabel}</div>
                        </div>
                        <button
                            type="button"
                            className="listen-step-btn"
                            onClick={nextSpeechSentence}
                            aria-label="下一句"
                            title="下一句"
                        >
                            <SentenceSkipIcon direction={1}/>
                        </button>
                    </div>

                    <div className="listen-controls">
                        <button
                            type="button"
                            className="listen-side-btn"
                            onClick={() => revealSpeechText()}
                            aria-label="查看原文"
                            title="查看原文"
                        >
                            <BookOpenIcon/>
                            <span>原文</span>
                        </button>
                        <div className="listen-transport">
                            <button
                                type="button"
                                className="listen-skip"
                                onClick={prevSpeechSentence}
                                aria-label="上一句"
                                title="上一句"
                            >
                                <SkipIcon direction={-1}/>
                            </button>
                            <button
                                type="button"
                                className="listen-play"
                                onClick={toggleSpeechPlayback}
                                disabled={speech.starting}
                                aria-label={paused ? '继续听书' : '暂停听书'}
                                title={paused ? '继续听书' : '暂停听书'}
                            >
                                {speech.starting
                                    ? <span className="spinner small" aria-hidden="true"/>
                                    : (paused ? <PlayIcon size={32}/> : <PauseIcon size={30}/>)}
                            </button>
                            <button
                                type="button"
                                className="listen-skip"
                                onClick={nextSpeechSentence}
                                aria-label="下一句"
                                title="下一句"
                            >
                                <SkipIcon direction={1}/>
                            </button>
                        </div>
                        <button
                            type="button"
                            className="listen-side-btn is-danger"
                            onClick={stopSpeech}
                            aria-label="停止听书"
                            title="停止听书"
                        >
                            <StopIcon/>
                            <span>停止</span>
                        </button>
                    </div>

                    <div className="listen-bottom-gap" aria-hidden="true"/>
                </div>

                <section className="listen-card" aria-label="当前朗读内容">
                    <div className="listen-card-handle" aria-hidden="true"/>
                    <div className="listen-card-row">
                        <div className="listen-card-cover">
                            {speech.coverUrl ? (
                                <img src={speech.coverUrl} alt="" draggable={false}/>
                            ) : coverChar}
                        </div>
                        <div className="listen-card-copy">
                            <div className="listen-card-overline">{cardOverline}</div>
                            <div className="listen-card-title" title={cardTitle}>{cardTitle}</div>
                            <div className="listen-card-sub" title={cardText}>{cardText}</div>
                        </div>
                        <button
                            type="button"
                            className="listen-card-cta"
                            onClick={() => revealSpeechText()}
                            aria-label="查看原文"
                        >
                            看原文
                        </button>
                    </div>
                </section>
            </div>

            {sheet ? (
                <div className="listen-sheet-layer">
                    <div className="listen-sheet-backdrop" onClick={() => setSheet('')} aria-hidden="true"/>
                    <section className="listen-settings" role="dialog" aria-modal="true"
                             aria-labelledby="listen-settings-title">
                        <div className="listen-settings-handle" aria-hidden="true"/>
                        <div className="listen-settings-head">
                            <h2 id="listen-settings-title">{sheetTitle}</h2>
                            <button
                                type="button"
                                className="listen-settings-close"
                                onClick={() => setSheet('')}
                                aria-label="关闭设置"
                                title="关闭"
                            >
                                <CloseIcon/>
                            </button>
                        </div>
                        <div className="listen-settings-body">{sheetBody}</div>
                    </section>
                </div>
            ) : null}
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
