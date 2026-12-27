import React from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import TuneOutlinedIcon from '@mui/icons-material/TuneOutlined';
import {
    openSpeechSettings,
    revealSpeechText,
    stopSpeech,
    toggleSpeechPlayback,
    useSpeechPlayer,
} from '../speechPlayer.js';
import {themeByKey} from '../books.js';
import {formatSleepRemaining} from '../speech.js';

function readerThemeStyle(theme) {
    const active = theme || themeByKey();
    return {
        '--reader-bg': active.bg,
        '--reader-fg': active.fg,
        '--reader-sub': active.sub,
        '--reader-border': active.border,
        '--reader-panel': active.panel,
        '--reader-accent': active.accent || '#1f6f54',
        '--reader-accent-soft': active.accentSoft || 'rgba(31, 111, 84, 0.12)',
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
        case 'buffering':
            return '正在准备系统语音…';
        case 'voice':
            return '正在切换音色…';
        default:
            return '';
    }
}

/** 阅读器顶栏下方的听书条（跟随阅读主题） */
export function ReaderSpeechMiniBar({theme}) {
    const speech = useSpeechPlayer();
    if (!speech.book || (speech.status === 'idle' && !speech.starting)) return null;
    const paused = speech.status === 'paused';
    const busyText = paused || speech.starting ? '' : speechBusyLabel(speech.busy);
    const toggling = speech.starting || (!paused && (speech.busy === 'loading' || speech.busy === 'buffering'));
    const timerText = Number(speech.sleepMinutes) > 0
        ? `定时 ${formatSleepRemaining(speech.sleepRemainingMs)}`
        : '';
    const statusLine = speech.starting
        ? '正在准备听书…'
        : paused
            ? `已暂停${timerText ? ` · ${timerText}` : ''}`
            : (busyText || (timerText ? `正在朗读 · ${timerText}` : '正在朗读…'));
    return (
        <div className="speech-mini" style={readerThemeStyle(theme)} role="region" aria-label="正在听书">
            <Button
                color="inherit"
                className="speech-mini-info speech-mini-info-btn"
                onClick={() => revealSpeechText()}
                aria-label="定位当前朗读位置"
                title="定位当前朗读位置"
            >
                <span className="speech-mini-info-inner">
                    <span className="speech-mini-title">{speech.chapterTitle || speech.book?.title || '听书'}</span>
                    <span className={`speech-mini-sub${busyText ? ' is-busy' : ''}`}>
                        {statusLine}
                    </span>
                </span>
            </Button>
            <IconButton
                color="inherit"
                className="speech-mini-btn speech-mini-settings"
                onClick={openSpeechSettings}
                aria-label="听书设置"
                title="听书设置"
            >
                <TuneOutlinedIcon fontSize="small"/>
            </IconButton>
            <IconButton
                color="inherit"
                className="speech-mini-btn speech-mini-toggle"
                onClick={toggleSpeechPlayback}
                disabled={speech.starting}
                aria-label={paused ? '继续听书' : '暂停听书'}
                title={paused ? '继续听书' : '暂停听书'}
            >
                {toggling
                    ? <CircularProgress size={16} thickness={5} color="inherit" aria-hidden="true"/>
                    : <>{paused ? <PlayIcon size={20}/> : <PauseIcon/>}</>}
            </IconButton>
            <IconButton
                color="inherit"
                className="speech-mini-btn speech-mini-close"
                onClick={stopSpeech}
                aria-label="停止听书"
                title="停止听书"
            >
                <CloseRoundedIcon fontSize="small"/>
            </IconButton>
        </div>
    );
}

/** 应用顶部/桌面停靠栏听书条：样式与音乐迷你条保持一致 */
export function GlobalSpeechMiniBar({className = '', hidden = false}) {
    const speech = useSpeechPlayer();
    if (!speech.book || (speech.status === 'idle' && !speech.starting)) return null;
    const paused = speech.status === 'paused';
    const busyText = paused || speech.starting ? '' : speechBusyLabel(speech.busy);
    const timerText = Number(speech.sleepMinutes) > 0
        ? formatSleepRemaining(speech.sleepRemainingMs)
        : '';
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
            <div className="music-mini-body">
                <button
                    type="button"
                    className="music-mini-open"
                    onClick={openSpeechSettings}
                    aria-label="打开听书设置"
                    title="打开听书设置"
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
                            {timerText ? <span className="music-mini-time speech-mini-timer">{timerText}</span> : null}
                        </div>
                        <div className="music-mini-sub">{subtitle}</div>
                    </div>
                </button>
                <IconButton
                    color="inherit"
                    className="music-mini-btn"
                    onClick={(event) => {
                        event.stopPropagation();
                        toggleSpeechPlayback();
                    }}
                    aria-label={paused ? '继续听书' : '暂停听书'}
                    title={paused ? '继续听书' : '暂停听书'}
                    disabled={speech.starting}
                >
                    {speech.starting || speech.busy === 'buffering' || speech.busy === 'loading'
                        ? <CircularProgress size={16} thickness={5} color="inherit" aria-hidden="true"/>
                        : <>{paused ? <PlayIcon size={18}/> : <PauseIcon size={18}/>}</>}
                </IconButton>
                <IconButton
                    color="inherit"
                    className="music-mini-btn music-mini-close"
                    onClick={(event) => {
                        event.stopPropagation();
                        stopSpeech();
                    }}
                    aria-label="停止听书"
                    title="停止听书"
                >
                    <CloseRoundedIcon fontSize="small"/>
                </IconButton>
            </div>
        </div>
    );
}

/** 全局听书轻提示（展示失败/提示信息） */
export function SpeechGlobalToast() {
    const speech = useSpeechPlayer();
    if (!speech.notice) return null;
    return (
        <div className="speech-global-toast" role="status">{speech.notice}</div>
    );
}
