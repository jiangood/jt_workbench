import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {Modal} from './Modal.jsx';

export const MOSS_MODEL_PRESETS = [
    {
        value: 'OpenMOSS-Team/MOSS-TTS-Local-Transformer',
        label: 'MOSS-TTS Local 1.7B（4GB+ 显存推荐，默认 4bit）',
    },
    {
        value: 'OpenMOSS-Team/MOSS-TTS-Local-Transformer-v1.5',
        label: 'MOSS-TTS Local-v1.5 4B（6GB+ 显存，建议 4bit）',
    },
    {
        value: 'OpenMOSS-Team/MOSS-TTS',
        label: 'MOSS-TTS 8B（8GB+ 显存 / 4bit + offload）',
    },
];
const CUSTOM_MODEL = '__custom__';
const DEFAULT_FORM = {
    model: 'OpenMOSS-Team/MOSS-TTS-Local-Transformer',
    referenceAudio: '',
    voiceId: '',
    voiceLabel: 'MOSS 本地音色',
    speed: 1.0,
    audioFormat: 'wav',
    device: 'auto',
    dtype: 'auto',
    loadIn4Bit: true,
    offload: true,
    resume: true,
    upload: true,
    maxChars: 80,
    seed: 2026,
    apiUrl: '',
    apiVoice: '',
    apiKey: '',
    hfEndpoint: 'https://hf-mirror.com',
    pipIndex: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    torchIndex: '',
    pythonPath: '',
};

const PHASE_LABELS = {
    idle: '空闲',
    starting: '准备中',
    preparing: '准备书籍',
    python: 'Python 环境',
    check: '检查依赖',
    install: '安装依赖',
    model: '加载 MOSS 模型',
    parse: '解析书籍',
    chapter: '合成章节',
    synth: '合成语音',
    reuse: '复用已完成章节',
    generated: '准备上传',
    upload: '上传百度网盘',
    done: '已完成',
    error: '失败',
    cancelled: '已取消',
};

function mergeConfig(raw) {
    return {...DEFAULT_FORM, ...(raw && typeof raw === 'object' ? raw : {})};
}

function phaseLabel(phase, kind) {
    if (kind === 'runtime' && (phase === 'python' || phase === 'check' || phase === 'install' || phase === 'ready')) {
        return phase === 'install' ? '安装运行环境' : phase === 'python' ? '准备 Python' : phase === 'ready' ? '环境就绪' : '检查环境';
    }
    return PHASE_LABELS[phase] || phase || '';
}

function runtimeTitle(runtime) {
    if (!runtime) return '尚未检测';
    if (runtime.ready) return 'MOSS 运行环境已就绪';
    if (runtime.installed) return 'MOSS 运行环境待补齐依赖';
    return '尚未准备 MOSS 运行环境';
}

