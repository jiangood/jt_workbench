import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
    IonActionSheet,
    IonBadge,
    IonButton,
    IonCheckbox,
    IonIcon,
    IonInput,
    IonItem,
    IonLabel,
    IonList,
    IonSearchbar,
    IonSegment,
    IonSegmentButton,
    IonSelect,
    IonSelectOption,
    IonSpinner,
    IonTextarea,
    IonToggle,
} from '@ionic/react';
import {chevronBackOutline, ellipsisHorizontal, notificationsOutline} from 'ionicons/icons';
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
                    <IonButton fill="clear" color="medium" onClick={onClose} disabled={saving}>取消</IonButton>
                    <IonButton onClick={submit} disabled={saving}>
                        {saving ? '保存中…' : '保存'}
                    </IonButton>
                </>
            )}
        >
            <div className="reminder-form">
                <IonInput
                    className="jt-input"
                    fill="outline"
                    label="标题"
                    labelPlacement="stacked"
                    value={form.title}
                    onIonInput={(event) => patch({title: event.detail.value || ''})}
                    placeholder="例如：妈妈生日"
                    maxlength={80}
                />
                <IonTextarea
                    className="jt-input"
                    fill="outline"
                    label="备注"
                    labelPlacement="stacked"
                    autoGrow
                    value={form.description}
                    onIonInput={(event) => patch({description: event.detail.value || ''})}
                    placeholder="备注（可选）"
                    rows={2}
                />
                <IonSegment
                    className="reminder-segment"
                    value={form.lunar ? 'lunar' : 'solar'}
                    onIonChange={(event) => {
                        if (event.detail.value === 'lunar') patch({lunar: true, type: 'yearly'});
                        else patch({lunar: false, type: ''});
                    }}
                    aria-label="历法"
                >
                    <IonSegmentButton value="solar"><IonLabel>公历</IonLabel></IonSegmentButton>
                    <IonSegmentButton value="lunar"><IonLabel>农历</IonLabel></IonSegmentButton>
                </IonSegment>

                {form.lunar ? (
                    <>
                        <div className="reminder-inline">
                            <IonSelect
                                className="jt-select reminder-lunar-select"
                                fill="outline"
                                label="农历月份"
                                labelPlacement="stacked"
                                value={form.lunarMonth === '' ? '' : String(form.lunarMonth)}
                                onIonChange={(e) => patch({lunarMonth: e.detail.value ? Number(e.detail.value) : ''})}
                                interface="popover"
                            >
                                <IonSelectOption value="">月</IonSelectOption>
                                {LUNAR_MONTH_OPTIONS.map((option) => (
                                    <IonSelectOption key={option.value} value={option.value}>{option.label}</IonSelectOption>
                                ))}
                            </IonSelect>
                            <IonSelect
                                className="jt-select reminder-lunar-select"
                                fill="outline"
                                label="农历日期"
                                labelPlacement="stacked"
                                value={form.lunarDay === '' ? '' : String(form.lunarDay)}
                                onIonChange={(e) => patch({lunarDay: e.detail.value ? Number(e.detail.value) : ''})}
                                interface="popover"
                            >
                                <IonSelectOption value="">日</IonSelectOption>
                                {LUNAR_DAY_OPTIONS.map((option) => (
                                    <IonSelectOption key={option.value} value={option.value}>{option.label}</IonSelectOption>
                                ))}
                            </IonSelect>
                            <IonCheckbox
                                className="jt-checkbox"
                                checked={!!form.lunarLeap}
                                onIonChange={(e) => patch({lunarLeap: e.detail.checked})}
                            >闰月</IonCheckbox>
                        </div>
                        {form.lunarMonth && form.lunarDay ? (
                            <div className="field-hint">
                                即：农历{lunarText(form.lunarMonth, form.lunarDay, form.lunarLeap)}，每年自动换算当年公历日期
                            </div>
                        ) : null}
                        <div className="field-hint">重复方式：每年（农历日期固定）</div>
                    </>
                ) : (
                    <>
                        <IonInput
                            type="date"
                            className="jt-input reminder-date-input"
                            fill="outline"
                            label="事件日期"
                            labelPlacement="stacked"
                            value={form.eventDate}
                            onIonInput={(e) => patch({eventDate: e.detail.value || ''})}
                        />
                        <IonSelect
                            className="jt-select reminder-date-input"
                            fill="outline"
                            label="重复方式"
                            labelPlacement="stacked"
                            value={form.type || ''}
                            onIonChange={(e) => patch({type: e.detail.value || ''})}
                            interface="popover"
                        >
                            <IonSelectOption value="">单次</IonSelectOption>
                            {TYPE_OPTIONS.map((option) => (
                                <IonSelectOption key={option.value} value={option.value}>{option.label}</IonSelectOption>
                            ))}
                        </IonSelect>
                    </>
                )}

                <div className="reminder-preview-block">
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

                <IonInput
                    type="time"
                    className="jt-input reminder-time-input"
                    fill="outline"
                    label="提醒时刻"
                    labelPlacement="stacked"
                    value={form.remindAt}
                    onIonInput={(e) => patch({remindAt: e.detail.value || ''})}
                />

                <div className="reminder-preview-block">
                    <span className="reminder-field-label">提前提醒</span>
                    <div className="reminder-offsets">
                        {offsetOptions.map((option) => {
                            const checked = (form.offsets || []).includes(option.value);
                            return (
                                <IonCheckbox
                                    key={option.value}
                                    className="jt-checkbox reminder-offset-item"
                                    checked={checked}
                                    onIonChange={(e) => toggleOffset(option.value, e.detail.checked)}
                                >{option.label}</IonCheckbox>
                            );
                        })}
                    </div>
                    <div className="reminder-inline reminder-custom-offset">
                        <IonInput
                            type="number"
                            className="jt-input"
                            fill="outline"
                            min={1}
                            max={3650}
                            step={1}
                            placeholder="自定义天数"
                            value={form.customOffset}
                            onIonInput={(e) => patch({customOffset: e.detail.value || ''})}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    addCustomOffset();
                                }
                            }}
                        />
                        <IonButton
                            fill="outline"
                            size="small"
                            onClick={addCustomOffset}
                            disabled={!form.customOffset}
                        >
                            添加
                        </IonButton>
                    </div>
                    <div className="field-hint">可多选；同一天只触发一次提醒</div>
                </div>

                <IonList lines="none" className="reminder-enable-list">
                    <IonItem>
                        <IonLabel>启用提醒</IonLabel>
                        <IonToggle
                            slot="end"
                            checked={!!form.enabled}
                            onIonChange={(e) => patch({enabled: e.detail.checked})}
                            aria-label="启用提醒"
                        />
                    </IonItem>
                </IonList>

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

    const menuRow = menuId
        ? (visibleViews.find((view) => view.row.id === menuId)?.row || null)
        : null;

    if (!status?.authorized) {
        return (
                <div className="page-pad">
                    <div className="empty-panel">
                        <h2>提醒</h2>
                        <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                        {onBack ? <IonButton fill="outline" size="small" onClick={onBack}>返回</IonButton> : null}
                    </div>
                </div>
        );
    }

    return (
        <div className="page-pad reminders-page">
            <div className="page-header reminders-header">
                <div className="reminders-header-main">
                    <IonButton fill="clear" size="small" className="reminders-back-btn" onClick={onBack} aria-label="返回">
                        <IonIcon slot="start" icon={chevronBackOutline}/>
                        返回
                    </IonButton>
                    <div>
                        <h2>提醒</h2>
                        <p className="muted reminders-header-desc">
                            生日、纪念日与待办提醒保存在百度网盘 <code>{REMINDERS_SIDECAR}</code>，支持农历与多次提前提醒；本机保留缓存，不发送邮件。
                        </p>
                    </div>
                </div>
                <div className="reminders-header-actions">
                    <IonButton fill="outline" size="small" onClick={() => load(true)} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </IonButton>
                    <IonButton size="small" onClick={() => setEditor({item: null})}>
                        新建提醒
                    </IonButton>
                </div>
            </div>

            <div className="reminders-toolbar">
                <IonSearchbar
                    className="jt-searchbar reminders-search"
                    value={keyword}
                    onIonInput={(event) => setKeyword(event.detail.value || '')}
                    placeholder="搜索标题或备注"
                    debounce={0}
                    aria-label="搜索标题或备注"
                />
                <IonSelect
                    className="jt-select reminders-filter"
                    value={typeFilter}
                    onIonChange={(event) => setTypeFilter(event.detail.value || '')}
                    aria-label="按重复方式筛选"
                    interface="popover"
                >
                    <IonSelectOption value="">全部重复</IonSelectOption>
                    {TYPE_FILTER_OPTIONS.map((option) => (
                        <IonSelectOption key={option.value} value={option.value}>{option.label}</IonSelectOption>
                    ))}
                </IonSelect>
                <IonSelect
                    className="jt-select reminders-filter"
                    value={enabledFilter}
                    onIonChange={(event) => setEnabledFilter(event.detail.value || '')}
                    aria-label="按启用状态筛选"
                    interface="popover"
                >
                    <IonSelectOption value="">全部状态</IonSelectOption>
                    <IonSelectOption value="enabled">已启用</IonSelectOption>
                    <IonSelectOption value="disabled">已停用</IonSelectOption>
                </IonSelect>
                <IonSelect
                    className="jt-select reminders-filter"
                    value={scope}
                    onIonChange={(event) => setScope(event.detail.value || '')}
                    aria-label="按范围筛选"
                    interface="popover"
                >
                    <IonSelectOption value="">全部范围</IonSelectOption>
                    <IonSelectOption value="today">今天</IonSelectOption>
                    <IonSelectOption value="week">7 天内</IonSelectOption>
                    <IonSelectOption value="overdue">已过期</IonSelectOption>
                </IonSelect>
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
                <div className="list-state list-state-card">
                    <IonSpinner name="crescent"/>
                    <span>正在加载提醒…</span>
                </div>
            ) : visibleViews.length === 0 ? (
                <div className="list-state list-state-card">
                    <IonIcon icon={notificationsOutline} className="list-state-icon" aria-hidden="true"/>
                    {file.items.length > 0 ? (
                        <>
                            <div className="list-state-title">没有符合条件的提醒</div>
                            <div className="muted small">更换搜索关键词或清空筛选条件</div>
                            <IonButton
                                size="small"
                                onClick={() => {
                                    setKeyword('');
                                    setTypeFilter('');
                                    setEnabledFilter('');
                                    setScope('');
                                }}
                            >
                                清空筛选
                            </IonButton>
                        </>
                    ) : (
                        <>
                            <div className="list-state-title">还没有提醒</div>
                            <div className="muted small">创建生日、纪念日或待办提醒，支持农历与重复提醒</div>
                            <IonButton
                                size="small"
                                onClick={() => setEditor({item: null})}
                            >
                                新建提醒
                            </IonButton>
                        </>
                    )}
                </div>
            ) : (
                <IonList inset className="reminder-list">
                    {visibleViews.map((view) => {
                        const row = view.row;
                        const menuOpen = menuId === row.id;
                        const countdown = countdownLabel(view.countdownDays, view);
                        const nextText = view.next
                            ? `${view.nextOccurrenceDate} ${weekdayLabel(view.next)}`
                            : (view.expired ? '已过期' : (row.lunar ? '未来 400 天内无对应农历日期' : '—'));
                        const countdownColor = view.countdownDays === 0
                            ? 'danger'
                            : (view.countdownDays === 1 ? 'warning' : 'medium');
                        return (
                            <IonItem
                                key={row.id}
                                className={row.enabled ? 'reminder-row' : 'reminder-row is-disabled'}
                            >
                                <IonLabel className="ion-text-wrap reminder-main">
                                    <div className="reminder-title-line">
                                        <h3 className="reminder-title">{row.title || '未命名提醒'}</h3>
                                        <IonBadge color={countdownColor}>{countdown}</IonBadge>
                                    </div>
                                    {row.description ? (
                                        <p className="reminder-desc">{row.description}</p>
                                    ) : null}
                                    <div className="reminder-tags">
                                        <IonBadge color="light" className="jt-badge-text">
                                            {row.lunar
                                                ? `农历${lunarText(row.lunarMonth, row.lunarDay, row.lunarLeap)} · 每年`
                                                : repeatLabel(row)}
                                        </IonBadge>
                                        <IonBadge color="light" className="jt-badge-text">{offsetLabel(view.offsets)}</IonBadge>
                                        {view.dueToday ? <IonBadge color="success">{view.status}</IonBadge> : null}
                                        {!row.enabled ? <IonBadge color="medium">{view.status}</IonBadge> : null}
                                    </div>
                                    <p className="reminder-meta">
                                        下次：{nextText} · {row.remindAt || '09:00'} 提醒
                                    </p>
                                </IonLabel>
                                <div slot="end" className="reminder-side">
                                    <IonToggle
                                        checked={!!row.enabled}
                                        onIonChange={() => toggleEnabled(row)}
                                        aria-label={`${row.enabled ? '停用' : '启用'}提醒「${row.title}」`}
                                    />
                                    <IonButton
                                        fill="clear"
                                        color="medium"
                                        size="small"
                                        className="jt-more-btn"
                                        onClick={() => setMenuId(menuOpen ? '' : row.id)}
                                        aria-label="提醒操作"
                                        title="提醒操作"
                                    >
                                        <IonIcon slot="icon-only" icon={ellipsisHorizontal}/>
                                    </IonButton>
                                </div>
                            </IonItem>
                        );
                    })}
                </IonList>
            )}

            <IonActionSheet
                isOpen={!!menuRow}
                header={menuRow ? (menuRow.title || '提醒操作') : ''}
                buttons={menuRow ? [
                    {
                        text: '编辑提醒',
                        handler: () => {
                            const row = menuRow;
                            setMenuId('');
                            if (row) setEditor({item: row});
                        },
                    },
                    {
                        text: '删除提醒',
                        role: 'destructive',
                        handler: () => {
                            const row = menuRow;
                            setMenuId('');
                            if (row) setConfirm({item: row});
                        },
                    },
                    {text: '取消', role: 'cancel'},
                ] : []}
                onDidDismiss={() => setMenuId('')}
            />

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
