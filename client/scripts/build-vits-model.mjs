#!/usr/bin/env node
/**
 * 构建 Android 听书离线语音模型（MeloTTS 中英双语 VITS）。
 *
 * 流程：
 *   1. 下载固定 revision 的 MeloTTS vits-melo-tts-zh_en 端侧文件并校验大小/SHA-256
 *   2. 复用应用私有目录模型子集（ONNX、词典、token、文本规则 FST）
 *   3. 生成 TtsModelMeta.kt（端侧下载清单/镜像地址/校验信息）
 *   4. 指定 --release-dir 时把模型文件按 GitHub Release 资产名复制出去
 *
 * 模型不随 APK 打包，APK 构建只需要本脚本生成的 TtsModelMeta.kt；
 * 模型资产固定发布到独立 prerelease，端侧按需下载。
 */
import {createHash} from 'node:crypto';
import {
    copyFileSync,
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import https from 'node:https';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const clientDir = resolve(scriptDir, '..');
const cacheRoot = join(clientDir, '.vits-model-cache', 'melo-zh-en');
const kotlinMetaPath = join(
    clientDir,
    'src-tauri',
    'gen',
    'android',
    'app',
    'src',
    'main',
    'java',
    'com',
    'jt',
    'workbench',
    'TtsModelMeta.kt',
);

// MeloTTS 中文+英文双语模型（44.1kHz 单女声），固定 revision 与文件校验值
const MODEL = {
    id: 'melo',
    label: '女声 · 中英双语',
    taskId: 'tts-melo-zh-en-model',
    modelDir: 'tts/vits-melo-tts-zh_en',
    modelFile: 'model.onnx',
    releaseTag: 'vits-model-v3',
    repo: 'csukuangfj/vits-melo-tts-zh_en',
    revision: 'a0d5c6a264c0ef92d70d8661d8cc502d79627cd6',
    files: [
        {
            path: 'model.onnx',
            size: 170429550,
            sha256: 'bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d',
            assetName: 'vits-model-melo-model.onnx',
        },
        {
            path: 'lexicon.txt',
            size: 6837671,
            sha256: '7236884b02435ac5d10cf69b4be40a61b45aa676b5300f0e412f185748fee528',
            assetName: 'vits-model-melo-lexicon.txt',
        },
        {
            path: 'tokens.txt',
            size: 655,
            sha256: 'd18664a7e12bd7ea1022ddaf951e534e136815016c5a809d6b64156bffb4369d',
            assetName: 'vits-model-melo-tokens.txt',
        },
        {
            path: 'date.fst',
            size: 59154,
            sha256: 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718',
            assetName: 'vits-model-melo-date.fst',
        },
        {
            path: 'number.fst',
            size: 64482,
            sha256: '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd',
            assetName: 'vits-model-melo-number.fst',
        },
        {
            path: 'phone.fst',
            size: 88630,
            sha256: '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7',
            assetName: 'vits-model-melo-phone.fst',
        },
        {
            path: 'new_heteronym.fst',
            size: 21974,
            sha256: 'ca14b2127e27baa571664e4bb791e143e7425f56a6bc29db08d74f97e6aa4e29',
            assetName: 'vits-model-melo-new_heteronym.fst',
        },
    ],
};

const MIRROR_PREFIXES = [
    'https://gh-proxy.com/',
    'https://ghfast.top/',
    'https://ghproxy.net/',
    'https://github.moeyy.xyz/',
];
const REPO_SLUG = 'jiangood/jt_workbench';

function log(...args) {
    console.log('[vits-model]', ...args);
}

function formatBytes(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function sourceUrls(entry) {
    const base = `${MODEL.repo}/resolve/${MODEL.revision}/`;
    return [
        `https://huggingface.co/${base}${entry.path}`,
        `https://hf-mirror.com/${base}${entry.path}`,
    ];
}

function sha256File(file) {
    return new Promise((resolvePromise, reject) => {
        const hash = createHash('sha256');
        const stream = createReadStream(file);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolvePromise(hash.digest('hex')));
        stream.on('error', reject);
    });
}

function downloadOnce(url, dest, redirects = 0) {
    return new Promise((resolvePromise, reject) => {
        const req = https.get(url, {headers: {'User-Agent': 'jt-workbench-build/1.0'}}, (res) => {
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirects >= 8) {
                    reject(new Error(`Too many redirects: ${url}`));
                    return;
                }
                const next = new URL(res.headers.location, url).toString();
                resolvePromise(downloadOnce(next, dest, redirects + 1));
                return;
            }
            if (status !== 200) {
                res.resume();
                reject(new Error(`HTTP ${status} for ${url}`));
                return;
            }
            const total = Number(res.headers['content-length'] || 0);
            let received = 0;
            let lastReport = 0;
            const out = createWriteStream(dest);
            res.on('data', (chunk) => {
                received += chunk.length;
                const now = Date.now();
                if (total > 0 && now - lastReport > 3000) {
                    lastReport = now;
                    const pct = Math.min(100, Math.round((received * 100) / total));
                    log(`  ${pct}% (${formatBytes(received)} / ${formatBytes(total)})`);
                }
            });
            res.pipe(out);
            out.on('finish', () => out.close(() => resolvePromise()));
            out.on('error', reject);
            res.on('error', reject);
        });
        req.on('error', reject);
    });
}

