import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {Modal} from '../components/Modal.jsx';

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

const STATUS_LABELS = {
    queued: '排队中',
    running: '运行中',
    success: '已完成',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
};

const PHASE_LABELS = {
    queued: '排队中',
    starting: '启动中',
    preparing: '准备书籍',
    model: '准备离线模型',
    parse: '解析书籍',
    chapter: '合成章节',
    synth: '合成语音',
    reuse: '复用已完成章节',
    upload: '上传百度网盘',
    generated: '已生成到本地',
    start: '准备任务',
    backfill: '历史回填',
    columns: '同步专栏',
    cloud: '同步百度网盘',
    cooldown: '风控冷却',
    done: '已完成',
    error: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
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

function formatTime(ms) {
    if (!ms) return '';
    try {
        return new Date(ms).toLocaleString('zh-CN', {hour12: false});
    } catch {
        return '';
    }
}

function taskStatusLabel(task) {
    if (task.kind === 'moss_audio') return 'MOSS 听书音频';
    if (task.kind === 'zsxq_backfill') return '知识星球历史回填';
    return task.kind || '任务';
}

export default function TasksPage({status}) {
    const [tasks, setTasks] = useState([]);
    const [loading, setLoading] = useState(true);
    const [busyId, setBusyId] = useState('');
    const [clearing, setClearing] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [storagePath, setStoragePath] = useState('');
    const [logsOpenId, setLogsOpenId] = useState('');
    const [editorOpen, setEditorOpen] = useState(false);
    const [editorError, setEditorError] = useState('');
    const [taskType, setTaskType] = useState('moss_audio');
    const [zsxqInfo, setZsxqInfo] = useState(null);
    const [books, setBooks] = useState([]);
    const [booksLoading, setBooksLoading] = useState(false);
    const [voices, setVoices] = useState(FALLBACK_VOICES);
    const [form, setForm] = useState(DEFAULT_FORM);
    const [bookId, setBookId] = useState('');
    const [saving, setSaving] = useState(false);
    const logRef = useRef(null);
    const aliveRef = useRef(true);

    const applyTask = useCallback((task) => {
        if (!task?.id) return;
        setTasks((prev) => {
            const idx = prev.findIndex((item) => item.id === task.id);
            if (idx >= 0) {
                const next = prev.slice();
                next[idx] = task;
                return next;
            }
            return [task, ...prev];
        });
    }, []);

    const refresh = useCallback(async (silent = false) => {
        if (!silent) setLoading(true);
        try {
            const data = await api.taskManagerList();
            if (!aliveRef.current) return;
            setTasks(Array.isArray(data?.tasks) ? data.tasks : []);
            setStoragePath(data?.storagePath || '');
            if (!silent) setError('');
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current && !silent) setLoading(false);
        }
    }, []);

    useEffect(() => {
        aliveRef.current = true;
        void refresh(false);
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('task-manager-event', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (!payload || typeof payload !== 'object') return;
                if (payload.type === 'task' && payload.task) {
                    applyTask(payload.task);
                } else if (payload.type === 'removed' && payload.id) {
                    setTasks((prev) => prev.filter((item) => item.id !== payload.id));
                } else if (payload.type === 'reload') {
                    setTasks(Array.isArray(payload.tasks) ? payload.tasks : []);
                    setStoragePath(payload.storagePath || '');
                }
            }))
            .then((handle) => {
                if (disposed) handle?.();
                else unlisten = handle;
            })
            .catch(() => {});
        return () => {
            disposed = true;
            aliveRef.current = false;
            try {
                const result = unlisten?.();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch {
                /* ignore */
            }
        };
    }, [refresh, applyTask]);

    useEffect(() => {
        if (!logsOpenId) return;
        const el = logRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [logsOpenId, tasks]);

    const voiceGroups = useMemo(() => groupVoices(voices), [voices]);
    const selectedBook = useMemo(
        () => books.find((item) => item.id === bookId) || null,
        [books, bookId],
    );
    const speedValue = Number(form.speed || 1);
    const needsFfmpeg = form.audioFormat === 'mp3' || Math.abs(speedValue - 1.0) > 1e-3;
    const runningCount = tasks.filter((task) => task.status === 'running').length;
    const queuedCount = tasks.filter((task) => task.status === 'queued').length;
    const resumableCount = tasks.filter((task) => ['failed', 'cancelled', 'interrupted'].includes(task.status)).length;

    const loadEditorData = useCallback(async () => {
        setEditorError('');
        setBooksLoading(true);
        try {
            const listed = await api.bookList();
            if (!aliveRef.current) return;
            const raw = Array.isArray(listed) ? listed : [];
            setBooks(raw);
            setBookId((current) => {
                if (current && raw.some((item) => item.id === current)) return current;
                return raw[0]?.id || '';
            });
        } catch (err) {
            if (aliveRef.current) {
                setBooks([]);
                setEditorError(`读取书架失败：${errorText(err)}`);
            }
        } finally {
            if (aliveRef.current) setBooksLoading(false);
        }
        try {
            const data = await api.mossStatus();
            if (!aliveRef.current) return;
            if (Array.isArray(data?.voices) && data.voices.length) setVoices(data.voices);
            if (data?.config) setForm(mergeConfig(data.config));
        } catch {
            try {
                const config = await api.mossConfigGet();
                if (aliveRef.current && config) setForm(mergeConfig(config));
            } catch {
                /* ignore */
            }
        }
        try {
            const info = await api.zsxqStatus();
            if (aliveRef.current) setZsxqInfo(info && typeof info === 'object' ? info : null);
        } catch {
            if (aliveRef.current) setZsxqInfo(null);
        }
    }, []);

    const openEditor = () => {
        setEditorOpen(true);
        setEditorError('');
        setTaskType('moss_audio');
        setZsxqInfo(null);
        setNotice('');
        setError('');
        void loadEditorData();
    };

    const chooseVoice = (id) => {
        const voice = voices.find((item) => item.id === id);
        setForm((prev) => ({
            ...prev,
            voiceId: id,
            voiceLabel: voice?.label || prev.voiceLabel,
        }));
    };

    const updateForm = (patch) => {
        setForm((prev) => ({...prev, ...patch}));
    };

    const submitTask = async () => {
        if (saving) return;
        if (taskType === 'zsxq_backfill') {
            if (zsxqInfo?.configured === false) {
                setEditorError('尚未配置知识星球 Cookie，请先到「星球」页完成配置');
                return;
            }
            if (zsxqInfo?.syncRunning) {
                setEditorError('当前有知识星球同步/回填正在运行，请等待结束后再添加');
                return;
            }
        } else if (!selectedBook) {
            setEditorError('请先选择一本书');
            return;
        }
        setSaving(true);
        setEditorError('');
        try {
            let created = null;
            if (taskType === 'zsxq_backfill') {
                created = await api.taskManagerCreate({
                    kind: 'zsxq_backfill',
                    title: '知识星球历史回填',
                    payload: {mode: 'backfill'},
                });
            } else {
                const saved = await api.mossConfigSave(mergeConfig(form));
                if (!aliveRef.current) return;
                const config = mergeConfig(saved);
                setForm(config);
                created = await api.taskManagerCreate({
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
            }
            if (!aliveRef.current) return;
            if (created?.id) applyTask(created);
            setEditorOpen(false);
            setNotice(created?.status === 'running'
                ? '任务已添加并开始执行'
                : '任务已添加到队列，空闲时自动开始');
        } catch (err) {
            if (aliveRef.current) setEditorError(errorText(err));
        } finally {
            if (aliveRef.current) setSaving(false);
        }
    };

    const continueTask = async (id) => {
        if (busyId) return;
        setBusyId(id);
        setError('');
        setNotice('');
        try {
            const updated = await api.taskManagerContinue(id);
            if (aliveRef.current && updated?.id) applyTask(updated);
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setBusyId('');
        }
    };

    const cancelTask = async (id) => {
        if (busyId) return;
        setBusyId(id);
        setError('');
        try {
            const updated = await api.taskManagerCancel(id);
            if (aliveRef.current && updated?.id) applyTask(updated);
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setBusyId('');
        }
    };

    const removeTask = async (task) => {
        if (busyId) return;
        const ok = window.confirm(`删除任务「${task.title}」？\n本地已生成的文件不会删除，仅移除任务记录与日志。`);
        if (!ok) return;
        setBusyId(task.id);
        setError('');
        try {
            await api.taskManagerRemove(task.id);
            if (aliveRef.current) {
                setTasks((prev) => prev.filter((item) => item.id !== task.id));
                if (logsOpenId === task.id) setLogsOpenId('');
            }
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setBusyId('');
        }
    };

    const clearFinished = async () => {
        if (clearing || !tasks.length) return;
        const ok = window.confirm('清理所有已结束任务（完成/失败/取消/中断）？\n本地已生成的文件不会删除。');
        if (!ok) return;
        setClearing(true);
        setError('');
        try {
            const data = await api.taskManagerClear();
            if (!aliveRef.current) return;
            setTasks(Array.isArray(data?.tasks) ? data.tasks : []);
            setStoragePath(data?.storagePath || storagePath);
            const kept = new Set((data?.tasks || []).map((item) => item.id));
            if (logsOpenId && !kept.has(logsOpenId)) setLogsOpenId('');
        } catch (err) {
            if (aliveRef.current) setError(errorText(err));
        } finally {
            if (aliveRef.current) setClearing(false);
        }
    };

    return (
        <div className="page-pad tasks-page">
            <div className="page-header">
                <div>
                    <h2>任务</h2>
                    <p className="muted">
                        长时间任务队列：本机保存任务与日志，关闭客户端后未完成任务会标记为已中断，可随时继续。
                    </p>
                </div>
                <div className="toolbar-actions">
                    <button className="btn" onClick={() => void refresh(false)} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </button>
                    <button className="btn" onClick={clearFinished} disabled={clearing || busyId !== '' || !tasks.length}>
                        {clearing ? '清理中…' : '清理已结束'}
                    </button>
                    <button className="btn primary" onClick={openEditor}>
                        ＋ 添加任务
                    </button>
                </div>
            </div>

            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {notice ? <div className="banner info">{notice}</div> : null}
            {!status?.authorized ? (
                <div className="banner warn">百度网盘尚未授权：读取书籍与上传云端音频需要先在「设置」中完成授权。</div>
            ) : null}

            <div className="tasks-summary">
                <div className="tasks-summary-item">
                    <span className="tasks-summary-label">运行中</span>
                    <strong>{runningCount}</strong>
                </div>
                <div className="tasks-summary-item">
                    <span className="tasks-summary-label">排队</span>
                    <strong>{queuedCount}</strong>
                </div>
                <div className="tasks-summary-item">
                    <span className="tasks-summary-label">可继续</span>
                    <strong>{resumableCount}</strong>
                </div>
                <div className="tasks-summary-item tasks-summary-wide">
                    <span className="tasks-summary-label">本机数据文件</span>
                    <code title={storagePath}>{storagePath || 'tasks/tasks.json'}</code>
                </div>
            </div>

            {loading && !tasks.length ? (
                <div className="card tasks-empty">
                    <p className="muted">正在读取本机任务…</p>
                </div>
            ) : null}

            {!loading && !tasks.length ? (
                <div className="card tasks-empty">
                    <h3>还没有任务</h3>
                    <p className="muted">
                        可添加 MOSS 听书音频生成任务或知识星球历史回填任务，任务队列与日志保存在本机，失败/取消/中断后可继续。
                    </p>
                    <button className="btn primary" onClick={openEditor}>＋ 添加任务</button>
                </div>
            ) : null}

            <div className="tasks-list">
                {tasks.map((task) => {
                    const hasPercent = task.percent !== null
                        && task.percent !== undefined
                        && task.percent !== ''
                        && Number.isFinite(Number(task.percent));
                    const percent = hasPercent
                        ? Math.max(0, Math.min(100, Number(task.percent)))
                        : null;
                    const active = task.status === 'running' || task.status === 'queued';
                    const canContinue = ['failed', 'cancelled', 'interrupted'].includes(task.status);
                    const result = task.result && typeof task.result === 'object' ? task.result : null;
                    const payload = task.payload && typeof task.payload === 'object' ? task.payload : {};
                    const logs = Array.isArray(task.logs) ? task.logs : [];
                    const logsOpen = logsOpenId === task.id;
                    const phaseText = PHASE_LABELS[task.phase] || task.phase || '';
                    return (
                        <section key={task.id} className={`card tasks-item is-${task.status}`}>
                            <div className="tasks-item-head">
                                <div className="tasks-item-title">
                                    <h3>{task.title || '未命名任务'}</h3>
                                    <div className="tasks-item-meta">
                                        <span>{taskStatusLabel(task)}</span>
                                        {task.kind === 'zsxq_backfill' ? (
                                            <span>历史话题 + 评论 + 专栏</span>
                                        ) : (
                                            <>
                                                {payload.voiceLabel ? <span>音色：{payload.voiceLabel}</span> : null}
                                                {payload.speed ? <span>{Number(payload.speed)}x</span> : null}
                                                {payload.audioFormat ? <span>{String(payload.audioFormat).toUpperCase()}</span> : null}
                                                {payload.upload === false ? <span>仅本地</span> : <span>自动上传</span>}
                                            </>
                                        )}
                                        {task.createdAt ? <span>创建于 {formatTime(task.createdAt)}</span> : null}
                                    </div>
                                </div>
                                <span className={`tasks-status is-${task.status}`}>
                                    {STATUS_LABELS[task.status] || task.status}
                                </span>
                            </div>

                            <div className="tasks-progress">
                                <div className="moss-progress-row">
                                    <div className={`moss-progress-bar${active && percent == null ? ' is-indeterminate' : ''}`}>
                                        <div style={{width: `${percent ?? (active ? 35 : 0)}%`}}/>
                                    </div>
                                    <span className="moss-progress-text">
                                        {percent != null ? `${Math.round(percent)}%` : (active ? '进行中' : '')}
                                    </span>
                                </div>
                                <div className="tasks-message" role="status">
                                    {task.message || phaseText || STATUS_LABELS[task.status] || ''}
                                </div>
                            </div>

                            {task.error ? <div className="banner error tasks-error">{task.error}</div> : null}

                            {task.status === 'success' && result ? (
                                <div className="tasks-result">
                                    <div>
                                        <strong>
                                            {task.kind === 'zsxq_backfill'
                                                ? '历史回填已完成'
                                                : (result.uploaded === false ? '已生成到本地' : '已上传到百度网盘')}
                                        </strong>
                                        <p className="field-hint">
                                            {task.kind === 'zsxq_backfill'
                                                ? (result.message
                                                    || `新话题 ${Number(result.addedTopics || 0)} 条 · 新评论 ${Number(result.addedComments || 0)} 条 · 专栏 ${Number(result.columns || 0)} 个`)
                                                : (
                                                    <>
                                                        {result.uploaded === false ? (result.localDir || '') : (result.remoteDir || '')}
                                                        {result.files ? ` · ${result.files} 个文件` : ''}
                                                        {result.bytes ? ` · ${formatBytes(Number(result.bytes))}` : ''}
                                                    </>
                                                )}
                                        </p>
                                    </div>
                                </div>
                            ) : null}

                            <div className="tasks-actions">
                                {canContinue ? (
                                    <button
                                        className="btn primary"
                                        onClick={() => void continueTask(task.id)}
                                        disabled={busyId !== ''}
                                    >
                                        {busyId === task.id ? '处理中…' : '继续任务'}
                                    </button>
                                ) : null}
                                {active ? (
                                    <button
                                        className="btn danger-ghost"
                                        onClick={() => void cancelTask(task.id)}
                                        disabled={busyId !== ''}
                                    >
                                        {busyId === task.id ? '处理中…' : (task.status === 'running' ? '取消任务' : '取消排队')}
                                    </button>
                                ) : (
                                    <button
                                        className="btn"
                                        onClick={() => void removeTask(task)}
                                        disabled={busyId !== ''}
                                    >
                                        删除
                                    </button>
                                )}
                                <button
                                    className="btn"
                                    onClick={() => setLogsOpenId(logsOpen ? '' : task.id)}
                                >
                                    {logsOpen ? '收起日志' : `查看日志（${logs.length}）`}
                                </button>
                                {task.finishedAt ? (
                                    <span className="field-hint tasks-time">结束于 {formatTime(task.finishedAt)}</span>
                                ) : null}
                            </div>

                            {logsOpen ? (
                                <pre ref={logsOpen ? logRef : null} className="moss-logs tasks-logs">
                                    {logs.length ? logs.join('\n') : '暂无日志'}
                                </pre>
                            ) : null}
                        </section>
                    );
                })}
            </div>

            <Modal
                open={editorOpen}
                title={taskType === 'zsxq_backfill' ? '添加任务 · 知识星球历史回填' : '添加任务 · MOSS 听书音频'}
                onClose={saving ? undefined : () => setEditorOpen(false)}
                width={620}
                footer={(
                    <>
                        <button className="btn" onClick={() => setEditorOpen(false)} disabled={saving}>取消</button>
                        <button
                            className="btn primary"
                            onClick={submitTask}
                            disabled={saving || (taskType === 'moss_audio'
                                ? (booksLoading || !selectedBook)
                                : (zsxqInfo?.configured === false || !!zsxqInfo?.syncRunning))}
                        >
                            {saving ? '添加中…' : '添加并开始'}
                        </button>
                    </>
                )}
            >
                <div className="moss-modal">
                    <section className="moss-section">
                        <div className="moss-section-head">
                            <h3>任务类型</h3>
                        </div>
                        <select
                            className="select moss-grow"
                            value={taskType}
                            onChange={(e) => {
                                setTaskType(e.target.value);
                                setEditorError('');
                            }}
                            disabled={saving}
                            aria-label="选择任务类型"
                        >
                            <option value="moss_audio">MOSS 听书音频（Windows ONNX 离线生成）</option>
                            <option value="zsxq_backfill">知识星球历史回填（话题 / 评论 / 专栏）</option>
                        </select>
                    </section>

                    {taskType === 'moss_audio' ? (
                        <>
                            <section className="moss-section">
                                <div className="moss-section-head">
                                    <h3>选择书籍</h3>
                                    <span className="muted small">任务会按书籍断点续生成，完成后上传到百度网盘云端听书目录</span>
                                </div>
                                {booksLoading ? (
                                    <p className="field-hint">正在读取书架…</p>
                                ) : books.length ? (
                                    <select
                                        className="select moss-grow"
                                        value={bookId}
                                        onChange={(e) => setBookId(e.target.value)}
                                        disabled={saving}
                                        aria-label="选择要生成 MOSS 音频的书籍"
                                    >
                                        {books.map((book) => (
                                            <option key={book.id} value={book.id}>
                                                {book.title || '未命名书籍'}（{String(book.format || 'epub').toUpperCase()}）
                                            </option>
                                        ))}
                                    </select>
                                ) : (
                                    <p className="field-hint">书架为空或无法读取，请先在「书籍」页刷新书架。</p>
                                )}
                                {selectedBook ? (
                                    <p className="field-hint">
                                        输出目录：<code>.db/书籍/audio/{String(selectedBook.path || '').split('/').pop() || selectedBook.title}</code>
                                        {Number(selectedBook.size) > 0 ? ` · 书籍 ${formatBytes(Number(selectedBook.size))}` : ''}
                                    </p>
                                ) : null}
                            </section>

                            <section className="moss-section">
                                <div className="moss-section-head">
                                    <h3>任务设置</h3>
                                </div>
                                <div className="moss-form-grid">
                                    <label>
                                        <span>内置音色（18 个）</span>
                                        <select
                                            className="select"
                                            value={form.voiceId}
                                            onChange={(e) => chooseVoice(e.target.value)}
                                            disabled={saving}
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
                                            onChange={(e) => updateForm({speed: Number(e.target.value)})}
                                            disabled={saving}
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
                                            onChange={(e) => updateForm({audioFormat: e.target.value})}
                                            disabled={saving}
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
                                            onChange={(e) => updateForm({resume: e.target.checked})}
                                            disabled={saving}
                                        />
                                        <span>断点续生成（复用校验一致的章节）</span>
                                    </label>
                                    <label className="moss-check">
                                        <input
                                            type="checkbox"
                                            checked={form.upload !== false}
                                            onChange={(e) => updateForm({upload: e.target.checked})}
                                            disabled={saving}
                                        />
                                        <span>生成后自动上传到百度网盘</span>
                                    </label>
                                </div>
                                <p className="field-hint">
                                    纯 Rust ONNX Runtime 推理，无需 Python / PyTorch / CUDA；模型缺失时会自动下载并校验约 175 MB 的 INT8 模型。
                                    {needsFfmpeg ? ' 当前选择的 MP3 或非 1.0x 语速需要本机 PATH 中有 ffmpeg。' : ''}
                                </p>
                            </section>
                        </>
                    ) : (
                        <section className="moss-section">
                            <div className="moss-section-head">
                                <h3>历史回填说明</h3>
                                <span className="muted small">从当前游标继续向前回填全部已启用星球，完成后同步百度网盘</span>
                            </div>
                            <p className="field-hint">
                                回填历史话题、评论与专栏；已存在话题会自动跳过，遇到风控（1059/40001）会进入冷却并停止本轮，冷却结束后可点击「继续任务」从上次游标恢复。任务可能持续较长时间，运行日志会实时记录到本机。
                            </p>
                            {zsxqInfo?.configured === false ? (
                                <div className="banner warn">尚未配置知识星球 Cookie，请先到「星球」页完成配置后再添加。</div>
                            ) : null}
                            {zsxqInfo?.syncRunning ? (
                                <div className="banner warn">当前有知识星球同步/回填正在运行，请等待结束后再添加。</div>
                            ) : null}
                            {Number(zsxqInfo?.cooldownMinutes || 0) > 0 ? (
                                <div className="banner warn">
                                    知识星球风控冷却中，约 {Number(zsxqInfo.cooldownMinutes)} 分钟后恢复；也可以先添加任务，再点「继续任务」。
                                </div>
                            ) : null}
                            {zsxqInfo ? (
                                <p className="field-hint">
                                    当前已有话题 {Number(zsxqInfo.totalTopics || 0)} 条 · {Array.isArray(zsxqInfo.groups) ? zsxqInfo.groups.length : 0} 个星球 · {Number(zsxqInfo.totalColumns || 0)} 个专栏
                                    {zsxqInfo.lastSyncAt ? ` · 上次同步 ${formatTime(zsxqInfo.lastSyncAt)}` : ''}
                                    {zsxqInfo.lastSyncMessage ? ` · ${zsxqInfo.lastSyncMessage}` : ''}
                                </p>
                            ) : null}
                        </section>
                    )}

                    {editorError ? <div className="banner error" role="alert">{editorError}</div> : null}
                </div>
            </Modal>
        </div>
    );
}
