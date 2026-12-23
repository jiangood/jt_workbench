import ePub from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from './pdfWorker.js?worker';
import {api} from './api.js';

const COVER_MAX_WIDTH = 360;
const COVER_MAX_HEIGHT = 540;
const COVER_QUALITY = 0.82;

function asArrayBuffer(bytes) {
    if (bytes instanceof ArrayBuffer) return bytes;
    if (ArrayBuffer.isView(bytes)) {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    throw new Error('读取书籍文件失败');
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('加载封面图片失败'));
        img.src = src;
    });
}

async function imageSourceToCover(source) {
    let objectUrl = null;
    let src = source;
    if (source instanceof Blob) {
        objectUrl = URL.createObjectURL(source);
        src = objectUrl;
    }
    try {
        const img = await loadImage(src);
        const naturalWidth = img.naturalWidth || img.width || 0;
        const naturalHeight = img.naturalHeight || img.height || 0;
        if (naturalWidth <= 0 || naturalHeight <= 0) return null;
        const scale = Math.min(
            1,
            COVER_MAX_WIDTH / naturalWidth,
            COVER_MAX_HEIGHT / naturalHeight,
        );
        const width = Math.max(1, Math.round(naturalWidth * scale));
        const height = Math.max(1, Math.round(naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', {alpha: false});
        if (!ctx) return null;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        return canvas.toDataURL('image/jpeg', COVER_QUALITY);
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
}

function archivePathFor(basePath, src) {
    const clean = String(src || '').trim().split('#')[0];
    if (!clean) return null;
    if (/^data:/i.test(clean)) return {dataUrl: clean};
    const base = basePath.startsWith('/') ? basePath : `/${basePath}`;
    try {
        const resolved = new URL(clean, `http://epub.local${encodeURI(base)}`);
        return {path: resolved.pathname};
    } catch {
        return null;
    }
}

async function extractPdfCover(book) {
    const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format, false);
    const data = new Uint8Array(asArrayBuffer(bytes));
    let worker = null;
    let loadingTask = null;
    let pdf = null;
    try {
        worker = new PdfWorker();
        pdfjsLib.GlobalWorkerOptions.workerPort = worker;
        loadingTask = pdfjsLib.getDocument({data});
        pdf = await loadingTask.promise;
        if (!pdf.numPages) throw new Error('PDF 没有可显示的页面');
        const page = await pdf.getPage(1);
        const baseViewport = page.getViewport({scale: 1});
        const scale = Math.min(
            4,
            COVER_MAX_WIDTH / Math.max(1, baseViewport.width),
            COVER_MAX_HEIGHT / Math.max(1, baseViewport.height),
        );
        const viewport = page.getViewport({scale: Math.max(0.25, scale)});
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext('2d', {alpha: false});
        if (!ctx) throw new Error('无法创建封面画布');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({canvasContext: ctx, viewport}).promise;
        return canvas.toDataURL('image/jpeg', COVER_QUALITY);
    } finally {
        try { await pdf?.destroy(); } catch { /* ignore */ }
        try { loadingTask?.destroy(); } catch { /* ignore */ }
        try { worker?.terminate(); } catch { /* ignore */ }
    }
}

async function extractEpubCover(book) {
    const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format, false);
    const buffer = asArrayBuffer(bytes);
    let ebook = null;
    try {
        ebook = ePub(buffer, {openAs: 'binary'});
        await ebook.ready;

        // 优先使用 EPUB 元数据中声明的封面图。
        try {
            const coverUrl = await ebook.coverUrl();
            if (coverUrl) {
                const blob = await fetch(coverUrl).then((res) => res.blob());
                const cover = await imageSourceToCover(blob);
                if (coverUrl.startsWith('blob:')) URL.revokeObjectURL(coverUrl);
                if (cover) return cover;
            }
        } catch {
            /* 没有声明封面时继续尝试首页图片 */
        }

        // 没有封面元数据时，从前几个正文页面里找第一张图片（通常首页就是封面页）。
        const spineLength = Number(ebook.spine?.length || 0);
        const limit = Math.min(spineLength, 5);
        for (let index = 0; index < limit; index += 1) {
            const section = ebook.spine.get(index);
            if (!section?.href) continue;
            let doc = null;
            try {
                doc = await ebook.load(section.href);
            } catch {
                continue;
            }
            if (!doc || typeof doc.querySelectorAll !== 'function') continue;
            const nodes = doc.querySelectorAll('img, image');
            for (const node of nodes) {
                const src = node.getAttribute('src')
                    || node.getAttribute('xlink:href')
                    || node.getAttribute('href');
                const target = archivePathFor(section.url || section.href, src);
                if (!target) continue;
                try {
                    let cover = null;
                    if (target.dataUrl) {
                        cover = await imageSourceToCover(target.dataUrl);
                    } else if (ebook.archive?.getBlob) {
                        const blob = await ebook.archive.getBlob(target.path);
                        if (blob) cover = await imageSourceToCover(blob);
                    }
                    if (cover) return cover;
                } catch {
                    /* 尝试下一张图片 */
                }
            }
        }
        return null;
    } finally {
        try { ebook?.destroy(); } catch { /* ignore */ }
    }
}

export async function extractBookCover(book) {
    const format = String(book?.format || 'epub').toLowerCase();
    const dataUrl = format === 'pdf' ? await extractPdfCover(book) : await extractEpubCover(book);
    if (!dataUrl || !String(dataUrl).startsWith('data:image/')) {
        throw new Error('未能从书籍中提取到封面');
    }
    return dataUrl;
}
