import {HttpClient} from '@jiangood/open-admin';
import {startLoadingBar, stopLoadingBar} from './loadingBar';

/**
 * 面向「原生丝滑」的请求缓存：
 * - 读请求优先返回内存 / localStorage 缓存，命中时同步微任务就返回，页面不会闪加载态；
 * - 过期缓存在后台静默刷新（stale-while-revalidate），下次进入即最新；
 * - 写操作成功后清空缓存，避免看到旧数据；
 * - 行情等实时接口只做极短缓存或直接透传。
 */

const STORE_PREFIX = 'jt:rc:v1:';
const INDEX_KEY = 'jt:rc:v1:index';
const STORE_VERSION = 1;
const MEMORY_LIMIT = 120;
const STORE_LIMIT = 1_400_000;
const DEFAULT_MAX_AGE = 30 * 60 * 1000;
const FRESH_MS = 20 * 1000;

const READ_POST_URLS = new Set([
    'book/page',
    'zsxq/page',
    'note/page',
    'reminder/page',
    'short/page',
]);

// 仅计算结果、不产生写入的 POST：不走缓存，但也不能清掉其它页面缓存
const NON_MUTATING_POST_URLS = new Set([
    'reminder/preview',
    'job/get-job-param-fields',
]);

const REALTIME_RULES = [
    {prefix: 'stock/quote', freshMs: 2500},
    {prefix: 'short/quote', freshMs: 2500},
    {prefix: 'short/scan-status', freshMs: 2000},
    {prefix: 'short/backtest-status', freshMs: 1500},
    {prefix: 'short/backtest-full-status', freshMs: 1500},
];

const memory = new Map();
const revalidating = new Map();
let rawAjax = null;
let installed = false;
let index = null;
let generation = 0;

function normalizeUrl(url) {
    return String(url || '').replace(/^\/+/, '');
}

function pathOf(url) {
    return normalizeUrl(url).split('?')[0];
}

function stableStringify(value) {
    if (value === undefined) return '';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function canonicalValue(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value).filter(k => value[k] !== undefined);
        if (keys.length === 0) return null;
    }
    return value;
}

export function buildCacheKey(method, url, params, data) {
    const m = String(method || 'GET').toUpperCase();
    return `${m}|${normalizeUrl(url)}|p:${stableStringify(canonicalValue(params))}|d:${stableStringify(canonicalValue(data))}`;
}

function isRealtime(url) {
    const path = pathOf(url);
    return REALTIME_RULES.find(rule => path === rule.prefix || path.startsWith(rule.prefix + '/'));
}

function isCacheableRead(method, url) {
    const path = pathOf(url);
    if (!path) return false;
    if (path === 'public/site-info' || path === 'public/login-info' || path.startsWith('auth/')) {
        return false;
    }
    const m = String(method || 'GET').toUpperCase();
    if (m === 'GET') return true;
    if (m === 'POST') return READ_POST_URLS.has(path) || path.endsWith('/page');
    return false;
}

function readIndex() {
    if (index) return index;
    index = [];
    try {
        const parsed = JSON.parse(localStorage.getItem(INDEX_KEY) || '[]');
        if (Array.isArray(parsed)) {
            index = parsed.filter(item => item && typeof item.k === 'string' && typeof item.t === 'number');
        }
    } catch {
        index = [];
    }
    return index;
}

function saveIndex() {
    try {
        localStorage.setItem(INDEX_KEY, JSON.stringify(readIndex()));
    } catch {
        // 存储空间不足时放弃持久化，内存缓存仍然有效
        index = [];
        try {
            localStorage.removeItem(INDEX_KEY);
        } catch {
            /* ignore */
        }
    }
}

function trimMemory() {
    while (memory.size > MEMORY_LIMIT) {
        const oldest = memory.keys().next().value;
        memory.delete(oldest);
    }
}

function removeStored(key) {
    try {
        localStorage.removeItem(STORE_PREFIX + key);
    } catch {
        /* ignore */
    }
}

