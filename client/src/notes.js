export function emptyIndex() {
    return {v: 1, updatedAt: null, tags: [], notes: {}};
}

function legacyFolderPath(folders, folderId) {
    const map = new Map();
    for (const folder of folders) {
        if (folder?.id) map.set(folder.id, folder);
    }
    const parts = [];
    const seen = new Set();
    let current = folderId;
    while (current && map.has(current) && !seen.has(current)) {
        seen.add(current);
        const folder = map.get(current);
        parts.unshift(String(folder.name ?? '').trim() || '未命名标签');
        current = folder.parentId;
    }
    return parts.join('/');
}

function rawTagIds(note) {
    if (Array.isArray(note.tags)) {
        return note.tags
            .map((item) => (typeof item === 'string' ? item : item?.id))
            .filter(Boolean);
    }
    if (note.folderId) return [note.folderId];
    return [];
}

export function normalizeIndex(value) {
    const data = value && typeof value === 'object' ? value : {};
    const hasTagsField = Array.isArray(data.tags);
    const rawTags = hasTagsField
        ? data.tags
        : (Array.isArray(data.folders) ? data.folders : []);
    const legacy = !hasTagsField;
    const tags = [];
    const idAlias = new Map();
    const idByName = new Map();
    for (const raw of rawTags) {
        if (!raw || !raw.id) continue;
        const rawId = String(raw.id);
        const name = legacy
            ? (legacyFolderPath(rawTags, raw.id) || String(raw.name ?? '').trim() || '未命名标签')
            : (String(raw.name ?? '').trim() || '未命名标签');
        const key = name.toLowerCase();
        if (idByName.has(key)) {
            idAlias.set(rawId, idByName.get(key));
            continue;
        }
        const tag = {id: rawId, name};
        tags.push(tag);
        idByName.set(key, tag.id);
        idAlias.set(rawId, rawId);
    }
    const tagIds = new Set(tags.map((tag) => tag.id));

    const notes = {};
    const rawNotes = data.notes && typeof data.notes === 'object' ? data.notes : {};
    for (const [noteKey, note] of Object.entries(rawNotes)) {
        if (!note || typeof note !== 'object') continue;
        const {folderId, ...rest} = note;
        const noteTags = [];
        for (const id of rawTagIds(note)) {
            const mapped = idAlias.get(String(id)) || String(id);
            if (tagIds.has(mapped) && !noteTags.includes(mapped)) noteTags.push(mapped);
        }
        notes[noteKey] = {...rest, tags: noteTags};
    }

    return {
        v: 1,
        updatedAt: data.updatedAt ?? null,
        tags,
        notes,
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

export function tagMap(tags) {
    const map = new Map();
    for (const tag of tags || []) {
        if (tag?.id) map.set(tag.id, tag);
    }
    return map;
}

export function tagNamesOf(tags, tagIds) {
    const map = tagMap(tags);
    return (tagIds || [])
        .map((id) => map.get(id)?.name || '')
        .filter(Boolean);
}

export function tagNameError(tags, name, excludeId = null) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) return '请输入标签名称';
    const key = trimmed.toLowerCase();
    for (const tag of tags || []) {
        if (!tag || !tag.id || tag.id === excludeId) continue;
        const other = String(tag.name || '').trim();
        if (other && other.toLowerCase() === key) return `已存在标签「${other}」`;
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
