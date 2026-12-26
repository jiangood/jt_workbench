import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {Modal} from './Modal.jsx';

const DEFAULT_FORM = {
    voiceId: 'Weiguo',
    voiceLabel: 'CN 说书',
    speed: 1.0,
    audioFormat: 'wav',
    resume: true,
    upload: true,
};

const FALLBACK_VOICES = [
    {id: 'Junhao', label: 'CN 欢迎关注模思智能', group: '中文男声'},
    {id: 'Zhiming', label: 'CN 京味胡同闲聊', group: '中文男声'},
    {id: 'Weiguo', label: 'CN 说书', group: '中文男声'},
    {id: 'Xiaoyu', label: 'CN 明星', group: '中文女声'},
    {id: 'Yuewen', label: 'CN 机车', group: '中文女声'},
    {id: 'Lingyu', label: 'CN 深夜电台', group: '中文女声'},
    {id: 'Trump', label: 'EN Trump', group: '英文男声'},
    {id: 'Ava', label: 'EN The Bitter Lesson', group: '英文女声'},
    {id: 'Bella', label: 'EN A Gentle Reminder', group: '英文女声'},
    {id: 'Adam', label: 'EN English News', group: '英文男声'},
    {id: 'Nathan', label: 'EN The Quiet Motion of the World', group: '英文男声'},
    {id: 'Soyo', label: 'JP Soyo', group: '日文女声'},
    {id: 'Saki', label: 'JP Saki', group: '日文女声'},
    {id: 'Mortis', label: 'JP Mortis', group: '日文女声'},
    {id: 'Umiri', label: 'JP Umiri', group: '日文女声'},
    {id: 'Mei', label: 'JP Togawa', group: '日文女声'},
    {id: 'Anon', label: 'JP Anon', group: '日文女声'},
    {id: 'Arisa', label: 'JP Arisa', group: '日文女声'},
];

const SPEED_OPTIONS = [0.8, 0.9, 1.0, 1.1, 1.2, 1.5, 2.0];

const PHASE_LABELS = {
    idle: '空闲',
    starting: '准备中',
    preparing: '准备书籍',
    model: '准备离线模型',
    ready: '模型就绪',
    parse: '解析书籍',
    chapter: '合成章节',
    synth: '合成语音',
    reuse: '复用已完成章节',
    upload: '上传百度网盘',
    generated: '已生成到本地',
    done: '已完成',
    error: '失败',
    cancelled: '已取消',
};

function mergeConfig(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
        ...DEFAULT_FORM,
        voiceId: typeof source.voiceId === 'string' && source.voiceId ? source.voiceId : DEFAULT_FORM.voiceId,
        voiceLabel: typeof source.voiceLabel === 'string' ? source.voiceLabel : DEFAULT_FORM.voiceLabel,
        speed: Number.isFinite(Number(source.speed)) && Number(source.speed) > 0
            ? Number(source.speed)
            : DEFAULT_FORM.speed,
        audioFormat: source.audioFormat === 'mp3' ? 'mp3' : 'wav',
        resume: source.resume !== false,
        upload: source.upload !== false,
    };
}

function phaseLabel(phase, kind) {
    if (kind === 'runtime') {
        if (phase === 'model') return '下载/校验离线模型';
        if (phase === 'ready' || phase === 'done') return '模型就绪';
    }
    return PHASE_LABELS[phase] || phase || '';
}

function groupVoices(voices) {
    const groups = [];
    const index = new Map();
    for (const voice of voices) {
        const key = voice.group || '其他';
        if (!index.has(key)) {
            index.set(key, groups.length);
            groups.push({group: key, items: []});
        }
        groups[index.get(key)].items.push(voice);
    }
    return groups;
}