function pruneStorage(keepKey = null) {
    const list = readIndex();
    let total = list.reduce((sum, item) => sum + (Number(item.s) || 0), 0);
    while (list.length > 0 && (list.length > 100 || total > STORE_LIMIT)) {
        const idx = list.findIndex(item => item.k !== keepKey);
        if (idx === -1) break;
        const [removed] = list.splice(idx, 1);
        total -= Number(removed.s) || 0;
        removeStored(removed.k);
    }
}

function storeResponse(key, body, method, url, gen = generation) {
    if (!key || !body || body.success === false || gen !== generation) return;
    const now = Date.now();
    memory.delete(key);
    memory.set(key, {body, time: now});
    trimMemory();

    try {
        const payload = JSON.stringify({v: STORE_VERSION, t: now, b: body});
        // 单条过大（例如带大段正文）只放内存，避免占满 localStorage
        if (payload.length > 260_000) return;
        localStorage.setItem(STORE_PREFIX + key, payload);
        const list = readIndex().filter(item => item.k !== key);
        list.push({k: key, t: now, s: payload.length});
        while (list.length > 100) {
            const [removed] = list.shift();
            removeStored(removed.k);
        }
        index = list;
        pruneStorage(key);
        saveIndex();
    } catch {
        // localStorage 不可用或空间不足时忽略
    }
}

function readStored(key) {
    try {
        const raw = localStorage.getItem(STORE_PREFIX + key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || parsed.v !== STORE_VERSION || !parsed.b || typeof parsed.t !== 'number') {
            removeStored(key);
            return null;
        }
        return {body: parsed.b, time: parsed.t};
    } catch {
        removeStored(key);
        return null;
    }
}

function getCached(key, method, url) {
    let entry = memory.get(key);
    if (!entry) {
        entry = readStored(key);
        if (entry) {
            memory.set(key, entry);
            trimMemory();
        }
    }
    if (!entry) return null;
    const age = Date.now() - entry.time;
    if (age > DEFAULT_MAX_AGE) {
        memory.delete(key);
        removeStored(key);
        return null;
    }
    return entry;
}

export function clearRequestCache() {
    generation += 1;
    memory.clear();
    revalidating.clear();
    try {
        const list = readIndex();
        list.forEach(item => removeStored(item.k));
        localStorage.removeItem(INDEX_KEY);
        // 清理可能残留的历史键
        for (let i = localStorage.length - 1; i >= 0; i -= 1) {
            const key = localStorage.key(i);
            if (key && key.startsWith(STORE_PREFIX)) {
                localStorage.removeItem(key);
            }
        }
    } catch {
        /* ignore */
    }
    index = [];
}

function cacheUrlOfKey(key) {
    const first = key.indexOf('|');
    if (first === -1) return '';
    const second = key.indexOf('|', first + 1);
    return second === -1 ? key.slice(first + 1) : key.slice(first + 1, second);
}

function shouldInvalidate(keyUrl, segment, scope) {
    if (scope === 'all') return true;
    if (!keyUrl) return false;
    if (keyUrl.startsWith('dashboard/')) return true;
    if (segment && (keyUrl === segment || keyUrl.startsWith(segment + '/'))) return true;
    return false;
}

function invalidateCacheByUrl(url, method) {
    const path = pathOf(url);
    const segment = path.split('/')[0] || '';
    const m = String(method || 'GET').toUpperCase();
    // 登录/系统管理/用户中心等低频写操作直接清空，避免任何跨账号或配置残留
    const clearAll = ['auth', 'sys', 'sys-config', 'sys-org', 'sys-role', 'sys-user', 'sys-file', 'sys-online-user', 'sys-dict', 'article']
        .includes(segment) || (m === 'DELETE' && segment !== 'note' && segment !== 'book'
        && segment !== 'reminder' && segment !== 'stock' && segment !== 'short' && segment !== 'zsxq');
    if (clearAll) {
        clearRequestCache();
        return;
    }
    generation += 1;
    revalidating.clear();
    // 清内存缓存
    for (const key of [...memory.keys()]) {
        if (shouldInvalidate(cacheUrlOfKey(key), segment, 'segment')) {
            memory.delete(key);
            removeStored(key);
        }
    }
    // 清持久化索引
    try {
        const removed = readIndex().filter(item => shouldInvalidate(cacheUrlOfKey(item.k), segment, 'segment'));
        if (!removed.length) return;
        const removedKeys = new Set(removed.map(item => item.k));
        removedKeys.forEach(k => removeStored(k));
        index = readIndex().filter(item => !removedKeys.has(item.k));
        saveIndex();
    } catch {
        /* ignore */
    }
}

