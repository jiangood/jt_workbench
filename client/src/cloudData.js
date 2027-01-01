import {api} from './api.js';

/** 百度网盘上统一的 JSON 应用数据目录，方便集中管理与备份。 */
export const CLOUD_DATA_ROOT = '.db';
const PREVIOUS_CLOUD_DATA_ROOT = '工作台数据';

export const CLOUD_PATHS = {
    notesIndex: `${CLOUD_DATA_ROOT}/笔记/index.json`,
    bookProgress: `${CLOUD_DATA_ROOT}/书籍/book-progress.json`,
    musicPlaylists: `${CLOUD_DATA_ROOT}/音乐/playlists.json`,
    reminders: `${CLOUD_DATA_ROOT}/提醒/reminders.json`,
    stocks: `${CLOUD_DATA_ROOT}/鱼池/stocks.json`,
    zsxqConfig: `${CLOUD_DATA_ROOT}/知识星球/config.json`,
    zsxqMeta: `${CLOUD_DATA_ROOT}/知识星球/meta.json`,
    zsxqTopicsPrefix: `${CLOUD_DATA_ROOT}/知识星球/topics/`,
    homeShortcuts: `${CLOUD_DATA_ROOT}/首页/shortcuts.json`,
};

/** 旧版路径（先兼容 v2.31/v2.32 的 `工作台数据/`，再兼容更早的 `.jt` 目录），仅用于首次读取迁移。 */
export const LEGACY_CLOUD_PATHS = {
    notesIndex: [`${PREVIOUS_CLOUD_DATA_ROOT}/笔记/index.json`, '笔记/.jt/index.json'],
    bookProgress: [`${PREVIOUS_CLOUD_DATA_ROOT}/书籍/book-progress.json`, '书籍/.jt/book-progress.json'],
    musicPlaylists: [`${PREVIOUS_CLOUD_DATA_ROOT}/音乐/playlists.json`],
    reminders: [`${PREVIOUS_CLOUD_DATA_ROOT}/提醒/reminders.json`, '提醒/.jt/reminders.json'],
    stocks: [`${PREVIOUS_CLOUD_DATA_ROOT}/鱼池/stocks.json`, '鱼池/.jt/stocks.json'],
    zsxqConfig: [`${PREVIOUS_CLOUD_DATA_ROOT}/知识星球/config.json`, '知识星球/.jt/config.json'],
    zsxqMeta: [`${PREVIOUS_CLOUD_DATA_ROOT}/知识星球/meta.json`, '知识星球/.jt/meta.json'],
    zsxqTopicsPrefix: [`${PREVIOUS_CLOUD_DATA_ROOT}/知识星球/topics/`, '知识星球/.jt/topics/'],
    homeShortcuts: [`${PREVIOUS_CLOUD_DATA_ROOT}/首页/shortcuts.json`],
};

/** 读取统一目录下的文本；新路径不存在时按顺序回退旧路径并尽力复制到新路径。 */
export async function readCloudText(path, legacyPaths) {
    const raw = await api.readText(path);
    if (raw != null && String(raw).trim()) return raw;
    const candidates = Array.isArray(legacyPaths) ? legacyPaths : [legacyPaths];
    for (const legacyPath of candidates) {
        if (!legacyPath || legacyPath === path) continue;
        const legacy = await api.readText(legacyPath);
        if (legacy == null || !String(legacy).trim()) continue;
        try {
            await api.writeText(path, legacy);
        } catch {
            /* 迁移失败时仍返回旧路径数据，下次写入会落到新路径 */
        }
        return legacy;
    }
    return raw;
}
