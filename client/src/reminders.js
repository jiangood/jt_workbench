import {Solar} from 'lunar-javascript';
import {newId} from './notes.js';
import {CLOUD_PATHS, LEGACY_CLOUD_PATHS} from './cloudData.js';

export const REMINDERS_SIDECAR = CLOUD_PATHS.reminders;
export const REMINDERS_SIDECAR_LEGACY = LEGACY_CLOUD_PATHS.reminders;
export const REMINDERS_CACHE = 'reminders_data';
export const REMINDERS_VERSION = 1;

export const TYPE_OPTIONS = [
    {value: 'daily', label: '每天'},
    {value: 'weekly', label: '每周'},
    {value: 'monthly', label: '每月'},
    {value: 'yearly', label: '每年'},
];

export const TYPE_LABELS = {
    '': '单次',
    daily: '每天',
    weekly: '每周',
    monthly: '每月',
    yearly: '每年',
};

export const OFFSET_OPTIONS = [
    {value: 30, label: '提前 30 天'},
    {value: 14, label: '提前 14 天'},
    {value: 7, label: '提前 1 周'},
    {value: 3, label: '提前 3 天'},
    {value: 1, label: '提前 1 天'},
    {value: 0, label: '当天'},
];

export const LUNAR_MONTHS = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
export const LUNAR_DAYS = [
    '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
];
export const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKAHEAD_DAYS = 400;
const PREVIEW_LOOKAHEAD_DAYS = 366 * 5;
const DEFAULT_REMIND_AT = '09:00';

export function normalizeType(value) {
    return String(value ?? '').trim().toLowerCase();
}

export function parseDateOnly(value) {
    const text = String(value ?? '').trim().slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
        date.getUTCFullYear() !== year
        || date.getUTCMonth() !== month - 1
        || date.getUTCDate() !== day
    ) {
        return null;
    }
    return date;
}

