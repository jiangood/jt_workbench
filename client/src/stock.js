import {CLOUD_PATHS, LEGACY_CLOUD_PATHS} from './cloudData.js';

export const STOCKS_SIDECAR = CLOUD_PATHS.stocks;
export const STOCKS_SIDECAR_LEGACY = LEGACY_CLOUD_PATHS.stocks;
export const STOCKS_CACHE = 'stocks_data';
export const STOCKS_VERSION = 1;

export const CODE_PATTERN = /^(sh|sz|bj)\d{6}$/i;
const TAG_SPLIT = /[,，、;；]+/;

export const SIGNAL_CFG = [
    {label: '买入', cls: 'sig sig-buy-strong'},
    {label: '可买入', cls: 'sig sig-buy'},
    {label: '持有', cls: 'sig sig-hold'},
    {label: '接近止盈', cls: 'sig sig-near-tp'},
    {label: '已到止盈', cls: 'sig sig-tp'},
];

export function emptyStockFile() {
    return {v: STOCKS_VERSION, updatedAt: null, items: []};
}

export function splitTags(raw) {
    const pieces = Array.isArray(raw)
        ? raw.flatMap((item) => String(item ?? '').split(TAG_SPLIT))
        : String(raw ?? '').split(TAG_SPLIT);
    const out = [];
    for (const piece of pieces) {
        const tag = piece.trim();
        if (tag && !out.includes(tag)) out.push(tag);
    }
    return out;
}

export function normalizeTag(raw) {
    const tags = splitTags(raw);
    return tags.length ? tags.join(',') : null;
}

function numberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function textOrNull(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    return text || null;
}

export function normalizeCode(value) {
    const text = String(value ?? '').trim().toLowerCase();
    return CODE_PATTERN.test(text) ? text : null;
}

export function normalizeStock(value, options = {}) {
    const data = value && typeof value === 'object' ? value : {};
    const now = Date.now();
    const created = Number(data.createdAt);
    const updated = Number(data.updatedAt ?? data.updateTime ?? 0);
    return {
        id: String(data.id || options.id || ''),
        code: normalizeCode(data.code),
        name: String(data.name ?? '').trim(),
        tag: normalizeTag(data.tag),
        controllingShareholder: textOrNull(data.controllingShareholder),
        actualController: textOrNull(data.actualController),
        entryPrice: numberOrNull(data.entryPrice),
        heavyPrice: numberOrNull(data.heavyPrice),
        tp1: numberOrNull(data.tp1),
        tp2: numberOrNull(data.tp2),
        yearInit: numberOrNull(data.yearInit),
        dividendYield: numberOrNull(data.dividendYield),
        prevChg: numberOrNull(data.prevChg),
        updDate: textOrNull(data.updDate),
        enabled: data.enabled === undefined ? true : !!data.enabled,
        createdAt: Number.isFinite(created) && created > 0 ? created : now,
        updatedAt: Number.isFinite(updated) && updated > 0 ? updated : now,
    };
}

export function normalizeStockFile(value) {
    let data = value;
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch {
            data = null;
        }
    }
    let rawItems = [];
    if (Array.isArray(data)) rawItems = data;
    else if (data && typeof data === 'object') {
        if (Array.isArray(data.items)) rawItems = data.items;
        else if (Array.isArray(data.content)) rawItems = data.content;
        else if (Array.isArray(data.stocks)) rawItems = data.stocks;
    }
    const items = [];
    const seen = new Set();
    for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue;
        const item = normalizeStock(raw);
        if (!item.id) item.id = `s_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
    }
    let updatedAt = data && !Array.isArray(data) && typeof data === 'object' ? Number(data.updatedAt) : 0;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
        updatedAt = items.reduce((max, item) => Math.max(max, Number(item.updatedAt) || 0), 0) || null;
    }
    return {v: STOCKS_VERSION, updatedAt, items};
}

export function marketSession(now = new Date()) {
    const day = now.getDay();
    if (day === 0 || day === 6) return 'holiday';
    const t = now.getHours() * 60 + now.getMinutes();
    if (t < 9 * 60 + 15) return 'closed';
    if (t < 9 * 60 + 30) return 'pre';
    if (t <= 11 * 60 + 30) return 'open';
    if (t < 13 * 60) return 'lunch';
    if (t <= 15 * 60) return 'open';
    return 'closed';
}

export function isMarketOpen(now = new Date()) {
    return marketSession(now) === 'open';
}

export function refreshIntervalMs(now = new Date()) {
    const session = marketSession(now);
    return (session === 'open' || session === 'pre') ? 3000 : null;
}

export function getSignalRank(stock, price) {
    const entry = stock.entryPrice;
    const heavy = stock.heavyPrice;
    if (price == null || entry == null) return null;
    if (heavy != null && price <= heavy) return 0;
    if (price <= entry) return 1;
    if (stock.tp1 && price >= stock.tp1) return 4;
    if (stock.tp1 && price >= stock.tp1 * 0.95) return 3;
    return 2;
}

export function diffPct(price, ref) {
    if (price == null || ref == null || ref === 0) return null;
    return ((price - ref) / ref) * 100;
}

export function buildStockCsv(items, prices = {}) {
    const headers = ['代码', '名称', '标签', '控股股东', '实际控制人', '现价', '入场价', '重仓价', '止盈1', '止盈2', '年初价', '股息率(%)', '市盈率', '市净率', '昨日涨跌(%)', '更新日期', '状态'];
    const lines = [headers];
    for (const item of items) {
        const pd = item.code ? prices[item.code] : null;
        const div = item.dividendYield != null ? item.dividendYield : pd?.dividendYield;
        lines.push([
            item.code || '',
            item.name || '',
            item.tag || '',
            item.controllingShareholder || '',
            item.actualController || '',
            pd?.price ?? '',
            item.entryPrice ?? '',
            item.heavyPrice ?? '',
            item.tp1 ?? '',
            item.tp2 ?? '',
            item.yearInit ?? '',
            div ?? '',
            pd?.pe ?? '',
            pd?.pb ?? '',
            item.prevChg ?? '',
            item.updDate || '',
            item.enabled === false ? '停用' : '启用',
        ]);
    }
    return lines.map((row) => row.map((cell) => {
        const text = String(cell ?? '');
        return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }).join(',')).join('\r\n');
}
