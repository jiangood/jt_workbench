import React from 'react';
import Button from '@mui/material/Button';
import {Modal} from './Modal.jsx';
import {
    SPEECH_SLEEP_OPTIONS,
    SPEECH_VOICES,
    SPEECH_VOLUMES,
    formatSleepRemaining,
    formatSpeechVoice,
    formatSpeechVolume,
} from '../speech.js';
import {
    changeSpeechVoice,
    revealSpeechText,
    setSpeechSleepTimer,
    setSpeechVolume,
    stopSpeech,
    useSpeechPlayer,
} from '../speechPlayer.js';

function statusText(speech) {
    if (speech.starting) return '正在准备听书…';
    if (speech.status === 'paused') return '已暂停';
    if (speech.busy === 'loading') return '正在加载离线语音模型…';
    if (speech.busy === 'buffering') return '正在合成语音…';
    if (speech.busy === 'voice') return '正在切换音色…';
    return speech.chapterTitle ? `正在朗读 · ${speech.chapterTitle}` : '正在朗读…';
}

/** 听书设置弹窗：音色、音量与定时关闭（不提供独立播放页与语速调整） */
export function SpeechSettingsModal({open, onClose}) {
    const speech = useSpeechPlayer();
    const selectedVoice = Number(speech.voice);
    const activeVoice = SPEECH_VOICES.find((item) => item.value === selectedVoice);
    const timerActive = Number(speech.sleepMinutes) > 0;
    const timerText = timerActive ? `剩余 ${formatSleepRemaining(speech.sleepRemainingMs)}` : '未开启';

    if (!open) return null;

    const footer = (
        <>
            <Button
                variant="text"
                color="error"
                sx={{minHeight: 44}}
                onClick={() => {
                    onClose?.();
                    stopSpeech();
                }}
            >
                停止听书
            </Button>
            <Button
                variant="text"
                color="inherit"
                sx={{minHeight: 44}}
                onClick={() => {
                    onClose?.();
                    revealSpeechText();
                }}
            >
                查看原文
            </Button>
            <Button variant="contained" sx={{minHeight: 44}} onClick={onClose}>完成</Button>
        </>
    );

    return (
        <Modal open={open} title="听书设置" width={460} onClose={onClose} footer={footer}
               maskClassName="speech-settings-mask">
            <div className="speech-settings">
                <div className="speech-settings-head">
                    <div className={`speech-settings-cover${speech.coverUrl ? ' has-cover' : ''}`}>
                        {speech.coverUrl ? (
                            <img src={speech.coverUrl} alt="" draggable={false}/>
                        ) : (
                            String(speech.book?.title || '听').trim().slice(0, 1) || '听'
                        )}
                    </div>
                    <div className="speech-settings-meta">
                        <div className="speech-settings-title">{speech.book?.title || '听书'}</div>
                        <div className="speech-settings-sub">{statusText(speech)}</div>
                    </div>
                </div>

                <section className="speech-settings-section">
                    <div className="speech-settings-section-head">
                        <h3>音色</h3>
                        <span className="speech-settings-current">{formatSpeechVoice(selectedVoice)}</span>
                    </div>
                    <div className="speech-settings-grid" role="radiogroup" aria-label="选择音色">
                        {SPEECH_VOICES.map((item) => {
                            const active = selectedVoice === item.value;
                            return (
                                <button
                                    key={item.value}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    className={`speech-settings-choice${active ? ' is-active' : ''}`}
                                    onClick={() => {
                                        if (!active) void changeSpeechVoice(item.value);
                                    }}
                                    disabled={active}
                                >
                                    <span>{item.label}</span>
                                </button>
                            );
                        })}
                    </div>
                    <p className="speech-settings-hint">
                        8 个中文音色共用同一份离线模型，切换后立即从当前句继续朗读，并会记住选择。
                        {activeVoice?.hint ? `当前：${activeVoice.hint}。` : ''}
                    </p>
                </section>

                <section className="speech-settings-section">
                    <div className="speech-settings-section-head">
                        <h3>音量</h3>
                        <span className="speech-settings-current">{formatSpeechVolume(speech.volume)}</span>
                    </div>
                    <div className="speech-settings-grid is-compact" role="radiogroup" aria-label="选择音量">
                        {SPEECH_VOLUMES.map((item) => {
                            const active = Math.abs(Number(speech.volume) - item.value) < 0.001;
                            return (
                                <button
                                    key={item.value}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    className={`speech-settings-choice${active ? ' is-active' : ''}`}
                                    onClick={() => {
                                        if (!active) setSpeechVolume(item.value);
                                    }}
                                    disabled={active}
                                >
                                    <span>{item.label}</span>
                                    <small>{item.hint}</small>
                                </button>
                            );
                        })}
                    </div>
                    <p className="speech-settings-hint">音量增强基于系统响度增强，适合嘈杂环境，不会重新合成音频。</p>
                </section>

                <section className="speech-settings-section">
                    <div className="speech-settings-section-head">
                        <h3>定时关闭</h3>
                        <span className="speech-settings-current speech-settings-timer">{timerText}</span>
                    </div>
                    <div className="speech-settings-grid is-compact" role="radiogroup" aria-label="定时关闭时长">
                        {SPEECH_SLEEP_OPTIONS.map((item) => {
                            const active = Number(speech.sleepMinutes) === item.value;
                            return (
                                <button
                                    key={item.value}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    className={`speech-settings-choice${active ? ' is-active' : ''}`}
                                    onClick={() => {
                                        if (!active) setSpeechSleepTimer(item.value);
                                    }}
                                    disabled={active}
                                >
                                    <span>{item.value > 0 ? `${item.label}` : item.label}</span>
                                </button>
                            );
                        })}
                    </div>
                    <p className="speech-settings-hint">
                        {timerActive
                            ? `将在 ${formatSleepRemaining(speech.sleepRemainingMs)} 后自动停止朗读，后台或锁屏时仍然有效。`
                            : '到点后自动停止朗读，不影响已保存的阅读进度。'}
                    </p>
                </section>
            </div>
        </Modal>
    );
}
