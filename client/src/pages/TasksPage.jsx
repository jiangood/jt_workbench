import React, {useCallback, useEffect, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Grid from '@mui/material/Grid';
import LinearProgress from '@mui/material/LinearProgress';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import {api, errorText} from '../api.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';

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

function formatTime(ms) {
    if (!ms) return '';
    try {
        return new Date(ms).toLocaleString('zh-CN', {hour12: false});
    } catch {
        return '';
    }
}

function taskStatusLabel(task) {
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
    const [alert, setAlert] = useState(null);
    const [storagePath, setStoragePath] = useState('');
    const [logsOpenId, setLogsOpenId] = useState('');
    const [editorOpen, setEditorOpen] = useState(false);
    const [editorError, setEditorError] = useState('');
    const [zsxqInfo, setZsxqInfo] = useState(null);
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

    const runningCount = tasks.filter((task) => task.status === 'running').length;
    const queuedCount = tasks.filter((task) => task.status === 'queued').length;
    const resumableCount = tasks.filter((task) => ['failed', 'cancelled', 'interrupted'].includes(task.status)).length;

    const loadEditorData = useCallback(async () => {
        setEditorError('');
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
        setZsxqInfo(null);
        setNotice('');
        setError('');
        void loadEditorData();
    };

    const submitTask = async () => {
        if (saving) return;
        if (zsxqInfo?.configured === false) {
            setEditorError('尚未配置知识星球 Token，请先到「星球」页完成配置');
            return;
        }
        if (zsxqInfo?.syncRunning) {
            setEditorError('当前有知识星球同步/回填正在运行，请等待结束后再添加');
            return;
        }
        setSaving(true);
        setEditorError('');
        try {
            const created = await api.taskManagerCreate({
                kind: 'zsxq_backfill',
                title: '知识星球历史回填',
                payload: {mode: 'backfill'},
            });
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

    const removeTask = (task) => {
        if (busyId) return;
        setAlert({
            header: '删除任务',
            message: `删除任务「${task.title}」？本地已生成的文件不会删除，仅移除任务记录与日志。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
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
            },
        });
    };

    const clearFinished = () => {
        if (clearing || !tasks.length) return;
        setAlert({
            header: '清理已结束任务',
            message: '清理所有已结束任务（完成/失败/取消/中断）？本地已生成的文件不会删除。',
            confirmText: '清理',
            danger: true,
            action: async () => {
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
            },
        });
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
                    <Button variant="outlined" size="small" onClick={() => void refresh(false)} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </Button>
                    <Button
                        variant="outlined"
                        size="small"
                        onClick={clearFinished}
                        disabled={clearing || busyId !== '' || !tasks.length}
                    >
                        {clearing ? '清理中…' : '清理已结束'}
                    </Button>
                    <Button variant="contained" size="small" startIcon={<AddIcon/>} onClick={openEditor}>
                        添加任务
                    </Button>
                </div>
            </div>

            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {notice ? <div className="banner info">{notice}</div> : null}
            {!status?.authorized ? (
                <div className="banner warn">百度网盘尚未授权：同步知识星球数据需要先在「设置」中完成授权。</div>
            ) : null}

            <Grid container spacing={{xs: 1, md: 1.5}} className="tasks-summary">
                <Grid size={{xs: 4, md: 2}}>
                    <Card variant="outlined" className="tasks-stat">
                        <CardContent>
                            <Typography variant="caption" color="text.secondary" display="block">运行中</Typography>
                            <h2>{runningCount}</h2>
                        </CardContent>
                    </Card>
                </Grid>
                <Grid size={{xs: 4, md: 2}}>
                    <Card variant="outlined" className="tasks-stat">
                        <CardContent>
                            <Typography variant="caption" color="text.secondary" display="block">排队</Typography>
                            <h2>{queuedCount}</h2>
                        </CardContent>
                    </Card>
                </Grid>
                <Grid size={{xs: 4, md: 2}}>
                    <Card variant="outlined" className="tasks-stat">
                        <CardContent>
                            <Typography variant="caption" color="text.secondary" display="block">可继续</Typography>
                            <h2>{resumableCount}</h2>
                        </CardContent>
                    </Card>
                </Grid>
                <Grid size={{xs: 12, md: 6}}>
                    <Card variant="outlined" className="tasks-stat tasks-stat-wide">
                        <CardContent>
                            <Typography variant="caption" color="text.secondary" display="block">本机数据文件</Typography>
                            <code title={storagePath}>{storagePath || 'tasks/tasks.json'}</code>
                        </CardContent>
                    </Card>
                </Grid>
            </Grid>

            {loading && !tasks.length ? (
                <div className="list-state list-state-card">
                    <span>正在读取本机任务…</span>
                </div>
            ) : null}

            {!loading && !tasks.length ? (
                <div className="list-state list-state-card">
                    <div className="list-state-title">还没有任务</div>
                    <div className="muted small">
                        可添加知识星球历史回填任务，任务队列与日志保存在本机，失败/取消/中断后可继续。
                    </div>
                    <Button variant="contained" size="small" startIcon={<AddIcon/>} onClick={openEditor}>
                        添加任务
                    </Button>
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
                    const logs = Array.isArray(task.logs) ? task.logs : [];
                    const logsOpen = logsOpenId === task.id;
                    const phaseText = PHASE_LABELS[task.phase] || task.phase || '';
                    return (
                        <Card key={task.id} variant="outlined" className={`jt-task-card tasks-item is-${task.status}`}>
                            <div className="tasks-item-head">
                                <div className="tasks-item-title">
                                    <h3>{task.title || '未命名任务'}</h3>
                                    <div className="tasks-item-meta">
                                        <span>{taskStatusLabel(task)}</span>
                                        {task.kind === 'zsxq_backfill' ? (
                                            <span>历史话题 + 评论 + 专栏</span>
                                        ) : null}
                                        {task.createdAt ? <span>创建于 {formatTime(task.createdAt)}</span> : null}
                                    </div>
                                </div>
                                <Chip
                                    size="small"
                                    className="tasks-status-chip"
                                    color={task.status === 'running'
                                        ? 'primary'
                                        : (task.status === 'success'
                                            ? 'success'
                                            : (task.status === 'failed' ? 'error' : 'default'))}
                                    label={STATUS_LABELS[task.status] || task.status}
                                />
                            </div>

                            <div className="tasks-progress">
                                <div className="jt-task-progress-row">
                                    <LinearProgress
                                        className="jt-task-progress"
                                        variant={active && percent == null ? 'indeterminate' : 'determinate'}
                                        value={percent != null ? percent : 0}
                                        color={task.status === 'failed'
                                            ? 'error'
                                            : (task.status === 'success' ? 'success' : 'primary')}
                                    />
                                    <span className="moss-progress-text">
                                        {percent != null ? `${Math.round(percent)}%` : (active ? '进行中' : '')}
                                    </span>
                                </div>
                                <div className="tasks-message" role="status">
                                    {task.message || phaseText || STATUS_LABELS[task.status] || ''}
                                </div>
                            </div>

                            {task.error ? <div className="banner error tasks-error" role="alert">{task.error}</div> : null}

                            {task.status === 'success' && result ? (
                                <div className="tasks-result">
                                    <div>
                                        <strong>
                                            {task.kind === 'zsxq_backfill' ? '历史回填已完成' : '任务已完成'}
                                        </strong>
                                        <p className="field-hint">
                                            {task.kind === 'zsxq_backfill'
                                                ? (result.message
                                                    || `新话题 ${Number(result.addedTopics || 0)} 条 · 新评论 ${Number(result.addedComments || 0)} 条 · 专栏 ${Number(result.columns || 0)} 个`)
                                                : (result.message || '')}
                                        </p>
                                    </div>
                                </div>
                            ) : null}

                            <div className="tasks-actions">
                                {canContinue ? (
                                    <Button
                                        variant="contained"
                                        size="small"
                                        onClick={() => void continueTask(task.id)}
                                        disabled={busyId !== ''}
                                    >
                                        {busyId === task.id ? '处理中…' : '继续任务'}
                                    </Button>
                                ) : null}
                                {active ? (
                                    <Button
                                        variant="outlined"
                                        color="error"
                                        size="small"
                                        onClick={() => void cancelTask(task.id)}
                                        disabled={busyId !== ''}
                                    >
                                        {busyId === task.id ? '处理中…' : (task.status === 'running' ? '取消任务' : '取消排队')}
                                    </Button>
                                ) : (
                                    <Button
                                        variant="outlined"
                                        color="inherit"
                                        size="small"
                                        onClick={() => void removeTask(task)}
                                        disabled={busyId !== ''}
                                    >
                                        删除
                                    </Button>
                                )}
                                <Button
                                    variant="text"
                                    size="small"
                                    onClick={() => setLogsOpenId(logsOpen ? '' : task.id)}
                                >
                                    {logsOpen ? '收起日志' : `查看日志（${logs.length}）`}
                                </Button>
                                {task.finishedAt ? (
                                    <span className="field-hint tasks-time">结束于 {formatTime(task.finishedAt)}</span>
                                ) : null}
                            </div>

                            {logsOpen ? (
                                <pre ref={logsOpen ? logRef : null} className="moss-logs tasks-logs">
                                    {logs.length ? logs.join('\n') : '暂无日志'}
                                </pre>
                            ) : null}
                        </Card>
                    );
                })}
            </div>

            <ConfirmModal
                open={!!alert}
                title={alert?.header || ''}
                message={alert?.message || ''}
                confirmText={alert?.confirmText || '确定'}
                danger={!!alert?.danger}
                onCancel={() => setAlert(null)}
                onConfirm={() => {
                    const run = alert?.action;
                    setAlert(null);
                    if (run) void run();
                }}
            />

            <Modal
                open={editorOpen}
                title="添加任务 · 知识星球历史回填"
                onClose={saving ? undefined : () => setEditorOpen(false)}
                width={620}
                footer={(
                    <>
                        <Button color="inherit" onClick={() => setEditorOpen(false)} disabled={saving}>取消</Button>
                        <Button
                            variant="contained"
                            onClick={submitTask}
                            disabled={saving || zsxqInfo?.configured === false || !!zsxqInfo?.syncRunning}
                        >
                            {saving ? '添加中…' : '添加并开始'}
                        </Button>
                    </>
                )}
            >
                <div className="moss-modal">
                    <section className="moss-section">
                        <div className="moss-section-head">
                            <h3>历史回填说明</h3>
                            <span className="muted small">从当前游标继续向前回填全部已启用星球，完成后同步百度网盘</span>
                        </div>
                        <p className="field-hint">
                            回填历史话题、评论与专栏；已存在话题会自动跳过，遇到风控（1059/40001）会进入冷却并停止本轮，冷却结束后可点击「继续任务」从上次游标恢复。任务可能持续较长时间，运行日志会实时记录到本机。
                        </p>
                        {zsxqInfo?.configured === false ? (
                            <div className="banner warn">尚未配置知识星球 Token，请先到「星球」页完成配置后再添加。</div>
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

                    {editorError ? <div className="banner error" role="alert">{editorError}</div> : null}
                </div>
            </Modal>
        </div>
    );
}