export function formatDateOnly(date) {
    if (!date || Number.isNaN(date.getTime())) return '';
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function todayDate() {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

export function addDays(date, days) {
    return new Date(date.getTime() + Number(days || 0) * DAY_MS);
}

export function daysBetween(from, to) {
    return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function weekdayLabel(date) {
    if (date instanceof Date) return WEEKDAYS[date.getUTCDay()] || '';
    const parsed = parseDateOnly(date);
    return parsed ? WEEKDAYS[parsed.getUTCDay()] || '' : '';
}

function parseOffsetsJson(raw) {
    const result = [];
    if (raw != null && String(raw).trim()) {
        for (const part of String(raw).split(',')) {
            const value = Number(String(part).trim());
            if (Number.isInteger(value) && value >= 0 && !result.includes(value)) {
                result.push(value);
            }
        }
    }
    return result;
}

export function parseOffsets(row) {
    let offsets = parseOffsetsJson(row?.remindOffsetsJson);
    if (!offsets.length && row?.remindOffsets != null && row?.remindOffsets !== '') {
        const single = Number(row.remindOffsets);
        if (Number.isInteger(single) && single >= 0) offsets = [single];
    }
    if (!offsets.length) offsets = [0];
    return offsets;
}

export function normalizeRemindAt(value) {
    const text = String(value ?? '').trim();
    if (!text) return DEFAULT_REMIND_AT;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) return null;
    return text;
}

export function normalizeReminder(value, options = {}) {
    const data = value && typeof value === 'object' ? value : {};
    const lunar = !!data.lunar;
    const kind = lunar ? 'yearly' : normalizeType(data.type);
    const lunarMonthRaw = Number(data.lunarMonth);
    const lunarDayRaw = Number(data.lunarDay);
    const lunarMonth = lunar && Number.isInteger(lunarMonthRaw) && lunarMonthRaw >= 1 && lunarMonthRaw <= 12
        ? lunarMonthRaw
        : null;
    const lunarDay = lunar && Number.isInteger(lunarDayRaw) && lunarDayRaw >= 1 && lunarDayRaw <= 30
        ? lunarDayRaw
        : null;
    const eventDate = lunar ? null : (formatDateOnly(parseDateOnly(data.eventDate)) || null);
    const rawOffsets = parseOffsets(data)
        .map((item) => Math.min(3650, Math.max(0, Number(item))))
        .filter((item) => Number.isInteger(item));
    const offsets = Array.from(new Set(rawOffsets.length ? rawOffsets : [0]))
        .sort((a, b) => b - a);
    const remindAt = normalizeRemindAt(data.remindAt);
    const now = Date.now();
    const created = Number(data.createdAt);
    const updated = Number(data.updatedAt ?? data.updateTime ?? 0);
    return {
        id: String(data.id || options.id || newId()),
        title: String(data.title ?? '').trim(),
        description: String(data.description ?? '').trim(),
        type: kind,
        lunar,
        lunarMonth: lunar ? lunarMonth : null,
        lunarDay: lunar ? lunarDay : null,
        lunarLeap: lunar ? !!data.lunarLeap : false,
        remindOffsets: Math.max(...offsets),
        remindOffsetsJson: offsets.join(','),
        remindAt: remindAt || DEFAULT_REMIND_AT,
        eventDate,
        enabled: data.enabled === undefined ? true : !!data.enabled,
        createdAt: Number.isFinite(created) && created > 0 ? created : now,
        updatedAt: Number.isFinite(updated) && updated > 0 ? updated : now,
    };
}

export function emptyReminderFile() {
    return {v: REMINDERS_VERSION, updatedAt: null, items: []};
}

export function normalizeReminderFile(value) {
    let data = value;
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch {
            data = null;
        }
    }
    let rawItems = [];
    if (Array.isArray(data)) {
        rawItems = data;
    } else if (data && typeof data === 'object') {
        if (Array.isArray(data.items)) rawItems = data.items;
        else if (Array.isArray(data.content)) rawItems = data.content;
        else if (Array.isArray(data.reminders)) rawItems = data.reminders;
    }
    const items = [];
    const seen = new Set();
    for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue;
        const item = normalizeReminder(raw);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
    }
    let updatedAt = data && !Array.isArray(data) && typeof data === 'object' ? Number(data.updatedAt) : 0;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
        updatedAt = items.reduce((max, item) => Math.max(max, Number(item.updatedAt) || 0), 0) || null;
    }
    return {v: REMINDERS_VERSION, updatedAt, items};
}

function lunarOf(date) {
    return Solar.fromYmd(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()).getLunar();
}

export function lunarText(month, day, leap) {
    const m = Number(month);
    const d = Number(day);
    if (!Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 30) return '';
    return `${leap ? '闰' : ''}${LUNAR_MONTHS[m - 1]}月${LUNAR_DAYS[d - 1]}`;
}

function lunarTextOfDate(date) {
    try {
        const lunar = lunarOf(date);
        return `${lunar.getMonthInChinese()}月${lunar.getDayInChinese()}`;
    } catch {
        return '';
    }
}

function clampDay(anchor, day) {
    return Math.min(anchor.getUTCDate(), daysInMonth(day.getUTCFullYear(), day.getUTCMonth() + 1));
}

export function matches(row, day) {
    if (!row || !day) return false;
    if (row.lunar) {
        if (normalizeType(row.type) !== 'yearly') return false;
        const month = Number(row.lunarMonth);
        const lunarDay = Number(row.lunarDay);
        if (!Number.isInteger(month) || !Number.isInteger(lunarDay)) return false;
        const wantMonth = row.lunarLeap ? -month : month;
        try {
            const lunar = lunarOf(day);
            return Number(lunar.getMonth()) === wantMonth && Number(lunar.getDay()) === lunarDay;
        } catch {
            return false;
        }
    }
    const anchor = parseDateOnly(row.eventDate);
    if (!anchor || day < anchor) return false;
    const kind = normalizeType(row.type);
    if (kind === '') return day.getTime() === anchor.getTime();
    if (kind === 'daily') return true;
    if (kind === 'weekly') return daysBetween(anchor, day) % 7 === 0;
    if (kind === 'monthly') return day.getUTCDate() === clampDay(anchor, day);
    if (kind === 'yearly') {
        return day.getUTCMonth() === anchor.getUTCMonth()
            && day.getUTCDate() === clampDay(anchor, day);
    }
    return false;
}