export default function MossAudioModal({open, books = [], initialBookId = '', onClose, onPlayCloud, onOpenTasks}) {
    const [form, setForm] = useState(DEFAULT_FORM);
    const [bookId, setBookId] = useState(initialBookId || '');
    const [status, setStatus] = useState(null);
    const [statusLoading, setStatusLoading] = useState(false);
    const [task, setTask] = useState(null);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [starting, setStarting] = useState(false);
    const logRef = useRef(null);
    const aliveRef = useRef(true);
    const prevActiveRef = useRef(false);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    const refreshStatus = useCallback(async (applyConfig = false) => {
        setStatusLoading(true);
        try {
            const data = await api.mossStatus();
            if (!aliveRef.current) return;
            setStatus(data);
            if (applyConfig && data?.config) {
                setForm(mergeConfig(data.config));
            }
            if (data?.task && (data.task.taskId || 0) > 0) {
                setTask(data.task);
            }
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setStatusLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!open) return undefined;
        setError('');
        setNotice('');
        setStarting(false);
        setTask(null);
        setBookId((current) => {
            if (initialBookId && books.some((item) => item.id === initialBookId)) return initialBookId;
            if (current && books.some((item) => item.id === current)) return current;
            return books[0]?.id || '';
        });
        void refreshStatus(true);
        api.mossTaskStatus().then((snapshot) => {
            if (aliveRef.current && snapshot && (snapshot.taskId || 0) > 0) setTask(snapshot);
        }).catch(() => {});
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('moss-task-progress', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (payload && typeof payload === 'object') {
                    setTask(payload);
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
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, initialBookId]);

    useEffect(() => {
        if (!open) return;
        if (bookId && books.some((item) => item.id === bookId)) return;
        const nextId = initialBookId && books.some((item) => item.id === initialBookId)
            ? initialBookId
            : (books[0]?.id || '');
        if (nextId) setBookId(nextId);
    }, [open, books, initialBookId, bookId]);

    useEffect(() => {
        if (!open) return;
        const active = !!task?.active;
        const wasActive = prevActiveRef.current;
        prevActiveRef.current = active;
        if (wasActive && !active) {
            void refreshStatus(false);
        }
    }, [task?.active, open, refreshStatus]);

    useEffect(() => {
        const el = logRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [task?.logs]);

    const update = useCallback((patch) => {
        setForm((prev) => ({...prev, ...patch}));
    }, []);

    const selectedBook = useMemo(
        () => books.find((item) => item.id === bookId) || null,
        [books, bookId],
    );
    const voices = useMemo(() => {
        const raw = status?.voices;
        return Array.isArray(raw) && raw.length ? raw : FALLBACK_VOICES;
    }, [status]);
    const voiceGroups = useMemo(() => groupVoices(voices), [voices]);
    const model = status?.model || null;
    const runtime = status?.runtime || null;
    const platformSupported = status ? status.platformSupported !== false : true;
    const modelReady = !!model?.installed;
    const runtimeReady = !!runtime?.available;
    const ready = platformSupported && modelReady && runtimeReady;
    const taskActive = !!task?.active;
    const taskVisible = !!task && ((task.taskId || 0) > 0 || taskActive || task.phase !== 'idle');
    const percent = Number.isFinite(Number(task?.percent)) ? Math.max(0, Math.min(100, Number(task.percent))) : null;
    const result = task?.result || null;
    const resultBook = result?.bookId ? books.find((item) => item.id === result.bookId) : null;
    const installing = taskActive && task?.kind === 'runtime';
    const speedValue = Number(form.speed || 1);
    const needsFfmpeg = form.audioFormat === 'mp3' || Math.abs(speedValue - 1.0) > 1e-3;

    const chooseVoice = (voiceId) => {
        const voice = voices.find((item) => item.id === voiceId);
        setForm((prev) => ({
            ...prev,
            voiceId,
            voiceLabel: voice?.label || prev.voiceLabel,
        }));
    };

    const installModels = async () => {
        if (taskActive || starting) return;
        setError('');
        setNotice('');
        setStarting(true);
        try {
            const saved = await api.mossConfigSave(mergeConfig(form));
            if (!aliveRef.current) return;
            setForm(mergeConfig(saved));
            const snapshot = await api.mossInstallRuntime();
            if (!aliveRef.current) return;
            setTask(snapshot);
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setStarting(false);
        }
    };

    const startGenerate = async () => {
        if (taskActive || starting) return;
        if (!selectedBook) {
            setError('请先选择一本书');
            return;
        }
        setError('');
        setNotice('');
        setStarting(true);
        try {
            const saved = await api.mossConfigSave(mergeConfig(form));
            if (!aliveRef.current) return;
            const config = mergeConfig(saved);
            setForm(config);
            await api.taskManagerCreate({
                kind: 'moss_audio',
                title: selectedBook.title || '',
                payload: {
                    ...config,
                    bookId: selectedBook.id,
                    path: selectedBook.path,
                    version: selectedBook.version,
                    title: selectedBook.title || '',
                    format: selectedBook.format || 'epub',
                },
            });
            if (!aliveRef.current) return;
            if (onOpenTasks) {
                onOpenTasks();
            } else {
                setNotice('已添加到「任务」页后台队列，可在任务页查看进度、日志与继续任务');
            }
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setStarting(false);
        }
    };

    const cancelTask = async () => {
        try {
            const snapshot = await api.mossCancel();
            if (aliveRef.current && snapshot) setTask(snapshot);
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        }
    };

    const playCloud = () => {
        const target = resultBook || selectedBook;
        if (!target) return;
        onPlayCloud?.(target);
    };

    if (!open) return null;

    return (
        <Modal
            open={open}
            title="MOSS 离线听书音频（ONNX）"
            onClose={taskActive ? undefined : onClose}
            width={760}
            maskClassName="moss-modal-mask"
            footer={(
                <>
                    {taskActive ? (
                        <button className="btn danger-ghost" onClick={cancelTask}>取消任务</button>
                    ) : null}
                    <button className="btn" onClick={onClose} disabled={starting}>{taskActive ? '后台运行并关闭' : '关闭'}</button>
                    <button
                        className="btn primary"
                        onClick={startGenerate}
                        disabled={taskActive || starting || statusLoading || !status || !selectedBook || !platformSupported}
                    >
                        {starting ? '准备中…' : (taskActive ? phaseLabel(task.phase, task.kind) : (form.upload === false ? '生成到本地' : '生成并上传'))}
                    </button>
                </>
            )}
        >
            <div className="moss-modal">
                {!platformSupported ? (
                    <div className="banner warn">MOSS 离线生成仅支持 Windows 客户端；Android 请直接使用系统语音或已上传的云端音频。</div>
                ) : null}

                <section className="moss-section">
                    <div className="moss-section-head">
                        <h3>选择书籍</h3>
                        <span className="muted small">生成后自动上传到百度网盘云端听书目录，客户端听书时优先播放 MOSS 音频</span>
                    </div>
                    <div className="moss-row">
                        <select
                            className="select moss-grow"
                            value={bookId}
                            onChange={(e) => setBookId(e.target.value)}
                            disabled={taskActive}
                            aria-label="选择要生成 MOSS 音频的书籍"
                        >
                            {!selectedBook ? <option value="">请选择书籍</option> : null}
                            {books.map((book) => (
                                <option key={book.id} value={book.id}>
                                    {book.title || '未命名书籍'}（{String(book.format || 'epub').toUpperCase()}）
                                </option>
                            ))}
                        </select>
                    </div>
                    {selectedBook ? (
                        <p className="field-hint">
                            输出目录：<code>.db/书籍/audio/{String(selectedBook.path || '').split('/').pop() || selectedBook.title}</code>
                            {Number(selectedBook.size) > 0 ? ` · 书籍 ${formatBytes(Number(selectedBook.size))}` : ''}
                        </p>
                    ) : null}
                </section>

                <section className="moss-section">
                    <div className="moss-section-head">
                        <h3>生成设置</h3>
                        <button className="link-btn" type="button" onClick={() => void refreshStatus(false)} disabled={statusLoading || taskActive}>
                            {statusLoading ? '检测中…' : '重新检测模型'}
                        </button>
                    </div>

                    <div className="moss-form-grid">
                        <label>
                            <span>内置音色（18 个）</span>
                            <select
                                className="select"
                                value={form.voiceId}
                                onChange={(e) => chooseVoice(e.target.value)}
                                disabled={taskActive}
                            >
                                {voiceGroups.map(({group, items}) => (
                                    <optgroup key={group} label={group}>
                                        {items.map((voice) => (
                                            <option key={voice.id} value={voice.id}>{voice.label}</option>
                                        ))}
                                    </optgroup>
                                ))}
                            </select>
                        </label>
                        <label>
                            <span>语速</span>
                            <select
                                className="select"
                                value={String(speedValue)}
                                onChange={(e) => update({speed: Number(e.target.value)})}
                                disabled={taskActive}
                            >
                                {SPEED_OPTIONS.map((value) => (
                                    <option key={value} value={String(value)}>{value}x</option>
                                ))}
                                {!SPEED_OPTIONS.includes(speedValue) ? (
                                    <option value={String(speedValue)}>{speedValue}x</option>
                                ) : null}
                            </select>
                        </label>
                        <label>
                            <span>音频格式</span>
                            <select
                                className="select"
                                value={form.audioFormat}
                                onChange={(e) => update({audioFormat: e.target.value})}
                                disabled={taskActive}
                            >
                                <option value="wav">WAV（推荐，无需外部工具）</option>
                                <option value="mp3">MP3（需要本机 ffmpeg）</option>
                            </select>
                        </label>
                        <label>
                            <span>音色说明</span>
                            <input
                                className="input"
                                value={form.voiceLabel}
                                readOnly
                                tabIndex={-1}
                                aria-label="当前音色说明"
                            />
                        </label>
                    </div>

                    <div className="moss-checks">
                        <label className="moss-check">
                            <input
                                type="checkbox"
                                checked={form.resume !== false}
                                onChange={(e) => update({resume: e.target.checked})}
                                disabled={taskActive}
                            />
                            <span>断点续生成（复用校验一致的章节）</span>
                        </label>
                        <label className="moss-check">
                            <input
                                type="checkbox"
                                checked={form.upload !== false}
                                onChange={(e) => update({upload: e.target.checked})}
                                disabled={taskActive}
                            />
                            <span>生成后自动上传到百度网盘</span>
                        </label>
                    </div>

                    <p className="field-hint">
                        纯 Rust ONNX Runtime 推理，无需 Python / PyTorch / CUDA；首次使用仅下载约 {model ? formatBytes(Number(model.totalBytes)) : '175 MB'} 的 INT8 模型并校验 SHA-256，之后可完全离线生成。
                        {needsFfmpeg ? ' 当前选择的 MP3 或非 1.0x 语速需要本机 PATH 中有 ffmpeg。' : ''}
                        点击开始后会在「任务」页创建后台任务，可查看进度、日志，失败/取消/退出后可继续任务。
                    </p>
                </section>

                <section className="moss-section">
                    <div className="moss-section-head">
                        <h3>离线模型与运行库</h3>
                        <span className={`moss-badge${ready ? ' is-ready' : (model || runtime) ? ' is-warn' : ''}`}>
                            {statusLoading ? '检测中…' : (ready ? '已就绪，可离线生成' : (modelReady && !runtimeReady ? '缺少 ONNX Runtime' : '尚未下载模型'))}
                        </span>
                    </div>
                    {model || runtime ? (
                        <>
                            <div className="moss-env-grid">
                                <div>
                                    <span className="moss-env-label">语音模型</span>
                                    <strong>MOSS-TTS-Nano-100M INT8 ONNX</strong>
                                </div>
                                <div>
                                    <span className="moss-env-label">模型文件</span>
                                    <strong className={modelReady ? 'moss-ok-text' : 'moss-warn-text'}>
                                        {model ? `${Number(model.presentFiles || 0)}/${Number(model.totalFiles || 0)} · ${formatBytes(Number(model.presentBytes || 0))}/${formatBytes(Number(model.totalBytes || 0))}` : '未知'}
                                    </strong>
                                </div>
                                <div>
                                    <span className="moss-env-label">ONNX Runtime</span>
                                    <strong className={runtimeReady ? 'moss-ok-text' : 'moss-warn-text'}>
                                        {runtimeReady ? 'onnxruntime.dll 已就绪' : '缺少 onnxruntime.dll'}
                                    </strong>
                                </div>
                            </div>
                            {model?.message ? <p className="field-hint">{model.message}</p> : null}
                            {model?.dir ? <p className="field-hint">模型目录：<code>{model.dir}</code></p> : null}
                            {runtime && !runtimeReady && runtime.message ? <p className="field-hint warn">{runtime.message}</p> : null}
                            <div className="moss-env-actions">
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={installModels}
                                    disabled={taskActive || starting || statusLoading || !status}
                                >
                                    {installing
                                        ? '正在下载/校验模型…'
                                        : (ready ? '重新校验离线模型' : '下载 / 补齐离线模型')}
                                </button>
                                <span className="field-hint">
                                    {ready
                                        ? '模型与运行库均已通过校验，可直接离线合成。'
                                        : '也可以直接点击“生成并上传”，开始时会自动下载缺失模型。'}
                                </span>
                            </div>
                        </>
                    ) : (
                        <p className="field-hint">{statusLoading ? '正在检测离线模型…' : '尚未检测离线模型'}</p>
                    )}
                </section>

                {error ? <div className="banner error" role="alert">{error}</div> : null}
                {notice ? <div className="banner info">{notice}</div> : null}

                {taskVisible ? (
                    <section className="moss-section moss-task-section">
                        <div className="moss-section-head">
                            <h3>{task.kind === 'runtime' ? '离线模型准备' : 'MOSS 音频生成'}</h3>
                            <span className="muted small">{phaseLabel(task.phase, task.kind)}</span>
                        </div>
                        <div className="moss-progress-row">
                            <div className={`moss-progress-bar${task.active && percent == null ? ' is-indeterminate' : ''}`}>
                                <div style={{width: `${percent ?? (task.active ? 40 : 0)}%`}}/>
                            </div>
                            <span className="moss-progress-text">{percent != null ? `${Math.round(percent)}%` : (task.active ? '进行中' : '')}</span>
                        </div>
                        <div className="moss-task-message" role="status">
                            {task.message || phaseLabel(task.phase, task.kind)}
                        </div>
                        {task.error ? <div className="banner error">{task.error}</div> : null}
                        {task.phase === 'done' && task.kind !== 'runtime' && result ? (
                            <div className="moss-result">
                                <div>
                                    <strong>{result.uploaded === false ? 'MOSS 音频已生成到本地' : 'MOSS 音频已上传'}</strong>
                                    <p className="field-hint">
                                        {result.uploaded === false ? (result.localDir || '') : (result.remoteDir || '')}
                                        {result.files ? ` · ${result.files} 个文件` : ''}
                                        {result.bytes ? ` · ${formatBytes(Number(result.bytes))}` : ''}
                                        {result.voiceLabel ? ` · ${result.voiceLabel}` : ''}
                                        {result.model ? ` · ${result.model}` : ''}
                                    </p>
                                </div>
                                {result.uploaded === false ? null : (
                                    <button type="button" className="btn primary" onClick={playCloud} disabled={!resultBook && !selectedBook}>
                                        播放云端音频
                                    </button>
                                )}
                            </div>
                        ) : null}
                        {Array.isArray(task.logs) && task.logs.length ? (
                            <details className="moss-logs-details" open={!!task.active}>
                                <summary>运行日志（{task.logs.length}）</summary>
                                <pre ref={logRef} className="moss-logs">{task.logs.join('\n')}</pre>
                            </details>
                        ) : null}
                    </section>
                ) : null}
            </div>
        </Modal>
    );
}
