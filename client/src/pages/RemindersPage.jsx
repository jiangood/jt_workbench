import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import NotificationsNoneOutlinedIcon from '@mui/icons-material/NotificationsNoneOutlined';
import SearchOutlinedIcon from '@mui/icons-material/SearchOutlined';
import {api, errorText} from '../api.js';
import {readCloudText} from '../cloudData.js';
import {newId} from '../notes.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';
import {BackSelect, BackSelectField} from '../components/BackSelect.jsx';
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
                    <Button color="inherit" onClick={onClose} disabled={saving}>取消</Button>
                    <Button variant="contained" onClick={submit} disabled={saving}>
                        {saving ? '保存中…' : '保存'}
                    </Button>
                </>
            )}
        >
            <div className="reminder-form">
                <TextField
                    className="jt-input"
                    label="标题"
                    value={form.title}
                    onChange={(event) => patch({title: event.target.value || ''})}
                    placeholder="例如：妈妈生日"
                    slotProps={{
                        inputLabel: {shrink: true},
                        htmlInput: {maxLength: 80},
                    }}
                />
                <TextField
                    className="jt-input"
                    label="备注"
                    multiline
                    minRows={2}
                    value={form.description}
                    onChange={(event) => patch({description: event.target.value || ''})}
                    placeholder="备注（可选）"
                    slotProps={{inputLabel: {shrink: true}}}
                />
                <ToggleButtonGroup
                    className="reminder-segment"
                    exclusive
                    value={form.lunar ? 'lunar' : 'solar'}
                    onChange={(event, value) => {
                        if (value === 'lunar') patch({lunar: true, type: 'yearly'});
                        else if (value === 'solar') patch({lunar: false, type: ''});
                    }}
                    aria-label="历法"
                >
                    <ToggleButton value="solar">公历</ToggleButton>
                    <ToggleButton value="lunar">农历</ToggleButton>
                </ToggleButtonGroup>

                {form.lunar ? (
                    <>
                        <div className="reminder-inline">
                            <BackSelectField
                                className="jt-select reminder-lunar-select"
                                label="农历月份"
                                value={form.lunarMonth === '' ? '' : String(form.lunarMonth)}
                                onChange={(e) => patch({lunarMonth: e.target.value ? Number(e.target.value) : ''})}
                                slotProps={{
                                    inputLabel: {shrink: true},
                                    select: {displayEmpty: true},
                                }}
                            >
                                <MenuItem value="">月</MenuItem>
                                {LUNAR_MONTH_OPTIONS.map((option) => (
                                    <MenuItem key={option.value} value={String(option.value)}>{option.label}</MenuItem>
                                ))}
                            </BackSelectField>
                            <BackSelectField
                                className="jt-select reminder-lunar-select"
                                label="农历日期"
                                value={form.lunarDay === '' ? '' : String(form.lunarDay)}
                                onChange={(e) => patch({lunarDay: e.target.value ? Number(e.target.value) : ''})}
                                slotProps={{
                                    inputLabel: {shrink: true},
                                    select: {displayEmpty: true},
                                }}
                            >
                                <MenuItem value="">日</MenuItem>
                                {LUNAR_DAY_OPTIONS.map((option) => (
                                    <MenuItem key={option.value} value={String(option.value)}>{option.label}</MenuItem>
                                ))}
                            </BackSelectField>
                            <FormControlLabel
                                className="jt-checkbox"
                                control={(
                                    <Checkbox
                                        checked={!!form.lunarLeap}
                                        onChange={(e) => patch({lunarLeap: e.target.checked})}
                                    />
                                )}
                                label="闰月"
                            />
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
                        <TextField
                            type="date"
                            className="jt-input reminder-date-input"
                            label="事件日期"
                            value={form.eventDate}
                            onChange={(e) => patch({eventDate: e.target.value || ''})}
                            slotProps={{inputLabel: {shrink: true}}}
                        />
                        <BackSelectField
                            className="jt-select reminder-date-input"
                            label="重复方式"
                            value={form.type || ''}
                            onChange={(e) => patch({type: e.target.value || ''})}
                            slotProps={{
                                inputLabel: {shrink: true},
                                select: {displayEmpty: true},
                            }}
                        >
                            <MenuItem value="">单次</MenuItem>
                            {TYPE_OPTIONS.map((option) => (
                                <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>
                            ))}
                        </BackSelectField>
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

                <TextField
                    type="time"
                    className="jt-input reminder-time-input"
                    label="提醒时刻"
                    value={form.remindAt}
                    onChange={(e) => patch({remindAt: e.target.value || ''})}
                    slotProps={{inputLabel: {shrink: true}}}
                />

                <div className="reminder-preview-block">
                    <span className="reminder-field-label">提前提醒</span>
                    <div className="reminder-offsets">
                        {offsetOptions.map((option) => {
                            const checked = (form.offsets || []).includes(option.value);
                            return (
                                <FormControlLabel
                                    key={option.value}
                                    className="jt-checkbox reminder-offset-item"
                                    control={(
                                        <Checkbox
                                            checked={checked}
                                            onChange={(e) => toggleOffset(option.value, e.target.checked)}
                                        />
                                    )}
                                    label={option.label}
                                />
                            );
                        })}
                    </div>
                    <div className="reminder-inline reminder-custom-offset">
                        <TextField
                            type="number"
                            className="jt-input"
                            placeholder="自定义天数"
                            value={form.customOffset}
                            onChange={(e) => patch({customOffset: e.target.value || ''})}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    addCustomOffset();
                                }
                            }}
                            slotProps={{htmlInput: {min: 1, max: 3650, step: 1, 'aria-label': '自定义提前天数'}}}
                        />
                        <Button
                            variant="outlined"
                            size="small"
                            onClick={addCustomOffset}
                            disabled={!form.customOffset}
                        >
                            添加
                        </Button>
                    </div>
                    <div className="field-hint">可多选；同一天只触发一次提醒</div>
                </div>

                <List className="reminder-enable-list">
                    <ListItem
                        disableGutters
                        secondaryAction={(
                            <Switch
                                edge="end"
                                checked={!!form.enabled}
                                onChange={(e) => patch({enabled: e.target.checked})}
                                slotProps={{input: {'aria-label': '启用提醒'}}}
                            />
                        )}
                    >
                        <ListItemText primary="启用提醒"/>
                    </ListItem>
                </List>

                {error ? <div className="form-error" role="alert">{error}</div> : null}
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
    const [menuAnchor, setMenuAnchor] = useState(null);
    const [editor, setEditor] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const fileRef = useRef(emptyReminderFile());

    const closeMenu = () => {
        setMenuId('');
        setMenuAnchor(null);
    };

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3600);
        return () => window.clearTimeout(timer);
    }, [message]);

    useAndroidBack(() => {
        if (menuId) {
            closeMenu();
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
        closeMenu();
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
                        {onBack ? <Button variant="outlined" size="small" onClick={onBack}>返回</Button> : null}
                    </div>
                </div>
        );
    }

    return (
        <div className="page-pad reminders-page">
            <div className="page-header reminders-header">
                <div className="reminders-header-main">
                    <Button
                        variant="text"
                        size="small"
                        className="reminders-back-btn"
                        onClick={onBack}
                        aria-label="返回"
                        startIcon={<ChevronLeftIcon/>}
                    >
                        返回
                    </Button>
                    <div>
                        <h2>提醒</h2>
                        <p className="muted reminders-header-desc">
                            生日、纪念日与待办提醒保存在百度网盘 <code>{REMINDERS_SIDECAR}</code>，支持农历与多次提前提醒；本机保留缓存，不发送邮件。
                        </p>
                    </div>
                </div>
                <div className="reminders-header-actions">
                    <Button variant="outlined" size="small" onClick={() => load(true)} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </Button>
                    <Button variant="contained" size="small" onClick={() => setEditor({item: null})}>
                        新建提醒
                    </Button>
                </div>
            </div>

            <div className="reminders-toolbar">
                <TextField
                    className="jt-searchbar reminders-search"
                    value={keyword}
                    onChange={(event) => setKeyword(event.target.value || '')}
                    placeholder="搜索标题或备注"
                    slotProps={{
                        htmlInput: {'aria-label': '搜索标题或备注'},
                        input: {
                            startAdornment: (
                                <InputAdornment position="start">
                                    <SearchOutlinedIcon fontSize="small"/>
                                </InputAdornment>
                            ),
                        },
                    }}
                />
                <BackSelect
                    className="jt-select reminders-filter"
                    size="small"
                    displayEmpty
                    value={typeFilter}
                    onChange={(event) => setTypeFilter(event.target.value || '')}
                    inputProps={{'aria-label': '按重复方式筛选'}}
                >
                    <MenuItem value="">全部重复</MenuItem>
                    {TYPE_FILTER_OPTIONS.map((option) => (
                        <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>
                    ))}
                </BackSelect>
                <BackSelect
                    className="jt-select reminders-filter"
                    size="small"
                    displayEmpty
                    value={enabledFilter}
                    onChange={(event) => setEnabledFilter(event.target.value || '')}
                    inputProps={{'aria-label': '按启用状态筛选'}}
                >
                    <MenuItem value="">全部状态</MenuItem>
                    <MenuItem value="enabled">已启用</MenuItem>
                    <MenuItem value="disabled">已停用</MenuItem>
                </BackSelect>
                <BackSelect
                    className="jt-select reminders-filter"
                    size="small"
                    displayEmpty
                    value={scope}
                    onChange={(event) => setScope(event.target.value || '')}
                    inputProps={{'aria-label': '按范围筛选'}}
                >
                    <MenuItem value="">全部范围</MenuItem>
                    <MenuItem value="today">今天</MenuItem>
                    <MenuItem value="week">7 天内</MenuItem>
                    <MenuItem value="overdue">已过期</MenuItem>
                </BackSelect>
            </div>

            <div className="reminders-summary muted small">
                共 {file.items.length} 条 · 今天 {todayCount} 条 · 7 天内 {weekCount} 条
                {dueCount ? ` · 今日触发 ${dueCount} 条` : ''}
                {visibleViews.length !== allViews.length ? ` · 当前显示 ${visibleViews.length} 条` : ''}
            </div>

            {offline ? <div className="banner warn" role="status">离线缓存模式：提醒列表来自本机缓存，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {syncWarning ? <div className="banner warn" role="status">{syncWarning}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}

            {loading && file.items.length === 0 ? (
                <div className="list-state list-state-card">
                    <CircularProgress size={24} aria-hidden="true"/>
                    <span>正在加载提醒…</span>
                </div>
            ) : visibleViews.length === 0 ? (
                <div className="list-state list-state-card">
                    <NotificationsNoneOutlinedIcon className="list-state-icon" aria-hidden="true"/>
                    {file.items.length > 0 ? (
                        <>
                            <div className="list-state-title">没有符合条件的提醒</div>
                            <div className="muted small">更换搜索关键词或清空筛选条件</div>
                            <Button
                                variant="contained"
                                size="small"
                                onClick={() => {
                                    setKeyword('');
                                    setTypeFilter('');
                                    setEnabledFilter('');
                                    setScope('');
                                }}
                            >
                                清空筛选
                            </Button>
                        </>
                    ) : (
                        <>
                            <div className="list-state-title">还没有提醒</div>
                            <div className="muted small">创建生日、纪念日或待办提醒，支持农历与重复提醒</div>
                            <Button
                                variant="contained"
                                size="small"
                                onClick={() => setEditor({item: null})}
                            >
                                新建提醒
                            </Button>
                        </>
                    )}
                </div>
            ) : (
                <List className="reminder-list">
                    {visibleViews.map((view) => {
                        const row = view.row;
                        const menuOpen = menuId === row.id;
                        const countdown = countdownLabel(view.countdownDays, view);
                        const nextText = view.next
                            ? `${view.nextOccurrenceDate} ${weekdayLabel(view.next)}`
                            : (view.expired ? '已过期' : (row.lunar ? '未来 400 天内无对应农历日期' : '—'));
                        const countdownColor = view.countdownDays === 0
                            ? 'error'
                            : (view.countdownDays === 1 ? 'warning' : 'default');
                        return (
                            <ListItem
                                key={row.id}
                                alignItems="flex-start"
                                className={row.enabled ? 'reminder-row' : 'reminder-row is-disabled'}
                            >
                                <div className="reminder-main">
                                    <div className="reminder-title-line">
                                        <h3 className="reminder-title">{row.title || '未命名提醒'}</h3>
                                        <Chip size="small" color={countdownColor} label={countdown}/>
                                    </div>
                                    {row.description ? (
                                        <p className="reminder-desc">{row.description}</p>
                                    ) : null}
                                    <div className="reminder-tags">
                                        <Chip
                                            size="small"
                                            className="jt-badge-text"
                                            label={row.lunar
                                                ? `农历${lunarText(row.lunarMonth, row.lunarDay, row.lunarLeap)} · 每年`
                                                : repeatLabel(row)}
                                        />
                                        <Chip size="small" className="jt-badge-text" label={offsetLabel(view.offsets)}/>
                                        {view.dueToday
                                            ? <Chip size="small" color="success" label={view.status}/>
                                            : null}
                                        {!row.enabled
                                            ? <Chip size="small" color="default" label={view.status}/>
                                            : null}
                                    </div>
                                    <p className="reminder-meta">
                                        下次：{nextText} · {row.remindAt || '09:00'} 提醒
                                    </p>
                                </div>
                                <div className="reminder-side">
                                    <Switch
                                        size="small"
                                        checked={!!row.enabled}
                                        onChange={() => toggleEnabled(row)}
                                        slotProps={{input: {'aria-label': `${row.enabled ? '停用' : '启用'}提醒「${row.title}」`}}}
                                    />
                                    <IconButton
                                        size="small"
                                        className="jt-more-btn"
                                        onClick={(event) => {
                                            if (menuOpen) {
                                                closeMenu();
                                            } else {
                                                setMenuId(row.id);
                                                setMenuAnchor(event.currentTarget);
                                            }
                                        }}
                                        aria-label="提醒操作"
                                        title="提醒操作"
                                    >
                                        <MoreHorizIcon/>
                                    </IconButton>
                                </div>
                            </ListItem>
                        );
                    })}
                </List>
            )}

            <Menu
                open={!!menuRow}
                anchorEl={menuAnchor}
                onClose={closeMenu}
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
            >
                {menuRow ? (
                    <>
                        <Box sx={{px: 2, py: 1, maxWidth: 240}}>
                            <Typography variant="subtitle2" noWrap>{menuRow.title || '提醒操作'}</Typography>
                        </Box>
                        <Divider/>
                        <MenuItem
                            onClick={() => {
                                const row = menuRow;
                                closeMenu();
                                if (row) setEditor({item: row});
                            }}
                        >
                            编辑提醒
                        </MenuItem>
                        <MenuItem
                            sx={{color: 'error.main'}}
                            onClick={() => {
                                const row = menuRow;
                                closeMenu();
                                if (row) setConfirm({item: row});
                            }}
                        >
                            删除提醒
                        </MenuItem>
                        <MenuItem onClick={closeMenu}>取消</MenuItem>
                    </>
                ) : null}
            </Menu>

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
