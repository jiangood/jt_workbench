import {api} from './api.js';

/** 百度网盘上统一的 JSON 应用数据目录，方便集中管理与备份。 */
export const CLOUD_DATA_ROOT = '工作台数据';

export const CLOUD_PATHS = {
    notesIndex: `${CLOUD_DATA_ROOT}/笔记/index.json`,
    bookProgress: `${CLOUD_DATA_ROOT}/书籍/book-progress.json`,
    reminders: `${CLOUD_DATA_ROOT}/提醒/reminders.json`,
    stocks: `${CLOUD_DATA_ROOT}/鱼池/stocks.json`,
    zsxqConfig: `${CLOUD_DATA_ROOT}/知识星球/config.json`,
    zsxqMeta: `${CLOUD_DATA_ROOT}/知识星球/meta.json`,
    zsxqTopicsPrefix: `${CLOUD_DATA_ROOT}/知识星球/topics/`,
};

/** 旧版分散在各自业务目录 `.jt/` 下的路径，仅用于首次读取迁移。 */
export const LEGACY_CLOUD_PATHS = {
    notesIndex: '笔记/.jt/index.json',
    bookProgress: '书籍/.jt/book-progress.json',
    reminders: '提醒/.jt/reminders.json',
    stocks: '鱼池/.jt/stocks.json',
    zsxqConfig: '知识星球/.jt/config.json',
    zsxqMeta: '知识星球/.jt/meta.json',
    zsxqTopicsPrefix: '知识星球/.jt/topics/',
};

/** 读取统一目录下的文本；新路径不存在时回退旧路径并尽力复制到新路径。 */
export async function readCloudText(path, legacyPath) {
    const raw = await api.readText(path);
    if (raw != null && String(raw).trim()) return raw;
    if (!legacyPath || legacyPath === path) return raw;
    const legacy = await api.readText(legacyPath);
    if (legacy == null || !String(legacy).trim()) return raw;
    try {
        await api.writeText(path, legacy);
    } catch {
        /* 迁移失败时仍返回旧路径数据，下次写入会落到新路径 */
    }
    return legacy;
}
