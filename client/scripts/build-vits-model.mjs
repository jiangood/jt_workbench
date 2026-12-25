#!/usr/bin/env node
/**
 * 构建 Android 听书离线语音模型（MeloTTS 轻量音色 + Kokoro 多音色包）。
 *
 * 流程：
 *   1. 下载固定 revision 的模型文件并校验大小/SHA-256
 *   2. 提取端侧运行所需文件（ONNX、词典、token、文本规则 FST）
 *   3. 生成 TtsModelMeta.kt（端侧下载清单/镜像地址/校验信息，按音色顺序排列）
 *   4. 指定 --release-dir 时把选中模型的资产按 GitHub Release 资产名复制出去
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
const cacheRoot = join(clientDir, '.vits-model-cache');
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

// 音色顺序即端侧 voice 索引；新增音色请追加在末尾，保持旧索引稳定
const MODELS = [
    {
        id: 'melo',
        engine: 'vits',
        taskId: 'tts-melo-zh-en-model',
        modelDir: 'tts/vits-melo-tts-zh_en',
        modelFile: 'model.onnx',
        releaseTag: 'vits-model-v3',
        cacheDir: 'melo-zh-en',
        repo: 'csukuangfj/vits-melo-tts-zh_en',
        revision: 'a0d5c6a264c0ef92d70d8661d8cc502d79627cd6',
        voices: [
            {id: 'melo', label: '女声 · 中英双语', speakerId: 0},
        ],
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
    },
    {
        id: 'kokoro',
        engine: 'kokoro',
        taskId: 'tts-kokoro-multi-lang-v1_1-model',
        modelDir: 'tts/kokoro-multi-lang-v1_1',
        modelFile: 'model.onnx',
        releaseTag: 'vits-model-v4',
        cacheDir: 'kokoro-v1_1',
        repo: 'csukuangfj/kokoro-multi-lang-v1_1',
        revision: '423bfb9ccd6a66115a76602a9630ffea265ae176',
        voices: [
            {id: 'kokoro-zf001', label: '女声 · zf_001', speakerId: 3},
            {id: 'kokoro-zf002', label: '女声 · zf_002', speakerId: 4},
            {id: 'kokoro-zf003', label: '女声 · zf_003', speakerId: 5},
            {id: 'kokoro-zf004', label: '女声 · zf_004', speakerId: 6},
            {id: 'kokoro-zm009', label: '男声 · zm_009', speakerId: 58},
            {id: 'kokoro-zm010', label: '男声 · zm_010', speakerId: 59},
            {id: 'kokoro-zm011', label: '男声 · zm_011', speakerId: 60},
            {id: 'kokoro-zm012', label: '男声 · zm_012', speakerId: 61},
        ],
        files: [
            {
                path: 'model.onnx',
                size: 325561476,
                sha256: '99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f',
                assetName: 'vits-model-kokoro-model.onnx',
            },
            {
                path: 'voices.bin',
                size: 53790720,
                sha256: 'e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c',
                assetName: 'vits-model-kokoro-voices.bin',
            },
            {
                path: 'tokens.txt',
                size: 1111,
                sha256: '931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14',
                assetName: 'vits-model-kokoro-tokens.txt',
            },
            {
                path: 'lexicon-us-en.txt',
                size: 5956885,
                sha256: '7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14',
                assetName: 'vits-model-kokoro-lexicon-us-en.txt',
            },
            {
                path: 'lexicon-zh.txt',
                size: 2120131,
                sha256: 'fea060803db3e59193987f1a3436f56917bda09f3b3595b6588e46ae60cebf93',
                assetName: 'vits-model-kokoro-lexicon-zh.txt',
            },
            {
                path: 'date-zh.fst',
                size: 59154,
                sha256: 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718',
                assetName: 'vits-model-kokoro-date-zh.fst',
            },
            {
                path: 'number-zh.fst',
                size: 64482,
                sha256: '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd',
                assetName: 'vits-model-kokoro-number-zh.fst',
            },
            {
                path: 'phone-zh.fst',
                size: 88630,
                sha256: '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7',
                assetName: 'vits-model-kokoro-phone-zh.fst',
            },
        ],
    },
];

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

function sourceUrls(model, entry) {
    const base = `${model.repo}/resolve/${model.revision}/`;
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

function cacheDirFor(model) {
    return join(cacheRoot, model.cacheDir);
}

async function ensureFile(model, entry) {
    const dir = cacheDirFor(model);
    mkdirSync(dir, {recursive: true});
    const dest = join(dir, entry.path);
    const valid = async () => (
        existsSync(dest)
        && statSync(dest).size === entry.size
        && (await sha256File(dest)) === entry.sha256
    );
    if (await valid()) {
        log(`✓ 缓存命中 ${model.id}/${entry.path}`);
        return dest;
    }
    rmSync(dest, {force: true});
    let lastError = null;
    for (const url of sourceUrls(model, entry)) {
        const temp = `${dest}.part`;
        try {
            rmSync(temp, {force: true});
            log(`下载 ${url}`);
            await downloadOnce(url, temp);
            renameSync(temp, dest);
            if (!(await valid())) throw new Error('文件校验失败');
            log(`✓ 已下载 ${model.id}/${entry.path} (${formatBytes(entry.size)})`);
            return dest;
        } catch (err) {
            lastError = err;
            rmSync(temp, {force: true});
            log(`失败（${url}）：${err.message}`);
        }
    }
    throw lastError || new Error(`无法下载模型文件：${model.id}/${entry.path}`);
}

async function collectFiles(model, metaOnly) {
    const files = [];
    for (const entry of model.files) {
        if (metaOnly) {
            files.push({...entry});
            continue;
        }
        const file = await ensureFile(model, entry);
        const size = statSync(file).size;
        const sha256 = await sha256File(file);
        files.push({path: entry.path, size, sha256, assetName: entry.assetName});
    }
    return files;
}

function buildVoices(model, files) {
    const total = files.reduce((sum, entry) => sum + entry.size, 0);
    const sizeLabel = `约 ${Math.ceil(total / (1024 * 1024))}MB`;
    log(`模型 ${model.id}（${model.releaseTag}）：${model.voices.length} 个音色，${sizeLabel}（${total} 字节）`);
    const directRelease = `https://github.com/${REPO_SLUG}/releases/download/${model.releaseTag}/`;
    const bases = [
        directRelease,
        ...MIRROR_PREFIXES.map((prefix) => `${prefix}${directRelease}`),
    ];
    return model.voices.map((voice) => ({
        id: voice.id,
        label: voice.label,
        taskId: model.taskId,
        engine: model.engine,
        speakerId: voice.speakerId,
        modelDir: model.modelDir,
        modelFile: model.modelFile,
        sizeLabel,
        urlBases: bases,
        files,
    }));
}

function kotlinString(value) {
    return JSON.stringify(value);
}

function writeKotlinMeta(voices) {
    const lines = [
        'package com.jt.workbench',
        '',
        '// 由 client/scripts/build-vits-model.mjs 生成，请勿手工修改。',
        'object TtsModelMeta {',
        '    val VOICES = listOf(',
    ];
    for (const voice of voices) {
        lines.push('        TtsModel.Voice(');
        lines.push(`            id = ${kotlinString(voice.id)},`);
        lines.push(`            label = ${kotlinString(voice.label)},`);
        lines.push(`            taskId = ${kotlinString(voice.taskId)},`);
        lines.push(`            engine = ${kotlinString(voice.engine)},`);
        lines.push(`            speakerId = ${voice.speakerId},`);
        lines.push(`            modelDir = ${kotlinString(voice.modelDir)},`);
        lines.push(`            modelFile = ${kotlinString(voice.modelFile)},`);
        lines.push(`            sizeLabel = ${kotlinString(voice.sizeLabel)},`);
        lines.push('            urlBases = listOf(');
        for (const base of voice.urlBases) lines.push(`                ${kotlinString(base)},`);
        lines.push('            ),');
        lines.push('            files = listOf(');
        for (const entry of voice.files) {
            lines.push(`                TtsModel.ModelFile(${kotlinString(entry.path)}, ${entry.size}L, ${kotlinString(entry.sha256)}, ${kotlinString(entry.assetName)}),`);
        }
        lines.push('            ),');
        lines.push('        ),');
    }
    lines.push('    )');
    lines.push('}');
    lines.push('');
    mkdirSync(dirname(kotlinMetaPath), {recursive: true});
    writeFileSync(kotlinMetaPath, lines.join('\n'), 'utf8');
    log(`已生成 ${kotlinMetaPath}`);
}

function exportReleaseAssets(model, files, releaseDir) {
    if (!releaseDir) return;
    const dir = resolve(releaseDir);
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {recursive: true});
    let count = 0;
    for (const entry of files) {
        copyFileSync(join(cacheDirFor(model), entry.path), join(dir, entry.assetName));
        count += 1;
    }
    log(`已导出 ${count} 个 Release 资产到 ${dir}（${model.releaseTag}）`);
}

function parseArgs() {
    const args = process.argv.slice(2);
    let releaseDir = '';
    let tag = '';
    let metaOnly = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--release-dir') {
            releaseDir = args[++i] || '';
        } else if (args[i].startsWith('--release-dir=')) {
            releaseDir = args[i].slice('--release-dir='.length);
        } else if (args[i] === '--tag') {
            tag = args[++i] || '';
        } else if (args[i].startsWith('--tag=')) {
            tag = args[i].slice('--tag='.length);
        } else if (args[i] === '--meta-only') {
            metaOnly = true;
        } else {
            throw new Error(`未知参数：${args[i]}`);
        }
    }
    if (metaOnly && releaseDir) throw new Error('--meta-only 不能与 --release-dir 同时使用');
    return {releaseDir, tag, metaOnly};
}

async function main() {
    const {releaseDir, tag, metaOnly} = parseArgs();
    const selected = tag
        ? MODELS.filter((model) => model.releaseTag === tag)
        : MODELS;
    if (!selected.length) {
        const known = MODELS.map((model) => model.releaseTag).join(', ');
        throw new Error(`未知模型 tag：${tag}（可用：${known}）`);
    }
    const allVoices = [];
    for (const model of selected) {
        const files = await collectFiles(model, metaOnly);
        allVoices.push(...buildVoices(model, files));
        if (tag) exportReleaseAssets(model, files, releaseDir);
    }
    if (!tag) writeKotlinMeta(allVoices);
    if (!releaseDir) log('模型构建完成');
}

main().catch((err) => {
    console.error('[vits-model] 失败：', err);
    process.exit(1);
});