function logBackgroundError() {
    /* 后台静默刷新失败不打扰用户，下次进入会重试 */
}

function revalidate(key, settings) {
    if (revalidating.has(key)) return revalidating.get(key);
    const gen = generation;
    const promise = rawAjax({
        ...settings,
        cache: undefined,
        loadingBar: false,
        autoShowErrorMessage: false,
    }).then(body => {
        storeResponse(key, body, settings.method, settings.url, gen);
        return body;
    }).catch(logBackgroundError).finally(() => {
        if (revalidating.get(key) === promise) revalidating.delete(key);
    });
    revalidating.set(key, promise);
    return promise;
}

function networkRequest(settings) {
    const showBar = settings.loadingBar !== false;
    if (showBar) startLoadingBar();
    return rawAjax(settings).finally(() => {
        if (showBar) stopLoadingBar();
    });
}

function install() {
    if (installed || !HttpClient || typeof HttpClient.ajax !== 'function') return;
    installed = true;
    rawAjax = HttpClient.ajax.bind(HttpClient);
    const originalAjax = rawAjax;

    HttpClient.ajax = function patchedAjax(settings) {
        if (!settings || typeof settings.url !== 'string') return originalAjax(settings);
        const method = String(settings.method || 'GET').toUpperCase();
        const realtime = isRealtime(settings.url);
        const cacheable = isCacheableRead(method, settings.url);

        if (!cacheable) {
            const result = networkRequest(settings);
            const nonMutating = NON_MUTATING_POST_URLS.has(pathOf(settings.url));
            if (method !== 'GET' && !nonMutating) {
                result.then(() => invalidateCacheByUrl(settings.url, method)).catch(() => {});
            }
            return result;
        }

        const key = buildCacheKey(method, settings.url, settings.params, settings.data);
        const reload = settings.cache === 'reload';
        const entry = reload ? null : getCached(key, method, settings.url);

        if (entry) {
            const age = Date.now() - entry.time;
            if (realtime) {
                if (age <= realtime.freshMs) {
                    return Promise.resolve(entry.body);
                }
            } else {
                if (age > FRESH_MS) {
                    void revalidate(key, settings);
                }
                return Promise.resolve(entry.body);
            }
        }

        const gen = generation;
        return networkRequest(settings).then(body => {
            storeResponse(key, body, method, settings.url, gen);
            return body;
        });
    };
}

/** 预取数据：不显示进度条、不弹错误，并发去重，直接写入缓存。 */
export async function prefetchRequest(settings) {
    install();
    if (!rawAjax) return null;
    const method = String(settings.method || 'GET').toUpperCase();
    if (!isCacheableRead(method, settings.url)) return null;
    const key = buildCacheKey(method, settings.url, settings.params, settings.data);
    const realtime = isRealtime(settings.url);
    const entry = getCached(key, method, settings.url);
    if (entry) {
        const age = Date.now() - entry.time;
        if (realtime) {
            if (age <= realtime.freshMs) return entry.body;
        } else if (age <= FRESH_MS) {
            return entry.body;
        }
    }
    if (revalidating.has(key)) return revalidating.get(key);
    const gen = generation;
    const promise = rawAjax({
        ...settings,
        cache: undefined,
        loadingBar: false,
        autoShowErrorMessage: false,
    }).then(body => {
        storeResponse(key, body, method, settings.url, gen);
        return body;
    }).catch(() => null).finally(() => {
        if (revalidating.get(key) === promise) revalidating.delete(key);
    });
    revalidating.set(key, promise);
    return promise;
}

export function prefetchGet(url, params = null) {
    return prefetchRequest({url, method: 'GET', params});
}

export function prefetchPost(url, data = null, params = null) {
    return prefetchRequest({url, method: 'POST', data, params});
}

export {install as installRequestCache};
