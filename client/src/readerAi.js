/**
 * 阅读伴读辅助：提取选中文字、上下文节选与 PDF 当前页文字，供 AI 伴读请求使用。
 */

export const MAX_AI_SELECTION = 3000;
export const MAX_AI_CONTEXT = 4000;

const BLOCK_SELECTOR = 'p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, td, dt, dd';

function normalizeLines(text) {
    return String(text || '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
}

export function normalizeSelectionText(text, max = MAX_AI_SELECTION) {
    return normalizeLines(text).slice(0, max).trim();
}

export function normalizeBookContext(text, max = MAX_AI_CONTEXT) {
    return normalizeLines(text).slice(0, max).trim();
}

/** 去空白生成扁平文本与到原文的索引映射，兼容选区和正文的换行/空格差异 */
function flattenWithMap(text) {
    const chars = [];
    const map = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (/\s/.test(ch)) continue;
        chars.push(ch.toLowerCase());
        map.push(i);
    }
    return {flat: chars.join(''), map};
}

/** 在正文里优先截取选中文字前后的上下文；找不到选区时返回空串由可见区块兜底 */
export function contextAroundSelection(text, selection, {before = 1200, after = 1200, max = MAX_AI_CONTEXT} = {}) {
    const cleanText = normalizeLines(text);
    const cleanSelection = String(selection || '').replace(/\s+/g, '').toLowerCase();
    if (!cleanText || !cleanSelection) return '';
    const haystack = flattenWithMap(cleanText);
    if (!haystack.flat) return '';
    const found = haystack.flat.indexOf(cleanSelection);
    if (found < 0) return '';
    const startFlat = found;
    const endFlat = Math.min(haystack.map.length - 1, found + cleanSelection.length - 1);
    const rawStart = haystack.map[startFlat];
    const rawEnd = haystack.map[endFlat] + 1;
    let start = Math.max(0, rawStart - before);
    let end = Math.min(cleanText.length, rawEnd + after);
    if (end - start > max) {
        const center = Math.round((rawStart + rawEnd) / 2);
        start = Math.max(0, center - Math.floor(max / 2));
        end = Math.min(cleanText.length, start + max);
        if (end - start < max) start = Math.max(0, end - max);
    }
    return cleanText.slice(start, end).trim();
}

function absoluteRect(el, frameRect) {
    const rect = el?.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const top = (frameRect?.top || 0) + rect.top;
    const bottom = (frameRect?.top || 0) + rect.bottom;
    const left = (frameRect?.left || 0) + rect.left;
    return {top, bottom, left};
}

/** 读取 EPUB 当前渲染文档：选区附近上下文或当前视口附近段落 */
export function captureEpubContext({rendition, container, selectedText = ''}) {
    let contentsList = [];
    try {
        const raw = rendition?.getContents?.() || [];
        contentsList = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    } catch {
        contentsList = [];
    }
    if (!contentsList.length) return '';
    const locationIndex = Number(rendition?.location?.start?.index);
    const target = contentsList.find((item) => Number(item?.sectionIndex) === locationIndex)
        || contentsList[0];
    const doc = target?.document;
    if (!doc) return '';

    const body = doc.body || doc.documentElement;
    let fullText = '';
    try {
        fullText = normalizeLines(body?.innerText || body?.textContent || '');
    } catch {
        fullText = '';
    }
    if (selectedText) {
        const around = contextAroundSelection(fullText, selectedText);
        if (around) return around.slice(0, MAX_AI_CONTEXT);
    }

    const containerRect = container?.getBoundingClientRect?.();
    if (containerRect && fullText) {
        try {
            const frameRect = doc.defaultView?.frameElement?.getBoundingClientRect?.() || null;
            const viewTop = containerRect.top - 160;
            const viewBottom = containerRect.bottom + 160;
            const parts = [];
            let total = 0;
            for (const el of Array.from(doc.querySelectorAll(BLOCK_SELECTOR))) {
                const rect = absoluteRect(el, frameRect);
                if (!rect) continue;
                if (rect.bottom < viewTop || rect.top > viewBottom) continue;
                const text = normalizeLines(el.textContent || '');
                if (!text || parts.includes(text)) continue;
                parts.push(text);
                total += text.length;
                if (total >= MAX_AI_CONTEXT) break;
            }
            if (parts.length) return parts.join('\n').slice(0, MAX_AI_CONTEXT);
        } catch {
            /* 文档结构异常时回退整段截取 */
        }
    }
    return fullText.slice(0, MAX_AI_CONTEXT);
}

/** 提取 PDF 当前页文本，用于扫描文字之外的纸质/文字型 PDF 伴读 */
export async function capturePdfPageText(pdf, pageIndex, max = MAX_AI_CONTEXT) {
    if (!pdf || pageIndex < 0) return '';
    try {
        const page = await pdf.getPage(pageIndex + 1);
        const content = await page.getTextContent();
        const items = Array.isArray(content?.items) ? content.items : [];
        let out = '';
        for (const item of items) {
            const str = typeof item?.str === 'string' ? item.str : '';
            if (str) {
                if (out
                    && !/\s$/.test(out)
                    && /[A-Za-z0-9)\]]$/.test(out)
                    && /^[A-Za-z0-9(\[]/.test(str)) {
                    out += ' ';
                }
                out += str;
            }
            if (item?.hasEOL) out += '\n';
        }
        return normalizeBookContext(out, max);
    } catch {
        return '';
    }
}
