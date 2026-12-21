const RICH_TAG_RE = /<e\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/e\s*>)/gi;
const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const HTML_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
};

const ALLOWED_ARTICLE_TAGS = new Set([
    'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'figure', 'figcaption',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
    'strong', 'b', 'em', 'i', 'u', 's', 'del', 'span', 'a', 'br', 'hr', 'img',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]);
const DROP_ARTICLE_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea',
    'select', 'option', 'link', 'meta', 'noscript', 'svg', 'math', 'canvas', 'video', 'audio',
    'source', 'base', 'template', 'frame', 'frameset',
]);

function decodeEntities(value) {
    return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
        if (entity[0] !== '#') return HTML_ENTITIES[entity.toLowerCase()] ?? match;
        const hex = entity[1]?.toLowerCase() === 'x';
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match;
        try {
            return String.fromCodePoint(code);
        } catch {
            return match;
        }
    });
}

function decodeAttribute(value) {
    try {
        return decodeEntities(decodeURIComponent(value));
    } catch {
        return decodeEntities(value);
    }
}

function parseAttributes(source) {
    const attrs = {};
    ATTR_RE.lastIndex = 0;
    let match;
    while ((match = ATTR_RE.exec(source))) {
        const name = match[1].toLowerCase();
        attrs[name] = match[2] ?? match[3] ?? match[4] ?? '';
    }
    return attrs;
}

function safeExternalUrl(value) {
    const url = value.trim();
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith('//')) return `https:${url}`;
    return '';
}

function richToken(attrs, inner) {
    const title = decodeAttribute(attrs.title || attrs.name || attrs.text || attrs.value || '');
    const body = decodeEntities(inner || '').trim();
    const label = title || body;
    const href = safeExternalUrl(decodeAttribute(attrs.href || attrs.url || ''));
    if (href) return {type: 'link', value: label || href, href};
    if (label) return {type: 'text', value: label};
    return null;
}

/** 知识星球自定义 <e ...> 富文本标记 → 安全文本/链接片段。 */
export function parseZsxqText(raw) {
    const source = String(raw ?? '');
    const parts = [];
    let cursor = 0;
    RICH_TAG_RE.lastIndex = 0;
    let match;
    while ((match = RICH_TAG_RE.exec(source))) {
        const before = decodeEntities(source.slice(cursor, match.index));
        if (before) parts.push({type: 'text', value: before});
        const token = richToken(parseAttributes(match[1] || ''), match[2]);
        if (token) parts.push(token);
        cursor = RICH_TAG_RE.lastIndex;
    }
    const rest = decodeEntities(source.slice(cursor));
    const unfinished = rest.match(/<e\b([^>]*)(?:>([\s\S]*))?$/i);
    if (unfinished) {
        const before = rest.slice(0, unfinished.index);
        if (before) parts.push({type: 'text', value: before});
        const token = richToken(parseAttributes(unfinished[1]), unfinished[2]);
        if (token) parts.push(token);
    } else if (rest) {
        parts.push({type: 'text', value: rest});
    }
    return parts;
}

export function zsxqPlainText(raw) {
    return parseZsxqText(raw).map((part) => part.value).join('');
}

/** 知识星球图片 key 走自定义 jtmedia 协议读取本机缓存。 */
export function mediaUrl(key) {
    const clean = String(key || '').trim().replace(/^\/+/, '');
    if (!clean) return null;
    try {
        const internals = window.__TAURI_INTERNALS__;
        if (internals && typeof internals.convertFileSrc === 'function') {
            return internals.convertFileSrc(clean, 'jtmedia');
        }
    } catch {
        /* ignore */
    }
    return null;
}

export function topicImages(topic) {
    const list = Array.isArray(topic?.images) ? topic.images.filter(Boolean) : [];
    if (list.length) return list;
    return topic?.cover ? [topic.cover] : [];
}

export function formatZsxqTime(value) {
    if (!value) return '';
    const text = String(value);
    const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
    if (match) return `${match[1]} ${match[2]}`;
    return text.length > 16 ? text.slice(0, 16) : text;
}

export function topicSourceUrl(topic) {
    const articleUrl = String(topic?.articleUrl || '').trim();
    if (articleUrl) return articleUrl;
    const topicId = String(topic?.topicId || '').trim();
    if (!topicId) return '';
    return `https://wx.zsxq.com/dweb2/index/topic_detail/${encodeURIComponent(topicId)}`;
}

export function topicPreviewTitle(topic) {
    const title = String(topic?.articleTitle || '').trim();
    if (title) return title;
    const text = zsxqPlainText(topic?.articleContent ? '' : topic?.digest || '');
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) return trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed;
    }
    if (topic?.questionText) {
        const question = zsxqPlainText(topic.questionText).trim();
        if (question) return question.length > 40 ? `${question.slice(0, 40)}…` : question;
    }
    return '';
}

/**
 * 清洗专栏/帖子 HTML：仅保留白名单标签与 http(s) 链接，图片只接受同步时转存的本地媒体 key。
 */
export function sanitizeArticleHtml(raw, title = '') {
    const source = String(raw || '').trim();
    if (!source) return '';
    let doc;
    try {
        doc = new DOMParser().parseFromString(`<div id="zsxq-article-root">${source}</div>`, 'text/html');
    } catch {
        return '';
    }
    const root = doc.getElementById('zsxq-article-root');
    if (!root) return '';

    const cleanChildren = (parent) => {
        for (const child of Array.from(parent.childNodes)) {
            if (child.nodeType === Node.TEXT_NODE) continue;
            if (child.nodeType !== Node.ELEMENT_NODE) {
                child.remove();
                continue;
            }
            const tag = child.tagName.toLowerCase();
            if (DROP_ARTICLE_TAGS.has(tag)) {
                child.remove();
                continue;
            }
            if (!ALLOWED_ARTICLE_TAGS.has(tag)) {
                cleanChildren(child);
                while (child.firstChild) parent.insertBefore(child.firstChild, child);
                child.remove();
                continue;
            }
            if (tag === 'img') {
                const src = (child.getAttribute('src') || '').trim();
                let key = '';
                if (src.startsWith('/__jtmedia__/')) {
                    const candidate = src.slice('/__jtmedia__/'.length).split(/[?#]/)[0];
                    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(candidate)) key = candidate;
                }
                const url = key ? mediaUrl(key) : null;
                const alt = child.getAttribute('alt') || '图片';
                for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
                if (!url) {
                    child.remove();
                    continue;
                }
                child.setAttribute('src', url);
                child.setAttribute('alt', alt);
                child.setAttribute('loading', 'lazy');
                child.setAttribute('referrerpolicy', 'no-referrer');
                child.setAttribute('class', 'zsxq-article-image');
                continue;
            }
            if (tag === 'a') {
                const href = (child.getAttribute('href') || '').trim();
                for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
                if (/^https?:\/\//i.test(href)) {
                    child.setAttribute('href', href);
                    child.setAttribute('target', '_blank');
                    child.setAttribute('rel', 'noreferrer noopener');
                }
                cleanChildren(child);
                continue;
            }
            for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
            cleanChildren(child);
        }
    };
    cleanChildren(root);

    const expected = String(title || '').replace(/\s+/g, ' ').trim();
    if (expected) {
        for (const heading of Array.from(root.querySelectorAll('h1, h2'))) {
            if ((heading.textContent || '').replace(/\s+/g, ' ').trim() === expected) {
                heading.remove();
            }
        }
    }
    return root.innerHTML;
}
