import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {readCloudText} from '../cloudData.js';
import {newId} from '../notes.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {
    LUNAR_DAYS,
    LUNAR_MONTHS,
    OFFSET_OPTIONS,
    REMINDERS_CACHE,
    REMINDERS_SIDECAR,
    REMINDERS_SIDECAR_LEGACY,
    TYPE_OPTIONS,
    countdownLabel,
    emptyReminderFile,
    formatDateOnly,
    lunarText,
    normalizeRemindAt,
    normalizeReminder,
    normalizeReminderFile,
    normalizeType,
    offsetLabel,
    parseDateOnly,
    parseOffsets,
    previewOccurrences,
    previewText,
    reminderView,
    repeatLabel,
    statusLabel,
    todayDate,
    weekdayLabel,
} from '../reminders.js';

const TYPE_FILTER_OPTIONS = [
    {value: 'single', label: '单次'},
    ...TYPE_OPTIONS,
];

const LUNAR_MONTH_OPTIONS = LUNAR_MONTHS.map((label, index) => ({
    value: index + 1,
    label: `${label}月`,
}));

const LUNAR_DAY_OPTIONS = LUNAR_DAYS.map((label, index) => ({
    value: index + 1,
    label,
}));

function draftFromItem(item) {
    const today = formatDateOnly(todayDate());
    return {
        title: item?.title || '',
        description: item?.description || '',
        lunar: !!item?.lunar,
        lunarMonth: item?.lunarMonth ?? '',
        lunarDay: item?.lunarDay ?? '',
        lunarLeap: !!item?.lunarLeap,
        eventDate: item?.eventDate || today,
        type: item?.lunar ? 'yearly' : (normalizeType(item?.type) || ''),
        remindAt: item?.remindAt || '09:00',
        offsets: item ? parseOffsets(item) : [0],
        enabled: item ? !!item.enabled : true,
        customOffset: '',
    };
}

