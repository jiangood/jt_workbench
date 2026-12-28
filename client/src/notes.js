export function emptyIndex() {
    return {v: 1, updatedAt: null, folders: [], notes: {}};
}

function compareFolderNames(a, b) {
    return String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-CN', {numeric: true, sensitivity: 'base'});
}

function folderSeq(folder) {
    const value = Number(folder?.seq);
    return Number.isFinite(value) ? value : null;
}

export function compareFolderOrder(a, b) {
    const left = folderSeq(a);
    const right = folderSeq(b);
    if (left != null && right != null && left !== right) return left - right;
    if (left != null && right == null) return -1;
    if (left == null && right != null) return 1;
    return compareFolderNames(a, b);
}

export function normalizeFolderOrder(folders) {
    const list = (folders || []).filter(Boolean).map((folder) => ({...folder}));
    const siblingsByParent = new Map();
    for (const folder of list) {
        const key = folder.parentId || '';
        if (!siblingsByParent.has(key)) siblingsByParent.set(key, []);
        siblingsByParent.get(key).push(folder);
    }
    for (const siblings of siblingsByParent.values()) {
        const allHaveSeq = siblings.every((folder) => folderSeq(folder) != null);
        siblings.sort(allHaveSeq ? compareFolderOrder : compareFolderNames);
        siblings.forEach((folder, index) => {
            folder.seq = index;
        });
    }
    return list;
}

export function normalizeIndex(value) {
    const data = value && typeof value === 'object' ? value : {};
    return {
        v: 1,
        updatedAt: data.updatedAt ?? null,
        folders: normalizeFolderOrder(Array.isArray(data.folders) ? data.folders.filter(Boolean) : []),
        notes: data.notes && typeof data.notes === 'object' ? {...data.notes} : {},
    };
}

export function encodeUtf8Base64(text) {
    const bytes = new TextEncoder().encode(String(text ?? ''));
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

export function decodeUtf8Base64(value) {
    const binary = atob(String(value || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
}

export function parseNoteFile(text) {
    const raw = String(text ?? '');
    if (raw.startsWith('v1:')) {
        return {encryptedFile: true, raw, meta: null, content: ''};
    }
    const prefix = '<!-- jt-note-meta: ';
    const suffix = ' -->';
    const lineEnd = raw.indexOf('\n');
    const firstLine = lineEnd >= 0 ? raw.slice(0, lineEnd) : raw;
    if (firstLine.startsWith(prefix) && firstLine.endsWith(suffix)) {
        let meta = null;
        try {
            meta = JSON.parse(
                decodeUtf8Base64(firstLine.slice(prefix.length, firstLine.length - suffix.length)),
            );
        } catch {
            meta = null;
        }
        const content = lineEnd >= 0 ? raw.slice(lineEnd + 1) : '';
        return {encryptedFile: false, raw, meta, content};
    }
    return {encryptedFile: false, raw, meta: null, content: raw};
}

export function buildPlainNoteFile(meta, content) {
    const header = encodeUtf8Base64(JSON.stringify(meta));
    return `<!-- jt-note-meta: ${header} -->\n${content}`;
}

export function noteFilePath(fileKey) {
    return String(fileKey || '').replace(/^baidu:/, '');
}

export function nowLocalIso() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function newId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID().replace(/-/g, '');
    }
    let out = '';
    for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
    return out;
}

export function safeSegment(value, fallback) {
    const cleaned = String(value ?? '')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
        .trim()
        .replace(/^\.+|\.+$/g, '');
    return Array.from(cleaned).slice(0, 80).join('') || fallback;
}

export function folderMap(folders) {
    const map = new Map();
    for (const folder of folders || []) {
        if (folder?.id) map.set(folder.id, folder);
    }
    return map;
}

export function folderPathOf(folders, folderId) {
    const map = folderMap(folders);
    const parts = [];
    const seen = new Set();
    let current = folderId;
    while (current && map.has(current) && !seen.has(current)) {
        seen.add(current);
        const folder = map.get(current);
        parts.unshift(safeSegment(folder.name || '未命名目录', '未命名目录'));
        current = folder.parentId;
    }
    return parts.join('/');
}

export function folderDescendantIds(folders, folderId) {
    const list = (folders || []).filter((folder) => folder && folder.id);
    const descendants = new Set();
    if (!folderId) return descendants;
    let changed = true;
    while (changed) {
        changed = false;
        for (const folder of list) {
            if (folder.id === folderId || descendants.has(folder.id)) continue;
            if (folder.parentId === folderId || descendants.has(folder.parentId)) {
                descendants.add(folder.id);
                changed = true;
            }
        }
    }
    return descendants;
}

export function folderTree(folders) {
    const list = (folders || []).filter((folder) => folder && folder.id);
    const byParent = new Map();
    for (const folder of list) {
        const key = folder.parentId || '';
        if (!byParent.has(key)) byParent.set(key, []);
        byParent.get(key).push(folder);
    }
    for (const siblings of byParent.values()) siblings.sort(compareFolderOrder);
    const out = [];
    const seen = new Set();
    const pathCache = new Map();
    const resolvePath = (folder) => {
        if (!pathCache.has(folder.id)) pathCache.set(folder.id, folderPathOf(list, folder.id));
        return pathCache.get(folder.id);
    };
    const visit = (parentId, depth) => {
        for (const folder of byParent.get(parentId) || []) {
            if (seen.has(folder.id)) continue;
            seen.add(folder.id);
            out.push({folder, depth, path: resolvePath(folder)});
            visit(folder.id, depth + 1);
        }
    };
    visit('', 0);
    for (const folder of list) {
        if (seen.has(folder.id)) continue;
        seen.add(folder.id);
        out.push({folder, depth: 0, path: resolvePath(folder)});
        visit(folder.id, 1);
    }
    return out;
}

export function folderNameError(folders, name, parentId, excludeId = null) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) return '请输入文件夹名称';
    const parent = parentId || null;
    const targetPath = safeSegment(trimmed, '未命名文件夹').toLowerCase();
    for (const folder of folders || []) {
        if (!folder || !folder.id || folder.id === excludeId) continue;
        if ((folder.parentId || null) !== parent) continue;
        const other = String(folder.name || '').trim();
        if (!other) continue;
        if (other === trimmed || safeSegment(other, '未命名文件夹').toLowerCase() === targetPath) {
            return `同一级下已存在文件夹「${other}」`;
        }
    }
    return '';
}

export function formatTime(value) {
    if (!value) return '';
    const text = String(value);
    if (text.includes('T')) return text.replace('T', ' ').slice(0, 16);
    return text.length > 16 ? text.slice(0, 16) : text;
}

export function formatBytes(value) {
    const size = Number(value || 0);
    if (!Number.isFinite(size) || size <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = size;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return `${n >= 10 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
}