export function nextOccurrence(row, start, lookaheadDays = DEFAULT_LOOKAHEAD_DAYS) {
    if (!row || !start) return null;
    const anchor = row.lunar ? null : parseDateOnly(row.eventDate);
    if (anchor && anchor > addDays(start, lookaheadDays)) return anchor;
    const limit = addDays(start, Math.max(0, lookaheadDays));
    let current = start;
    while (current <= limit) {
        if (matches(row, current)) return current;
        current = addDays(current, 1);
    }
    return null;
}

export function dueOccurrence(row, today, offsets = parseOffsets(row)) {
    for (const offset of offsets) {
        const candidate = addDays(today, Math.max(0, Number(offset) || 0));
        if (matches(row, candidate)) return candidate;
    }
    return null;
}

export function previewOccurrences(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const lunar = !!data.lunar;
    if (lunar) {
        if (normalizeReminder(data).lunarMonth == null || normalizeReminder(data).lunarDay == null) return [];
    } else if (!parseDateOnly(data.eventDate)) {
        return [];
    }
    const row = normalizeReminder({
        ...data,
        id: 'preview',
        type: lunar ? 'yearly' : (data.type || ''),
    });
    const today = todayDate();
    let cursor = today;
    const result = [];
    for (let i = 0; i < 3; i += 1) {
        const next = nextOccurrence(row, cursor, PREVIEW_LOOKAHEAD_DAYS);
        if (!next) break;
        const item = {
            date: formatDateOnly(next),
            weekday: weekdayLabel(next),
            days: daysBetween(today, next),
        };
        if (lunar) item.lunar = lunarTextOfDate(next);
        result.push(item);
        cursor = addDays(next, 1);
    }
    return result;
}

export function isSingleExpired(row, today) {
    const eventDate = parseDateOnly(row?.eventDate);
    return !row?.lunar
        && normalizeType(row.type) === ''
        && !!eventDate
        && eventDate < today;
}

export function reminderView(row, today = todayDate()) {
    const next = nextOccurrence(row, today);
    const days = next ? daysBetween(today, next) : null;
    const expired = !next && isSingleExpired(row, today);
    const offsets = parseOffsets(row);
    const dueToday = !!row.enabled && !!dueOccurrence(row, today, offsets);
    return {
        row,
        next,
        nextOccurrenceDate: next ? formatDateOnly(next) : null,
        countdownDays: days,
        expired,
        dueToday,
        offsets,
    };
}

export function repeatLabel(row) {
    if (row?.lunar) return '每年';
    return TYPE_LABELS[normalizeType(row?.type)] || row?.type || '单次';
}

export function offsetLabel(rowOrOffsets) {
    const offsets = Array.isArray(rowOrOffsets) ? rowOrOffsets : parseOffsets(rowOrOffsets);
    const leads = Array.from(new Set(offsets.filter((n) => n > 0))).sort((a, b) => b - a);
    if (!leads.length) return '当天提醒';
    const suffix = offsets.includes(0) ? ' 天 + 当天' : ' 天';
    return `提前 ${leads.join('/')}${suffix}`;
}

export function countdownLabel(days, view = {}) {
    if (days === 0) return '今天';
    if (days === 1) return '明天';
    if (Number.isInteger(days) && days > 0) return `${days} 天后`;
    if (view?.expired) return '已结束';
    if (view?.row?.lunar) return '暂未排到';
    return '—';
}

export function previewText(item) {
    const days = Number(item?.days);
    const daysText = days === 0 ? '今天' : days === 1 ? '明天' : `${days} 天后`;
    const lunar = item?.lunar ? ` · 农历${item.lunar}` : '';
    return `${item?.date || ''} ${item?.weekday || ''} · ${daysText}${lunar}`;
}

export function statusLabel(row, view) {
    if (!row?.enabled) return '已停用';
    if (view?.expired) return '已结束';
    if (view?.dueToday) return '今天提醒';
    if (!view?.next) return '暂未排到';
    return '待提醒';
}