async function ensureFile(entry) {
    mkdirSync(cacheRoot, {recursive: true});
    const dest = join(cacheRoot, entry.path);
    const valid = async () => (
        existsSync(dest)
        && statSync(dest).size === entry.size
        && (await sha256File(dest)) === entry.sha256
    );
    if (await valid()) {
        log(`✓ 缓存命中 ${entry.path}`);
        return dest;
    }
    rmSync(dest, {force: true});
    let lastError = null;
    for (const url of sourceUrls(entry)) {
        const temp = `${dest}.part`;
        try {
            rmSync(temp, {force: true});
            log(`下载 ${url}`);
            await downloadOnce(url, temp);
            renameSync(temp, dest);
            if (!(await valid())) throw new Error('文件校验失败');
            log(`✓ 已下载 ${entry.path} (${formatBytes(entry.size)})`);
            return dest;
        } catch (err) {
            lastError = err;
            rmSync(temp, {force: true});
            log(`失败（${url}）：${err.message}`);
        }
    }
    throw lastError || new Error(`无法下载模型文件：${entry.path}`);
}

async function collectVoiceMeta() {
    const files = [];
    let total = 0;
    log(`模型 ${MODEL.label}（${MODEL.id}，${MODEL.releaseTag}）`);
    for (const entry of MODEL.files) {
        const file = await ensureFile(entry);
        const size = statSync(file).size;
        const sha256 = await sha256File(file);
        files.push({
            path: entry.path,
            size,
            sha256,
            assetName: entry.assetName,
        });
        total += size;
        log(`  ${entry.path}: ${formatBytes(size)}`);
    }
    const sizeLabel = `约 ${Math.ceil(total / (1024 * 1024))}MB`;
    log(`  模型总大小：${sizeLabel}（${total} 字节）`);
    return {
        ...MODEL,
        total,
        sizeLabel,
        files,
    };
}

function kotlinString(value) {
    return JSON.stringify(value);
}

function writeKotlinMeta(voice) {
    const directRelease = `https://github.com/${REPO_SLUG}/releases/download/${voice.releaseTag}/`;
    const bases = [
        directRelease,
        ...MIRROR_PREFIXES.map((prefix) => `${prefix}${directRelease}`),
    ];
    const lines = [
        'package com.jt.workbench',
        '',
        '// 由 client/scripts/build-vits-model.mjs 生成，请勿手工修改。',
        'object TtsModelMeta {',
        '    val VOICES = listOf(',
        '        TtsModel.Voice(',
        `            id = ${kotlinString(voice.id)},`,
        `            label = ${kotlinString(voice.label)},`,
        `            taskId = ${kotlinString(voice.taskId)},`,
        `            modelDir = ${kotlinString(voice.modelDir)},`,
        `            modelFile = ${kotlinString(voice.modelFile)},`,
        `            sizeLabel = ${kotlinString(voice.sizeLabel)},`,
        '            urlBases = listOf(',
    ];
    for (const base of bases) lines.push(`                ${kotlinString(base)},`);
    lines.push('            ),');
    lines.push('            files = listOf(');
    for (const entry of voice.files) {
        lines.push(`                TtsModel.ModelFile(${kotlinString(entry.path)}, ${entry.size}L, ${kotlinString(entry.sha256)}, ${kotlinString(entry.assetName)}),`);
    }
    lines.push('            ),');
    lines.push('        ),');
    lines.push('    )');
    lines.push('}');
    lines.push('');
    mkdirSync(dirname(kotlinMetaPath), {recursive: true});
    writeFileSync(kotlinMetaPath, lines.join('\n'), 'utf8');
    log(`已生成 ${kotlinMetaPath}`);
}

function exportReleaseAssets(voice, releaseDir) {
    if (!releaseDir) return;
    const dir = resolve(releaseDir);
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {recursive: true});
    let count = 0;
    for (const entry of voice.files) {
        copyFileSync(join(cacheRoot, entry.path), join(dir, entry.assetName));
        count += 1;
    }
    log(`已导出 ${count} 个 Release 资产到 ${dir}（${voice.releaseTag}）`);
}

function parseArgs() {
    const args = process.argv.slice(2);
    let releaseDir = '';
    let tag = '';
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--release-dir') {
            releaseDir = args[++i] || '';
        } else if (args[i].startsWith('--release-dir=')) {
            releaseDir = args[i].slice('--release-dir='.length);
        } else if (args[i] === '--tag') {
            tag = args[++i] || '';
        } else if (args[i].startsWith('--tag=')) {
            tag = args[i].slice('--tag='.length);
        } else {
            throw new Error(`未知参数：${args[i]}`);
        }
    }
    return {releaseDir, tag};
}

async function main() {
    const {releaseDir, tag} = parseArgs();
    if (tag && tag !== MODEL.releaseTag) {
        throw new Error(`未知模型 tag：${tag}（可用：${MODEL.releaseTag}）`);
    }
    const voice = await collectVoiceMeta();
    if (!tag) writeKotlinMeta(voice);
    exportReleaseAssets(voice, releaseDir);
    if (!releaseDir) log('模型构建完成');
}

main().catch((err) => {
    console.error('[vits-model] 失败：', err);
    process.exit(1);
});
