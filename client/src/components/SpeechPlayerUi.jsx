import React from 'react';
import {
    changeSpeechVoice,
    closeSpeechOverlay,
    openSpeechOverlay,
    revealSpeechText,
    setSpeechRate,
    setSpeechSleepTimer,
    stopSpeech,
    toggleSpeechPlayback,
    useSpeechPlayer,
} from '../speechPlayer.js';
import {
    SPEECH_RATES,
    SPEECH_SLEEP_OPTIONS,
    formatSleepRemaining,
    formatSpeechRate,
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

export function speechBusyLabel(busy) {
    switch (busy) {
        case 'loading':
            return '正在准备系统语音…';
        case 'buffering':
            return '正在准备朗读…';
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
            <button
                className="speech-mini-btn speech-mini-toggle"
                onClick={toggleSpeechPlayback}
                disabled={speech.starting}
                aria-label={paused ? '继续听书' : '暂停听书'}
                title={paused ? '继续听书' : '暂停听书'}
            >
                {paused ? <PlayIcon size={20}/> : <PauseIcon/>}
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

function BookOpenIcon() {
    return (
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 6.6C10.2 5.2 8 4.7 4.8 4.8v12.5c3.2-.1 5.4.4 7.2 1.8 1.8-1.4 4-1.9 7.2-1.8V4.8C16 4.7 13.8 5.2 12 6.6z"/>
            <path d="M12 6.6v12.5"/>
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

const LISTEN_SHEET_TITLES = {
    timer: '定时关闭',
    voice: '朗读音色',
    rate: '朗读语速',
    all: '播放设置',
};

function shortSpeechVoice(label) {
    return String(label || '系统语音').replace(/\s*·\s*/g, ' ');
}

/** 把逐句切块按段落结束标记还原成完整段落，用于听书播放器展示当前段及前后段 */
function speechParagraphs(lines, paragraphEnds) {
    const list = Array.isArray(lines) ? lines : [];
    const ends = Array.isArray(paragraphEnds) ? paragraphEnds : [];
    if (!list.length) return [];
    const result = [];
    let text = '';
    let start = -1;
    list.forEach((raw, index) => {
        const chunk = String(raw || '').trim();
        if (chunk) {
            if (start < 0) start = index;
            text += chunk;
        }
        const end = ends.length ? !!ends[index] : index === list.length - 1;
        if (end) {
            if (text) result.push({text, start, end: index});
            text = '';
            start = -1;
        }
    });
    if (text) result.push({text, start: start < 0 ? list.length - 1 : start, end: list.length - 1});
    return result;
}

export function SpeechPlayerOverlay() {
    const speech = useSpeechPlayer();
    const [sheet, setSheet] = React.useState('');
    const [controlsHeight, setControlsHeight] = React.useState(0);
    const controlsRef = React.useRef(null);
    const lyricsRef = React.useRef(null);
    const currentLyricRef = React.useRef(null);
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
        const element = controlsRef.current;
        if (!element) return undefined;
        const sync = () => {
            const height = Math.ceil(element.getBoundingClientRect().height);
            setControlsHeight((prev) => (prev === height ? prev : height));
        };
        sync();
        if (typeof ResizeObserver === 'function') {
            const observer = new ResizeObserver(sync);
            observer.observe(element);
            return () => observer.disconnect();
        }
        window.addEventListener('resize', sync);
        return () => window.removeEventListener('resize', sync);
    }, [open]);

    React.useEffect(() => {
        if (!open) return undefined;
        const container = lyricsRef.current;
        const active = currentLyricRef.current;
        if (!container || !active) return undefined;
        const frame = window.requestAnimationFrame(() => {
            const containerRect = container.getBoundingClientRect();
            const activeRect = active.getBoundingClientRect();
            const offset = container.scrollTop
                + (activeRect.top - containerRect.top)
                - (container.clientHeight - activeRect.height) / 2;
            const top = Math.max(0, offset);
            const reduceMotion = typeof window.matchMedia === 'function'
                && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (typeof container.scrollTo === 'function') {
                container.scrollTo({top, behavior: reduceMotion ? 'auto' : 'smooth'});
            } else {
                container.scrollTop = top;
            }
        });
        return () => window.cancelAnimationFrame(frame);
    }, [open, speech.chapterIndex, speech.chunkIndex, speech.text, speech.prevText, speech.nextText, speech.starting]);

    React.useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            if (sheet) setSheet('');
            else closeSpeechOverlay();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [open, sheet]);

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
    const chapterPercent = hasChapter
        ? Math.round(Math.min(100, Math.max(0, ((Math.min(chapterIndex + 1, chapterCount)) / chapterCount) * 100)))
        : 0;
    const cardText = speech.text
        || (speech.starting ? '正在打开书籍并准备语音…' : paused ? '点击播放继续听书' : '正在生成朗读内容…');
    const prevText = String(speech.prevText || '').trim();
    const nextText = String(speech.nextText || '').trim();
    const paragraphs = speechParagraphs(speech.lines, speech.paragraphEnds);
    const chunkIndex = Number(speech.chunkIndex);
    let activeParagraphIndex = -1;
    if (paragraphs.length && Number.isFinite(chunkIndex) && chunkIndex >= 0) {
        activeParagraphIndex = paragraphs.findIndex((item) => chunkIndex >= item.start && chunkIndex <= item.end);
        if (activeParagraphIndex < 0) {
            activeParagraphIndex = paragraphs.findIndex((item) => item.start > chunkIndex);
            if (activeParagraphIndex < 0) activeParagraphIndex = paragraphs.length - 1;
        }
    }
    const activeParagraph = activeParagraphIndex >= 0 ? paragraphs[activeParagraphIndex] : null;
    const paragraphPrev = activeParagraphIndex > 0 ? paragraphs[activeParagraphIndex - 1].text : '';
    const paragraphNext = activeParagraphIndex >= 0 && activeParagraphIndex + 1 < paragraphs.length
        ? paragraphs[activeParagraphIndex + 1].text
        : '';
    const sheetTitle = LISTEN_SHEET_TITLES[sheet] || '播放设置';
    const voices = Array.isArray(speech.voices) ? speech.voices : [];
    const voiceLabel = speech.cloudActive
        ? (speech.cloudVoiceLabel || '云端预生成音色')
        : (speech.voiceLabel || voices.find((item) => item.value === speech.voice)?.label || '系统语音');
    const showVoiceAction = speech.cloudActive || voices.length > 0;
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
        ...(showVoiceAction ? [{
            key: 'voice',
            Icon: VoiceWaveIcon,
            label: shortSpeechVoice(voiceLabel),
            ariaLabel: `当前音色 ${voiceLabel}，点击切换`,
            active: false,
        }] : []),
        {
            key: 'rate',
            Icon: SpeedIcon,
            label: `语速 ${formatSpeechRate(speech.rate)}`,
            ariaLabel: `当前语速 ${formatSpeechRate(speech.rate)}，点击调整`,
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
                {speech.cloudActive ? (
                    <div className="listen-voice-option is-active">
                        <span className="listen-voice-avatar" aria-hidden="true">
                            <VoiceWaveIcon size={20}/>
                        </span>
                        <span className="listen-voice-copy">
                            <strong>{speech.cloudVoiceLabel || '云端预生成音色'}</strong>
                            <small>云端音频 · {speech.cloudModel || 'MOSS-TTS'}</small>
                        </span>
                        <span className="listen-radio" aria-hidden="true"><CheckIcon/></span>
                    </div>
                ) : null}
                {voices.map((item, index) => {
                    const active = !speech.cloudActive && speech.voice === item.value;
                    return (
                        <button
                            key={item.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`listen-voice-option${active ? ' is-active' : ''}`}
                            onClick={() => {
                                if (!active) void changeSpeechVoice(item.value);
                            }}
                        >
                            <span className={`listen-voice-avatar${index % 2 === 0 ? '' : ' is-alt'}`} aria-hidden="true">
                                <VoiceWaveIcon size={20}/>
                            </span>
                            <span className="listen-voice-copy">
                                <strong>{item.label}</strong>
                                <small>{item.hint || '系统语音'}</small>
                            </span>
                            <span className="listen-radio" aria-hidden="true">{active ? <CheckIcon/> : null}</span>
                        </button>
                    );
                })}
            </div>
            <p className="listen-setting-hint">
                {speech.cloudActive
                    ? '当前书籍优先播放百度网盘中的云端预生成音频；选择下方系统语音可切换为本地系统朗读。'
                    : '使用系统语音朗读：Android 调用系统文字转语音，Windows 调用 WebView2 系统语音。'}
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

    let sheetBody = null;
    if (sheet === 'all') {
        sheetBody = (
            <>
                {showVoiceAction ? (
                    <div className="listen-setting-block">
                        <h3>朗读音色</h3>
                        {voiceChoices}
                    </div>
                ) : null}
                <div className="listen-setting-block">
                    <h3>语速</h3>
                    {rateChoices}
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
    }

    return (
        <div className="speech-player-overlay" role="dialog" aria-modal="true"
             aria-label={`听书播放器：${title}`}
             style={controlsHeight > 0 ? {'--listen-controls-height': `${controlsHeight}px`} : undefined}>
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
                        {hasChapter ? (
                            <div
                                className="listen-header-progress"
                                role="progressbar"
                                aria-label="章节进度"
                                aria-valuemin="0"
                                aria-valuemax="100"
                                aria-valuenow={chapterPercent}
                                title={`章节进度 ${chapterPercent}%`}
                            >
                                {chapterPercent}%
                            </div>
                        ) : (
                            <div className="listen-header-center" aria-hidden="true"/>
                        )}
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

                    <div className="listen-quick-row" role="toolbar" aria-label="听书快捷设置"
                         style={{gridTemplateColumns: `repeat(${quickActions.length}, minmax(0, 1fr))`}}>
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

                    <section
                        ref={lyricsRef}
                        className={`listen-lyrics${paused ? ' is-paused' : ''}`}
                        aria-label="当前朗读内容"
                    >
                        <div className="listen-lyrics-track">
                            {activeParagraph ? (
                                <>
                                    {paragraphPrev ? (
                                        <div className="listen-lyric-line listen-lyric-neighbor is-prev">{paragraphPrev}</div>
                                    ) : null}
                                    <div
                                        ref={currentLyricRef}
                                        className="listen-lyric-line listen-lyric-current"
                                    >{activeParagraph.text}</div>
                                    {paragraphNext ? (
                                        <div className="listen-lyric-line listen-lyric-neighbor is-next">{paragraphNext}</div>
                                    ) : null}
                                </>
                            ) : (
                                <>
                                    {prevText ? (
                                        <div className="listen-lyric-line listen-lyric-neighbor is-near">{prevText}</div>
                                    ) : null}
                                    <div
                                        ref={currentLyricRef}
                                        className={`listen-lyric-line listen-lyric-current${speech.text ? '' : ' is-placeholder'}`}
                                    >{cardText}</div>
                                    {nextText ? (
                                        <div className="listen-lyric-line listen-lyric-neighbor is-near">{nextText}</div>
                                    ) : null}
                                </>
                            )}
                        </div>
                    </section>

                    <div className="listen-controls" ref={controlsRef} role="group" aria-label="播放控制">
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
                        </div>
                        <span className="listen-controls-spacer" aria-hidden="true"/>
                    </div>
                </div>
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