function ReminderEditorModal({open, item, onClose, onSave}) {
    const [form, setForm] = useState(() => draftFromItem(item));
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        setForm(draftFromItem(item));
        setError('');
        setSaving(false);
    }, [open, item]);

    const patch = (changes) => {
        setForm((prev) => ({...prev, ...changes}));
        setError('');
    };

    const preview = useMemo(() => {
        const lunar = !!form.lunar;
        if (lunar && (!form.lunarMonth || !form.lunarDay)) return [];
        if (!lunar && !form.eventDate) return [];
        return previewOccurrences({
            lunar,
            lunarMonth: lunar ? Number(form.lunarMonth) : null,
            lunarDay: lunar ? Number(form.lunarDay) : null,
            lunarLeap: lunar ? !!form.lunarLeap : false,
            type: lunar ? 'yearly' : (form.type || ''),
            eventDate: !lunar ? form.eventDate : null,
        });
    }, [
        form.lunar,
        form.lunarMonth,
        form.lunarDay,
        form.lunarLeap,
        form.type,
        form.eventDate,
    ]);

    const toggleOffset = (value, checked) => {
        const next = checked
            ? Array.from(new Set([...form.offsets, value]))
            : form.offsets.filter((n) => n !== value);
        patch({offsets: next.sort((a, b) => b - a)});
    };

    const addCustomOffset = () => {
        const value = Number(form.customOffset);
        if (!Number.isInteger(value) || value <= 0) {
            setError('请输入大于 0 的整数天数');
            return;
        }
        if (value > 3650) {
            setError('提前天数最多 3650 天');
            return;
        }
        patch({
            offsets: Array.from(new Set([...form.offsets, value])).sort((a, b) => b - a),
            customOffset: '',
        });
    };

    const submit = async () => {
        const lunar = !!form.lunar;
        const title = form.title.trim();
        if (!title) {
            setError('请填写标题');
            return;
        }
        if (lunar && (!form.lunarMonth || !form.lunarDay)) {
            setError('请选择农历月日');
            return;
        }
        if (!lunar && !parseDateOnly(form.eventDate)) {
            setError('请选择事件日期');
            return;
        }
        const remindAt = normalizeRemindAt(form.remindAt);
        if (!remindAt) {
            setError('提醒时刻格式应为 HH:mm，如 09:00');
            return;
        }
        const offsets = Array.from(new Set((form.offsets || [])
            .map(Number)
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 3650)))
            .sort((a, b) => b - a);
        if (!offsets.length) {
            setError('请至少选择一个提前提醒时间');
            return;
        }
        const payload = {
            id: item?.id,
            title,
            description: form.description.trim(),
            type: lunar ? 'yearly' : (form.type || ''),
            lunar,
            lunarMonth: lunar ? Number(form.lunarMonth) : null,
            lunarDay: lunar ? Number(form.lunarDay) : null,
            lunarLeap: lunar ? !!form.lunarLeap : null,
            remindOffsets: Math.max(...offsets),
            remindOffsetsJson: offsets.join(','),
            remindAt,
            eventDate: lunar ? null : form.eventDate,
            enabled: !!form.enabled,
        };
        setSaving(true);
        setError('');
        try {
            await onSave(payload);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
        }
    };

    const extraOffsets = (form.offsets || [])
        .filter((value) => !OFFSET_OPTIONS.some((option) => option.value === value))
        .sort((a, b) => b - a)
        .map((value) => ({value, label: `提前 ${value} 天`}));
    const offsetOptions = [...extraOffsets, ...OFFSET_OPTIONS];
    const previewHint = preview.length
        ? ''
        : ((form.lunar ? (form.lunarMonth && form.lunarDay) : form.eventDate)
            ? '没有找到未来发生日期（单次已过期或该日期多年才出现一次）'
            : '填写日期后显示接下来 3 次');

    return (
        <Modal
            open={open}
            title={item ? '编辑提醒' : '新建提醒'}
            onClose={saving ? undefined : onClose}
            width={640}
            footer={(
                <>
                    <button className="btn" onClick={onClose} disabled={saving}>取消</button>
                    <button className="btn primary" onClick={submit} disabled={saving}>
                        {saving ? '保存中…' : '保存'}
                    </button>
                </>
            )}
        >
            <div className="reminder-form">
                <div className="reminder-field">
                    <label htmlFor="reminder-title">标题</label>
                    <input
                        id="reminder-title"
                        className="input"
                        value={form.title}
                        onChange={(e) => patch({title: e.target.value})}
                        placeholder="例如：妈妈生日"
                        maxLength={80}
                    />
                </div>
                <div className="reminder-field">
                    <label htmlFor="reminder-description">备注</label>
                    <textarea
                        id="reminder-description"
                        className="input reminder-textarea"
                        value={form.description}
                        onChange={(e) => patch({description: e.target.value})}
                        placeholder="备注（可选）"
                        rows={2}
                    />
                </div>
                <div className="reminder-field">
                    <span className="reminder-field-label">历法</span>
                    <div className="reminder-segment">
                        <button
                            type="button"
                            className={`btn ${!form.lunar ? 'primary' : ''}`}
                            onClick={() => patch({lunar: false, type: ''})}
                        >
                            公历
                        </button>
                        <button
                            type="button"
                            className={`btn ${form.lunar ? 'primary' : ''}`}
                            onClick={() => patch({lunar: true, type: 'yearly'})}
                        >
                            农历
                        </button>
                    </div>
                </div>

                {form.lunar ? (
                    <>
                        <div className="reminder-field">
                            <span className="reminder-field-label">农历日期</span>
                            <div className="reminder-inline">
                                <select
                                    className="select reminder-lunar-select"
                                    value={form.lunarMonth === '' ? '' : String(form.lunarMonth)}
                                    onChange={(e) => patch({lunarMonth: e.target.value ? Number(e.target.value) : ''})}
                                    aria-label="农历月份"
                                >
                                    <option value="">月</option>
                                    {LUNAR_MONTH_OPTIONS.map((option) => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                    ))}
                                </select>
                                <select
                                    className="select reminder-lunar-select"
                                    value={form.lunarDay === '' ? '' : String(form.lunarDay)}
                                    onChange={(e) => patch({lunarDay: e.target.value ? Number(e.target.value) : ''})}
                                    aria-label="农历日期"
                                >
                                    <option value="">日</option>
                                    {LUNAR_DAY_OPTIONS.map((option) => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                    ))}
                                </select>
                                <label className="reminder-check">
                                    <input
                                        type="checkbox"
                                        checked={!!form.lunarLeap}
                                        onChange={(e) => patch({lunarLeap: e.target.checked})}
                                    />
                                    <span>闰月</span>
                                </label>
                            </div>
                            {form.lunarMonth && form.lunarDay ? (
                                <div className="field-hint">
                                    即：农历{lunarText(form.lunarMonth, form.lunarDay, form.lunarLeap)}，每年自动换算当年公历日期
                                </div>
                            ) : null}
                        </div>
                        <div className="reminder-field">
                            <span className="reminder-field-label">重复方式</span>
                            <div className="field-hint">每年（农历日期固定）</div>
                        </div>
                    </>
                ) : (
                    <>
                        <div className="reminder-field">
                            <label htmlFor="reminder-event-date">事件日期</label>
                            <input
                                id="reminder-event-date"
                                type="date"
                                className="input reminder-date-input"
                                value={form.eventDate}
                                onChange={(e) => patch({eventDate: e.target.value})}
                            />
                        </div>
                        <div className="reminder-field">
                            <label htmlFor="reminder-type">重复方式</label>
                            <select
                                id="reminder-type"
                                className="select reminder-date-input"
                                value={form.type || ''}
                                onChange={(e) => patch({type: e.target.value})}
                            >
                                <option value="">单次</option>
                                {TYPE_OPTIONS.map((option) => (
                                    <option key={option.value} value={option.value}>{option.label}</option>
                                ))}
                            </select>
                        </div>
                    </>
                )}

                <div className="reminder-field">
                    <span className="reminder-field-label">接下来</span>
                    {preview.length ? (
                        <div className="reminder-preview">
                            {preview.map((entry, index) => (
                                <div
                                    key={`${entry.date}-${index}`}
                                    className={index === 0 ? 'primary' : ''}
                                >
                                    {previewText(entry)}
                                </div>
                            ))}
                        </div>
                    ) : (
                        <div className="field-hint">{previewHint}</div>
                    )}
                </div>

                <div className="reminder-field">
                    <label htmlFor="reminder-time">提醒时刻</label>
                    <input
                        id="reminder-time"
                        type="time"
                        className="input reminder-time-input"
                        value={form.remindAt}
                        onChange={(e) => patch({remindAt: e.target.value})}
                        step={300}
                    />
                </div>

                <div className="reminder-field">
                    <span className="reminder-field-label">提前提醒</span>
                    <div className="reminder-offsets">
                        {offsetOptions.map((option) => {
                            const checked = (form.offsets || []).includes(option.value);
                            return (
                                <label key={option.value} className="reminder-check reminder-offset-item">
                                    <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={(e) => toggleOffset(option.value, e.target.checked)}
                                    />
                                    <span>{option.label}</span>
                                </label>
                            );
                        })}
                    </div>
                    <div className="reminder-inline reminder-custom-offset">
                        <input
                            type="number"
                            className="input"
                            min={1}
                            max={3650}
                            step={1}
                            placeholder="自定义天数"
                            value={form.customOffset}
                            onChange={(e) => patch({customOffset: e.target.value})}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    addCustomOffset();
                                }
                            }}
                        />
                        <button
                            type="button"
                            className="btn"
                            onClick={addCustomOffset}
                            disabled={!form.customOffset}
                        >
                            添加
                        </button>
                    </div>
                    <div className="field-hint">可多选；同一天只触发一次提醒</div>
                </div>

                <label className="reminder-check reminder-enable">
                    <input
                        type="checkbox"
                        checked={!!form.enabled}
                        onChange={(e) => patch({enabled: e.target.checked})}
                    />
                    <span>启用提醒</span>
                </label>

                {error ? <div className="form-error">{error}</div> : null}
            </div>
        </Modal>
    );
}