export default function MossAudioModal({open, books = [], initialBookId = '', onClose, onPlayCloud}) {
    const [form, setForm] = useState(DEFAULT_FORM);
    const [bookId, setBookId] = useState(initialBookId || '');
    const [status, setStatus] = useState(null);
    const [statusLoading, setStatusLoading] = useState(false);
    const [task, setTask] = useState(null);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [starting, setStarting] = useState(false);
    const [showAdvanced, setShowAdvanced] = useState(false);
    const [picking, setPicking] = useState(false);
    const logRef = useRef(null);
    const aliveRef = useRef(true);
    const prevActiveRef = useRef(false);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    const refreshRuntime = useCallback(async (applyConfig = false) => {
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
        setShowAdvanced(false);
        setPicking(false);
        setTask(null);
        setBookId((current) => {
            if (initialBookId && books.some((item) => item.id === initialBookId)) return initialBookId;
            if (current && books.some((item) => item.id === current)) return current;
            return books[0]?.id || '';
        });
        void refreshRuntime(true);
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
            void refreshRuntime(false);
        }
    }, [task?.active, open, refreshRuntime]);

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
    const runtime = status?.runtime || null;
    const platformSupported = status ? status.platformSupported !== false : true;
    const taskActive = !!task?.active;
    const taskVisible = !!task && ((task.taskId || 0) > 0 || taskActive || task.phase !== 'idle');
    const percent = Number.isFinite(Number(task?.percent)) ? Math.max(0, Math.min(100, Number(task.percent))) : null;
    const modelIsPreset = MOSS_MODEL_PRESETS.some((item) => item.value === form.model);
    const modelSelectValue = modelIsPreset ? form.model : CUSTOM_MODEL;
    const gpu = runtime?.gpu || null;
    const probe = runtime?.probe || null;
    const missing = Array.isArray(runtime?.missing) ? runtime.missing : [];
    const result = task?.result || null;
    const resultBook = result?.bookId ? books.find((item) => item.id === result.bookId) : null;
    const useApiMode = String(form.apiUrl || '').trim() !== '';
    const ready = !!runtime?.ready;

    const chooseModel = (value) => {
        if (value === CUSTOM_MODEL) {
            setForm((prev) => ({...prev, model: modelIsPreset ? '' : prev.model}));
            return;
        }
        setForm((prev) => ({...prev, model: value, loadIn4Bit: true, offload: true}));
    };

    const pickReferenceAudio = async () => {
        if (picking) return;
        setPicking(true);
        try {
            const [{open: openDialog}] = await Promise.all([import('@tauri-apps/plugin-dialog')]);
            const selected = await openDialog({
                multiple: false,
                directory: false,
                title: '选择参考音色音频（3~10 秒清晰人声）',
                filters: [{name: '音频文件', extensions: ['wav', 'mp3', 'flac', 'm4a', 'ogg']}],
            });
            if (typeof selected === 'string' && selected.trim()) {
                update({referenceAudio: selected});
            }
        } catch (err) {
            setError(`选择参考音频失败：${errorText(err)}`);
        } finally {
            setPicking(false);
        }
    };

    const installRuntime = async () => {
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
        if (!String(form.model || '').trim() && !useApiMode) {
            setError('请填写 MOSS 模型 ID');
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
            const snapshot = await api.mossStartGenerate({
                ...config,
                bookId: selectedBook.id,
                path: selectedBook.path,
                version: selectedBook.version,
                title: selectedBook.title || '',
                format: selectedBook.format || 'epub',
            });
            if (!aliveRef.current) return;
            setTask(snapshot);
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
            title="MOSS 离线听书音频"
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
                        <button className="link-btn" type="button" onClick={() => void refreshRuntime(false)} disabled={statusLoading || taskActive}>
                            {statusLoading ? '检测中…' : '重新检测环境'}
                        </button>
                    </div>

                    <div className="moss-form-grid">
                        <label>
                            <span>MOSS 模型</span>
                            <select
                                className="select"
                                value={modelSelectValue}
                                onChange={(e) => chooseModel(e.target.value)}
                                disabled={taskActive}
                            >
                                {MOSS_MODEL_PRESETS.map((item) => (
                                    <option key={item.value} value={item.value}>{item.label}</option>
                                ))}
                                <option value={CUSTOM_MODEL}>自定义模型 ID…</option>
                            </select>
                            {!modelIsPreset ? (
                                <input
                                    className="input"
                                    value={form.model || ''}
                                    onChange={(e) => update({model: e.target.value})}
                                    placeholder="例如 OpenMOSS-Team/MOSS-TTS-Local-Transformer"
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                            ) : null}
                        </label>
                        <label>
                            <span>语速</span>
                            <select
                                className="select"
                                value={String(form.speed ?? 1)}
                                onChange={(e) => update({speed: Number(e.target.value)})}
                                disabled={taskActive}
                            >
                                {[0.8, 0.9, 1.0, 1.1, 1.2, 1.5, 2.0].map((value) => (
                                    <option key={value} value={String(value)}>{value}x</option>
                                ))}
                                {![0.8, 0.9, 1.0, 1.1, 1.2, 1.5, 2.0].includes(Number(form.speed || 1)) ? (
                                    <option value={String(form.speed)}>{Number(form.speed || 1)}x</option>
                                ) : null}
                            </select>
                        </label>
                        <label>
                            <span>音频格式</span>
                            <select
                                className="select"
                                value={form.audioFormat || 'wav'}
                                onChange={(e) => update({audioFormat: e.target.value})}
                                disabled={taskActive}
                            >
                                <option value="wav">WAV（无需额外工具）</option>
                                <option value="mp3">MP3（需要本机 ffmpeg）</option>
                            </select>
                        </label>
                        <label>
                            <span>音色名称</span>
                            <input
                                className="input"
                                value={form.voiceLabel || ''}
                                onChange={(e) => update({voiceLabel: e.target.value})}
                                placeholder="在听书播放器中显示的音色名称"
                                disabled={taskActive}
                            />
                        </label>
                        <label className="moss-span-2">
                            <span>参考音色音频（可选，建议 3~10 秒清晰人声）</span>
                            <div className="moss-ref-row">
                                <input
                                    className="input"
                                    value={form.referenceAudio || ''}
                                    onChange={(e) => update({referenceAudio: e.target.value})}
                                    placeholder="留空使用 MOSS 默认音色；可选择 wav/mp3 参考音频"
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                                <button type="button" className="btn" onClick={pickReferenceAudio} disabled={picking || taskActive}>
                                    {picking ? '选择中…' : '选择文件'}
                                </button>
                                {form.referenceAudio ? (
                                    <button type="button" className="btn" onClick={() => update({referenceAudio: ''})} disabled={taskActive}>清除</button>
                                ) : null}
                            </div>
                        </label>
                    </div>

                    <p className="field-hint">
                        本地模型首次加载会自动下载模型与音频编码器（Local 1.7B 合计约 12GB，需保持网络与磁盘空间充足）；已有本地模型缓存后不会重复下载。
                    </p>
                    <div className="moss-checks">
                        <label className="moss-check">
                            <input
                                type="checkbox"
                                checked={!!form.loadIn4Bit}
                                onChange={(e) => update({loadIn4Bit: e.target.checked})}
                                disabled={taskActive || useApiMode}
                            />
                            <span>4bit 量化（推荐，4~6GB 显存低显存友好，需要 bitsandbytes）</span>
                        </label>
                        <label className="moss-check">
                            <input
                                type="checkbox"
                                checked={!!form.offload}
                                onChange={(e) => update({offload: e.target.checked})}
                                disabled={taskActive || useApiMode}
                            />
                            <span>自动 offload 到 CPU（低显存推荐）</span>
                        </label>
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

                    <button type="button" className="link-btn moss-advanced-toggle" onClick={() => setShowAdvanced((value) => !value)}>
                        {showAdvanced ? '收起高级设置' : '展开高级设置（接口地址 / 下载源 / Python 路径）'}
                    </button>
                    {showAdvanced ? (
                        <div className="moss-form-grid moss-advanced">
                            <label className="moss-span-2">
                                <span>OpenAI 兼容 TTS 接口地址（可选，留空使用内置本地 MOSS）</span>
                                <input
                                    className="input"
                                    value={form.apiUrl || ''}
                                    onChange={(e) => update({apiUrl: e.target.value})}
                                    placeholder="例如 http://127.0.0.1:8080/v1/audio/speech（适合 8B GGUF 低显存服务）"
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                            </label>
                            <label>
                                <span>接口 voice 参数（可选）</span>
                                <input
                                    className="input"
                                    value={form.apiVoice || ''}
                                    onChange={(e) => update({apiVoice: e.target.value})}
                                    disabled={taskActive || !useApiMode}
                                    spellCheck={false}
                                />
                            </label>
                            <label>
                                <span>接口 API Key（可选）</span>
                                <input
                                    className="input"
                                    type="password"
                                    value={form.apiKey || ''}
                                    onChange={(e) => update({apiKey: e.target.value})}
                                    disabled={taskActive}
                                    spellCheck={false}
                                    autoComplete="off"
                                />
                            </label>
                            <label>
                                <span>模型下载源 HF_ENDPOINT</span>
                                <input
                                    className="input"
                                    value={form.hfEndpoint || ''}
                                    onChange={(e) => update({hfEndpoint: e.target.value})}
                                    placeholder="https://hf-mirror.com"
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                            </label>
                            <label>
                                <span>pip 安装源</span>
                                <input
                                    className="input"
                                    value={form.pipIndex || ''}
                                    onChange={(e) => update({pipIndex: e.target.value})}
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                            </label>
                            <label>
                                <span>PyTorch 安装源</span>
                                <input
                                    className="input"
                                    value={form.torchIndex || ''}
                                    onChange={(e) => update({torchIndex: e.target.value})}
                                    placeholder="留空自动选择（老显卡用 CUDA 12.6 / 新显卡用 CUDA 12.8 / 无 NVIDIA 用 pip 源）"
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                            </label>
                            <label>
                                <span>本机 Python 路径（可选）</span>
                                <input
                                    className="input"
                                    value={form.pythonPath || ''}
                                    onChange={(e) => update({pythonPath: e.target.value})}
                                    placeholder="留空自动查找本机 Python 或下载内置运行时"
                                    disabled={taskActive}
                                    spellCheck={false}
                                />
                            </label>
                        </div>
                    ) : null}
                </section>

                <section className="moss-section">
                    <div className="moss-section-head">
                        <h3>运行环境</h3>
                        <span className={`moss-badge${ready ? ' is-ready' : runtime?.installed ? ' is-warn' : ''}`}>
                            {statusLoading ? '检测中…' : runtimeTitle(runtime)}
                        </span>
                    </div>
                    {runtime ? (
                        <>
                            <div className="moss-env-grid">
                                <div>
                                    <span className="moss-env-label">显卡</span>
                                    <strong>
                                        {gpu?.hasNvidia
                                            ? `${gpu.name || 'NVIDIA GPU'}${Number(gpu.computeCap) > 0 ? ` · 算力 ${Number(gpu.computeCap).toFixed(1)}` : ''}${gpu.memoryMb ? ` · ${Math.round(gpu.memoryMb / 1024 * 10) / 10}GB 显存` : ''}`
                                            : '未检测到 NVIDIA 显卡'}
                                    </strong>
                                </div>
                                <div>
                                    <span className="moss-env-label">Python</span>
                                    <strong>
                                        {runtime.interpreter
                                            ? `${runtime.interpreter.kind === 'venv' ? '隔离环境' : runtime.interpreter.kind === 'embedded' ? '内置 Python' : '本机 Python'} ${runtime.interpreter.version}`
                                            : runtime.basePython
                                                ? `将使用本机 Python ${runtime.basePython.version} 创建隔离环境`
                                                : '未找到本机 Python，将自动下载内置运行时'}
                                    </strong>
                                </div>
                                <div>
                                    <span className="moss-env-label">依赖</span>
                                    <strong className={ready ? 'moss-ok-text' : 'moss-warn-text'}>
                                        {ready ? '已就绪' : (missing.length ? `待安装：${missing.join('、')}` : '尚未准备')}
                                    </strong>
                                </div>
                            </div>
                            {runtime.message ? <p className="field-hint">{runtime.message}</p> : null}
                            {probe?.cudaAvailable === false && !runtime?.cudaIncompatible && !useApiMode ? (
                                <p className="field-hint warn">当前 PyTorch 未检测到可用 CUDA（可能为 CPU 版本、显卡驱动不兼容或显存被占用）；如为 CPU 版本，准备运行环境时会自动重装适配的 CUDA 版本，若仍失败请更新显卡驱动。</p>
                            ) : null}
                            {probe?.cudaKernelOk === false && !runtime?.cudaIncompatible && !useApiMode ? (
                                <p className="field-hint warn">
                                    当前 PyTorch（CUDA {probe?.cudaVersion || '未知'}）不支持此显卡算力 {gpu?.computeCap ? Number(gpu.computeCap).toFixed(1) : (probe?.gpuComputeCap || '未知')}；生成时会自动重装适配版本（Pascal / GTX 10 系列自动改用 CUDA 12.6）。
                                </p>
                            ) : null}
                            {gpu?.hasNvidia && Number(gpu.memoryMb || 0) > 0 && Number(gpu.memoryMb) < 7000 && !form.loadIn4Bit && !useApiMode ? (
                                <p className="field-hint warn">当前显存较小，建议勾选“4bit 量化”（6GB 及以下仅开启 offload 可能因多设备推理报错，推荐 4bit）；或改用 1.7B 模型。</p>
                            ) : null}
                            <div className="moss-env-actions">
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={installRuntime}
                                    disabled={taskActive || starting || statusLoading || !status}
                                >
                                    {taskActive && task?.kind === 'runtime' ? '正在准备运行环境…' : (ready ? '重新校验/修复运行环境' : '准备运行环境')}
                                </button>
                                <span className="field-hint">
                                    首次准备会根据上表自动创建隔离环境并安装 PyTorch / transformers 等依赖（约数 GB）；之后无需重复安装。
                                </span>
                            </div>
                        </>
                    ) : (
                        <p className="field-hint">{statusLoading ? '正在检测环境…' : '尚未检测运行环境'}</p>
                    )}
                </section>

                {error ? <div className="banner error" role="alert">{error}</div> : null}
                {notice ? <div className="banner info">{notice}</div> : null}

                {taskVisible ? (
                    <section className="moss-section moss-task-section">
                        <div className="moss-section-head">
                            <h3>{task.kind === 'runtime' ? '运行环境准备' : 'MOSS 音频生成'}</h3>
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
