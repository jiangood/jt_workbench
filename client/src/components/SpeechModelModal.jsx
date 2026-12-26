import React, {useCallback, useEffect, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import LinearProgress from '@mui/material/LinearProgress';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {
    DEFAULT_SPEECH_VOICE,
    SPEECH_VOICES,
    listenSpeechModelEvent,
    normalizeSpeechModelStatus,
} from '../speech.js';
import {Modal} from './Modal.jsx';

const EMPTY_MODEL = normalizeSpeechModelStatus(null);

/**
 * 离线语音模型下载界面：展示模型体积/进度/当前文件，支持断点续传、取消与失败重试。
 * 模型不随 APK 打包，Kokoro v1.1（sherpa-onnx）约 370MB，8 个中文音色共用同一份模型包，首次使用时按需下载；
 * 关闭窗口不会中断下载，Android 由前台下载服务继续执行，Windows 在后台线程继续下载。
 */
export function SpeechModelModal({
    open,
    intent = 'start',
    notice = '',
    voice = DEFAULT_SPEECH_VOICE,
    onVoiceChange,
    onClose,
    onReady,
}) {
    const [model, setModel] = useState(null);
    const [loading, setLoading] = useState(false);
    const [actionBusy, setActionBusy] = useState(false);
    const [actionError, setActionError] = useState('');
    const [sessionNotice, setSessionNotice] = useState('');
    const [cancelling, setCancelling] = useState(false);
    const eventVersionRef = useRef(0);
    const selectedVoice = Number(voice);

    const fetchStatus = useCallback(async () => {
        const version = eventVersionRef.current;
        setLoading(true);
        try {
            const raw = await api.ttsModelStatus(selectedVoice);
            if (version !== eventVersionRef.current) return;
            setModel(normalizeSpeechModelStatus(raw));
        } catch (err) {
            if (version === eventVersionRef.current) {
                setActionError(`读取模型状态失败：${errorText(err)}`);
            }
        } finally {
            if (version === eventVersionRef.current) setLoading(false);
        }
    }, [selectedVoice]);

    useEffect(() => {
        if (open) return;
        setModel(null);
        setLoading(false);
        setActionBusy(false);
        setActionError('');
        setSessionNotice('');
        setCancelling(false);
    }, [open]);

    useEffect(() => {
        if (!open) return undefined;
        eventVersionRef.current += 1;
        setModel(null);
        setActionError('');
        setCancelling(false);
        setActionBusy(false);
        setSessionNotice(notice || '');
        void fetchStatus();
        const dispose = listenSpeechModelEvent((payload) => {
            const next = normalizeSpeechModelStatus(payload);
            if (next.sid >= 0 && next.sid !== selectedVoice) return;
            eventVersionRef.current += 1;
            setModel(next);
            setLoading(false);
            setActionBusy(false);
            if (next.status !== 'queued' && next.status !== 'downloading') {
                setCancelling(false);
            }
        });
        return dispose;
    }, [open, notice, selectedVoice, fetchStatus]);

    useEffect(() => {
        if (!open) return undefined;
        const onVisible = () => {
            if (document.visibilityState === 'visible') void fetchStatus();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [open, fetchStatus]);

    const startDownload = useCallback(async () => {
        if (actionBusy) return;
        setActionBusy(true);
        setActionError('');
        setSessionNotice('');
        try {
            const raw = await api.ttsDownloadModel(selectedVoice);
            const next = normalizeSpeechModelStatus(raw);
            setModel((prev) => {
                if (prev
                    && (prev.status === 'downloading' || prev.status === 'installed')
                    && (next.status === 'queued' || next.status === 'downloading' || next.status === 'installed')) {
                    return prev;
                }
                return next;
            });
            setLoading(false);
        } catch (err) {
            setActionError(errorText(err) || '无法开始下载离线语音模型');
        } finally {
            setActionBusy(false);
        }
    }, [actionBusy, selectedVoice]);

    const cancelDownload = useCallback(async () => {
        if (actionBusy || cancelling) return;
        setCancelling(true);
        setActionError('');
        try {
            const raw = await api.ttsCancelModelDownload(selectedVoice);
            const next = normalizeSpeechModelStatus(raw);
            if (next.status !== 'downloading' && next.status !== 'queued') {
                eventVersionRef.current += 1;
                setModel(next);
                setCancelling(false);
            }
        } catch (err) {
            setCancelling(false);
            setActionError(`取消下载失败：${errorText(err)}`);
        }
    }, [actionBusy, cancelling, selectedVoice]);

    if (!open) return null;

    const state = model || EMPTY_MODEL;
    const status = state.status;
    const installed = status === 'installed';
    const unsupported = status === 'unsupported';
    const activeDownload = status === 'queued' || status === 'downloading';
    const failed = status === 'failed';
    const percent = Math.max(0, Math.min(100, Number(state.percent) || 0));
    const received = Math.max(0, Number(state.received) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    const partial = (status === 'partial' || status === 'cancelled') && received > 0;
    const fileLabel = state.fileName
        ? `${state.fileName}${state.fileIndex >= 0 && state.fileCount > 0 ? `（${state.fileIndex + 1}/${state.fileCount}）` : ''}`
        : '';
    const errorMessage = actionError || (failed ? (state.error || '网络异常或下载服务器不可用') : '');
    const sizeLabel = state.sizeLabel || '约 370MB';

    const progressBar = (value) => (
        <LinearProgress
            variant="determinate"
            value={Math.max(0, Math.min(100, Number(value) || 0))}
            className="speech-model-progress"
            aria-label="离线语音模型下载进度"
        />
    );

    const footer = (() => {
        if (unsupported) {
            return <Button variant="text" color="inherit" sx={{minHeight: 44}} onClick={onClose}>关闭</Button>;
        }
        if (installed) {
            if (intent === 'start') {
                return (
                    <>
                        <Button variant="text" color="inherit" sx={{minHeight: 44}} onClick={onClose}>稍后再说</Button>
                        <Button variant="contained" sx={{minHeight: 44}} onClick={onReady}>开始听书</Button>
                    </>
                );
            }
            return <Button variant="contained" sx={{minHeight: 44}} onClick={onReady}>完成</Button>;
        }
        if (activeDownload) {
            return (
                <>
                    <Button
                        variant="text"
                        color="inherit"
                        sx={{minHeight: 44}}
                        onClick={cancelDownload}
                        disabled={cancelling || actionBusy}
                    >
                        {cancelling ? '正在取消…' : '取消下载'}
                    </Button>
                    <Button variant="contained" sx={{minHeight: 44}} onClick={onClose}>后台下载</Button>
                </>
            );
        }
        const label = actionBusy
            ? '正在启动…'
            : partial
                ? '继续下载'
                : failed
                    ? '重试下载'
                    : '开始下载';
        return (
            <>
                <Button
                    variant="text"
                    color="inherit"
                    sx={{minHeight: 44}}
                    onClick={onClose}
                    disabled={actionBusy}
                >
                    暂不下载
                </Button>
                <Button
                    variant="contained"
                    sx={{minHeight: 44}}
                    onClick={startDownload}
                    disabled={actionBusy || loading}
                >
                    {label}
                </Button>
            </>
        );
    })();

    return (
        <Modal open={open} title="离线语音模型" width={480} onClose={onClose} footer={footer}
               maskClassName="speech-model-mask">
            <div className="speech-model">
                <div className="speech-model-hero">
                    <span className="speech-model-badge">端侧离线语音</span>
                    <p className="speech-model-desc">
                        Kokoro v1.1 端侧神经语音（sherpa-onnx，ONNX Runtime CPU 推理），内置 8 个中文参考音色。
                        所有音色共用同一份模型，下载一次即可离线朗读整本书，不依赖系统 TTS，也不占用百度网盘空间。
                    </p>
                    <div className="speech-model-meta">
                        <span>模型大小 {sizeLabel}</span>
                        <span>8 个中文音色</span>
                        <span>支持断点续传</span>
                    </div>
                </div>

                {SPEECH_VOICES.length > 1 ? (
                    <div className="speech-model-voices" role="radiogroup" aria-label="选择音色">
                        {SPEECH_VOICES.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                role="radio"
                                aria-checked={selectedVoice === item.value}
                                className={`speech-model-voice${selectedVoice === item.value ? ' is-active' : ''}`}
                                onClick={() => onVoiceChange?.(item.value)}
                                disabled={selectedVoice === item.value}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                ) : null}

                {sessionNotice && !installed ? (
                    <div className="speech-model-notice" role="status">{sessionNotice}</div>
                ) : null}

                {model == null ? (
                    <div className="speech-model-box speech-model-loading">
                        {loading ? (
                            <>
                                <CircularProgress size={16} thickness={5} aria-hidden="true"/>
                                <span>正在检查模型状态…</span>
                            </>
                        ) : (
                            <span>暂时无法读取模型状态，可直接点击下方按钮尝试下载。</span>
                        )}
                    </div>
                ) : unsupported ? (
                    <div className="speech-model-box is-warn">
                        <div className="speech-model-state">当前设备不支持离线语音朗读</div>
                        <div className="field-hint">离线语音库仅提供 arm64-v8a 版本。</div>
                    </div>
                ) : installed ? (
                    <div className="speech-model-box is-success">
                        <div className="speech-model-state">离线语音模型已就绪</div>
                        <div className="field-hint">
                            已下载并通过文件校验，所有音色均可使用；Android 锁屏或切到后台会继续朗读。
                        </div>
                    </div>
                ) : activeDownload ? (
                    <div className="speech-model-box">
                        <div className="speech-model-row">
                            <span className="speech-model-state">
                                {cancelling
                                    ? '正在取消下载…'
                                    : status === 'queued'
                                        ? '等待开始下载…'
                                        : '正在下载离线语音模型'}
                            </span>
                            <strong>{percent}%</strong>
                        </div>
                        {progressBar(percent)}
                        <div className="speech-model-row speech-model-sub">
                            <span>{total > 0 ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received)}</span>
                            {fileLabel ? <span className="speech-model-file">{fileLabel}</span> : null}
                        </div>
                        <div className="field-hint">
                            下载期间可关闭此窗口，后台会继续下载；下次打开会自动接着下载。
                        </div>
                    </div>
                ) : failed ? (
                    <div className="speech-model-box is-error">
                        <div className="speech-model-row">
                            <span className="speech-model-state">离线语音模型下载失败</span>
                            {percent > 0 ? <strong>{percent}%</strong> : null}
                        </div>
                        {percent > 0 ? progressBar(percent) : null}
                        {percent > 0 ? (
                            <div className="speech-model-row speech-model-sub">
                                <span>{formatBytes(received)} / {formatBytes(total)}</span>
                                {fileLabel ? <span className="speech-model-file">{fileLabel}</span> : null}
                            </div>
                        ) : null}
                        <div className="speech-model-error">{errorMessage}</div>
                        <div className="field-hint">
                            已下载的部分会保留，重试将从断点继续，并自动在 GitHub 与镜像源之间重试。
                        </div>
                    </div>
                ) : (
                    <div className="speech-model-box">
                        <div className="speech-model-row">
                            <span className="speech-model-state">
                                {partial ? '已下载部分离线语音模型' : '尚未下载离线语音模型'}
                            </span>
                            {partial && percent > 0 ? <strong>{percent}%</strong> : null}
                        </div>
                        {partial && percent > 0 ? progressBar(percent) : null}
                        {partial && percent > 0 ? (
                            <div className="speech-model-row speech-model-sub">
                                <span>{formatBytes(received)} / {formatBytes(total)}</span>
                            </div>
                        ) : null}
                        <div className="field-hint">
                            首次听书需下载 {sizeLabel} 模型到本机应用目录，建议在 Wi-Fi 环境下进行；
                            下载完成后会逐个文件校验，后续离线可用。
                        </div>
                    </div>
                )}

                {actionError && !failed ? <div className="speech-model-error">{actionError}</div> : null}

                <p className="field-hint speech-model-tip">
                    模型文件保存在应用私有目录，所有音色共用同一份模型；下载服务会自动尝试多个镜像，网络中断后重新点击即可续传。
                </p>
            </div>
        </Modal>
    );
}