export default function RemindersPage({status, onBack}) {
    const [file, setFile] = useState(emptyReminderFile());
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [syncWarning, setSyncWarning] = useState('');
    const [keyword, setKeyword] = useState('');
    const [typeFilter, setTypeFilter] = useState('');
    const [enabledFilter, setEnabledFilter] = useState('');
    const [scope, setScope] = useState('');
    const [menuId, setMenuId] = useState('');
    const [editor, setEditor] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const fileRef = useRef(emptyReminderFile());

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3600);
        return () => window.clearTimeout(timer);
    }, [message]);

    useAndroidBack(() => {
        if (menuId) {
            setMenuId('');
            return true;
        }
        return false;
    }, {enabled: !!menuId});

    const cacheWrite = useCallback(async (data) => {
        try {
            await api.cacheSet(REMINDERS_CACHE, JSON.stringify(data));
        } catch {
            /* 本机缓存失败不影响主流程 */
        }
    }, []);

    const pushRemote = useCallback(async (data) => {
        try {
            await api.writeText(REMINDERS_SIDECAR, JSON.stringify(data));
            setOffline(false);
            setSyncWarning('');
            return true;
        } catch (err) {
            setSyncWarning(`已保存到本机，暂未同步到百度网盘：${errorText(err)}`);
            return false;
        }
    }, []);

    const persist = useCallback(async (next) => {
        const normalized = normalizeReminderFile(next);
        normalized.updatedAt = Date.now();
        fileRef.current = normalized;
        setFile(normalized);
        await cacheWrite(normalized);
        const synced = await pushRemote(normalized);
        return {data: normalized, synced};
    }, [cacheWrite, pushRemote]);

    const load = useCallback(async (forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        let cached = null;
        try {
            const rawCache = await api.cacheGet(REMINDERS_CACHE);
            if (rawCache) cached = normalizeReminderFile(rawCache);
        } catch {
            /* 忽略本机缓存读取失败 */
        }
        if (cached) {
            fileRef.current = cached;
            setFile(cached);
        }
        if (!forceRemote && cached) {
            setOffline(false);
            return;
        }
        setLoading(true);
        try {
            const raw = await readCloudText(REMINDERS_SIDECAR, REMINDERS_SIDECAR_LEGACY);
            let remote = emptyReminderFile();
            if (raw != null && String(raw).trim()) {
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch {
                    throw new Error('网盘提醒文件格式错误');
                }
                remote = normalizeReminderFile(parsed);
            }
            let chosen = remote;
            const cachedTs = Number(cached?.updatedAt || 0);
            const remoteTs = Number(remote?.updatedAt || 0);
            if (cached && cachedTs > remoteTs) {
                chosen = cached;
                try {
                    await api.writeText(REMINDERS_SIDECAR, JSON.stringify(chosen));
                    setSyncWarning('');
                } catch (err) {
                    setSyncWarning(`已读取本机较新提醒，暂未同步到百度网盘：${errorText(err)}`);
                }
            } else {
                setSyncWarning('');
            }
            fileRef.current = chosen;
            setFile(chosen);
            setOffline(false);
            setError('');
            await cacheWrite(chosen);
        } catch (err) {
            if (cached) {
                fileRef.current = cached;
                setFile(cached);
                setOffline(true);
                setError(`无法访问百度网盘，已加载本机缓存提醒：${errorText(err)}`);
            } else {
                fileRef.current = emptyReminderFile();
                setFile(emptyReminderFile());
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
        }
    }, [status?.authorized, cacheWrite]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            fileRef.current = emptyReminderFile();
            setFile(emptyReminderFile());
            setEditor(null);
            setConfirm(null);
            setError('');
            setOffline(false);
            setSyncWarning('');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const saveReminder = async (payload) => {
        const current = fileRef.current;
        const existing = payload.id ? current.items.find((item) => item.id === payload.id) : null;
        const now = Date.now();
        const id = payload.id || newId();
        const item = normalizeReminder({
            ...payload,
            id,
            createdAt: existing?.createdAt || now,
            updatedAt: now,
        });
        const items = existing
            ? current.items.map((row) => (row.id === id ? item : row))
            : [...current.items, item];
        const {synced} = await persist({...current, items});
        setEditor(null);
        setMessage(synced
            ? (existing ? '已保存修改' : '已创建提醒')
            : '已保存到本机（待联网同步）');
    };

    const toggleEnabled = async (item) => {
        setMenuId('');
        const now = Date.now();
        const updated = normalizeReminder({
            ...item,
            enabled: !item.enabled,
            createdAt: item.createdAt,
            updatedAt: now,
        });
        const items = fileRef.current.items.map((row) => (row.id === item.id ? updated : row));
        const {synced} = await persist({...fileRef.current, items});
        setMessage(synced
            ? (updated.enabled ? '已启用提醒' : '已停用提醒')
            : '已保存到本机（待联网同步）');
    };

    const deleteReminder = async (item) => {
        const items = fileRef.current.items.filter((row) => row.id !== item.id);
        const {synced} = await persist({...fileRef.current, items});
        setConfirm(null);
        setMessage(synced ? '已删除提醒' : '已在本机删除（待联网同步）');
    };

    const today = todayDate();
    const allViews = file.items.map((row) => {
        const view = reminderView(row, today);
        return {...view, status: statusLabel(row, view)};
    });
    const todayCount = allViews.filter((view) => view.countdownDays === 0).length;
    const weekCount = allViews.filter((view) => (
        Number.isInteger(view.countdownDays) && view.countdownDays >= 0 && view.countdownDays <= 7
    )).length;
    const dueCount = allViews.filter((view) => view.dueToday).length;

    const kw = keyword.trim().toLowerCase();
    const visibleViews = allViews.filter((view) => {
        const row = view.row;
        if (kw) {
            const haystack = `${row.title || ''} ${row.description || ''}`.toLowerCase();
            if (!haystack.includes(kw)) return false;
        }
        if (typeFilter) {
            const kind = normalizeType(row.type);
            if (typeFilter === 'single') {
                if (kind !== '') return false;
            } else if (kind !== typeFilter) {
                return false;
            }
        }
        if (enabledFilter === 'enabled' && !row.enabled) return false;
        if (enabledFilter === 'disabled' && row.enabled) return false;
        if (scope === 'today' && view.countdownDays !== 0) return false;
        if (scope === 'week' && !(Number.isInteger(view.countdownDays) && view.countdownDays >= 0 && view.countdownDays <= 7)) {
            return false;
        }
        if (scope === 'overdue' && !view.expired) return false;
        return true;
    }).sort((a, b) => {
        if (a.row.enabled !== b.row.enabled) return a.row.enabled ? -1 : 1;
        if (!a.next && b.next) return 1;
        if (a.next && !b.next) return -1;
        if (a.next && b.next) {
            const diff = a.next.getTime() - b.next.getTime();
            if (diff !== 0) return diff;
        }
        return (b.row.updatedAt || 0) - (a.row.updatedAt || 0);
    });

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>提醒</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                    {onBack ? <button className="btn" onClick={onBack}>返回</button> : null}
                </div>
            </div>
        );
    }

    return (
        <div className="page-pad reminders-page">
            <div className="page-header reminders-header">
                <div className="reminders-header-main">
                    <button className="btn reminders-back-btn" onClick={onBack} aria-label="返回">
                        ← 返回
                    </button>
                    <div>
                        <h2>提醒</h2>
                        <p className="muted reminders-header-desc">
                            生日、纪念日与待办提醒保存在百度网盘 <code>{REMINDERS_SIDECAR}</code>，支持农历与多次提前提醒；本机保留缓存，不发送邮件。
                        </p>
                    </div>
                </div>
                <div className="reminders-header-actions">
                    <button className="btn" onClick={() => load(true)} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </button>
                    <button
                        className="btn primary"
                        onClick={() => setEditor({item: null})}
                    >
                        新建提醒
                    </button>
                </div>
            </div>

            <div className="reminders-toolbar">
                <div className="reminders-search">
                    <span className="reminders-search-icon" aria-hidden="true">⌕</span>
                    <input
                        className="input"
                        value={keyword}
                        onChange={(e) => setKeyword(e.target.value)}
                        placeholder="搜索标题或备注"
                        aria-label="搜索标题或备注"
                    />
                    {keyword ? (
                        <button
                            className="reminders-search-clear"
                            onClick={() => setKeyword('')}
                            aria-label="清空搜索"
                        >
                            ×
                        </button>
                    ) : null}
                </div>
                <select
                    className="select reminders-filter"
                    value={typeFilter}
                    onChange={(e) => setTypeFilter(e.target.value)}
                    aria-label="按重复方式筛选"
                >
                    <option value="">全部重复</option>
                    {TYPE_FILTER_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                </select>
                <select
                    className="select reminders-filter"
                    value={enabledFilter}
                    onChange={(e) => setEnabledFilter(e.target.value)}
                    aria-label="按启用状态筛选"
                >
                    <option value="">全部状态</option>
                    <option value="enabled">已启用</option>
                    <option value="disabled">已停用</option>
                </select>
                <select
                    className="select reminders-filter"
                    value={scope}
                    onChange={(e) => setScope(e.target.value)}
                    aria-label="按范围筛选"
                >
                    <option value="">全部范围</option>
                    <option value="today">今天</option>
                    <option value="week">7 天内</option>
                    <option value="overdue">已过期</option>
                </select>
            </div>

            <div className="reminders-summary muted small">
                共 {file.items.length} 条 · 今天 {todayCount} 条 · 7 天内 {weekCount} 条
                {dueCount ? ` · 今日触发 ${dueCount} 条` : ''}
                {visibleViews.length !== allViews.length ? ` · 当前显示 ${visibleViews.length} 条` : ''}
            </div>

            {offline ? <div className="banner warn">离线缓存模式：提醒列表来自本机缓存，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error">{error}</div> : null}
            {syncWarning ? <div className="banner warn">{syncWarning}</div> : null}
            {message ? <div className="banner info">{message}</div> : null}

            {loading && file.items.length === 0 ? (
                <div className="reminders-empty card">
                    <span className="spinner"/>
                    <div className="reminders-empty-title">正在加载提醒…</div>
                </div>
            ) : visibleViews.length === 0 ? (
                <div className="reminders-empty card">
                    {file.items.length > 0 ? (
                        <>
                            <div className="reminders-empty-icon">⏰</div>
                            <div className="reminders-empty-title">没有符合条件的提醒</div>
                            <div className="muted small">更换搜索关键词或清空筛选条件</div>
                            <button
                                className="btn primary"
                                onClick={() => {
                                    setKeyword('');
                                    setTypeFilter('');
                                    setEnabledFilter('');
                                    setScope('');
                                }}
                            >
                                清空筛选
                            </button>
                        </>
                    ) : (
                        <>
                            <div className="reminders-empty-icon">⏰</div>
                            <div className="reminders-empty-title">还没有提醒</div>
                            <div className="muted small">创建生日、纪念日或待办提醒，支持农历与重复提醒</div>
                            <button
                                className="btn primary"
                                onClick={() => setEditor({item: null})}
                            >
                                新建提醒
                            </button>
                        </>
                    )}
                </div>
            ) : (
                <div className="reminder-list card flush">
                    {visibleViews.map((view) => {
                        const row = view.row;
                        const menuOpen = menuId === row.id;
                        const countdown = countdownLabel(view.countdownDays, view);
                        const nextText = view.next
                            ? `${view.nextOccurrenceDate} ${weekdayLabel(view.next)}`
                            : (view.expired ? '已过期' : (row.lunar ? '未来 400 天内无对应农历日期' : '—'));
                        return (
                            <div key={row.id} className={`reminder-row ${row.enabled ? '' : 'is-disabled'}`}>
                                <div className="reminder-main">
                                    <div className="reminder-title-line">
                                        <span className="reminder-title">{row.title || '未命名提醒'}</span>
                                        <span className={`reminder-countdown reminder-countdown-${view.countdownDays === 0 ? 'today' : view.countdownDays === 1 ? 'tomorrow' : (Number.isInteger(view.countdownDays) && view.countdownDays > 0 ? 'future' : 'muted')}`}>
                                            {countdown}
                                        </span>
                                    </div>
                                    {row.description ? (
                                        <div className="reminder-desc">{row.description}</div>
                                    ) : null}
                                    <div className="reminder-tags">
                                        {row.lunar ? (
                                            <span className="pill reminder-tag">
                                                农历{lunarText(row.lunarMonth, row.lunarDay, row.lunarLeap)} · 每年
                                            </span>
                                        ) : (
                                            <span className="pill reminder-tag">{repeatLabel(row)}</span>
                                        )}
                                        <span className="pill reminder-tag">{offsetLabel(view.offsets)}</span>
                                        {view.dueToday ? <span className="pill ok reminder-tag">{view.status}</span> : null}
                                        {!row.enabled ? <span className="pill reminder-tag">{view.status}</span> : null}
                                    </div>
                                    <div className="reminder-meta muted small">
                                        下次：{nextText}
                                        <span className="reminder-meta-dot">·</span>
                                        {row.remindAt || '09:00'} 提醒
                                    </div>
                                </div>
                                <div className="reminder-side">
                                    <label className="reminder-enable-toggle">
                                        <input
                                            type="checkbox"
                                            checked={!!row.enabled}
                                            onChange={() => toggleEnabled(row)}
                                            aria-label={`${row.enabled ? '停用' : '启用'}提醒「${row.title}」`}
                                        />
                                        <span>{row.enabled ? '已启用' : '已停用'}</span>
                                    </label>
                                    <div className="reminder-action">
                                        <button
                                            className="reminder-more-btn"
                                            onClick={() => setMenuId(menuOpen ? '' : row.id)}
                                            aria-label="提醒操作"
                                            title="提醒操作"
                                        >
                                            ⋯
                                        </button>
                                        {menuOpen ? (
                                            <div className="reminder-menu">
                                                <button
                                                    onClick={() => {
                                                        setMenuId('');
                                                        setEditor({item: row});
                                                    }}
                                                >
                                                    编辑提醒
                                                </button>
                                                <button
                                                    className="danger"
                                                    onClick={() => {
                                                        setMenuId('');
                                                        setConfirm({item: row});
                                                    }}
                                                >
                                                    删除提醒
                                                </button>
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {menuId ? (
                <div className="reminder-menu-mask" onClick={() => setMenuId('')}/>
            ) : null}

            <ReminderEditorModal
                open={!!editor}
                item={editor?.item || null}
                onClose={() => setEditor(null)}
                onSave={saveReminder}
            />

            <ConfirmModal
                open={!!confirm}
                title="删除提醒"
                message={confirm ? `确定删除提醒「${confirm.item.title || '未命名提醒'}」？` : ''}
                confirmText="删除"
                danger
                onCancel={() => setConfirm(null)}
                onConfirm={async () => {
                    try {
                        if (confirm?.item) await deleteReminder(confirm.item);
                    } catch (err) {
                        setConfirm(null);
                        setError(errorText(err));
                    }
                }}
            />
        </div>
    );
}
