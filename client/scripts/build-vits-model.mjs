#!/usr/bin/env node
/**
 * 构建 Android 听书离线语音模型（Piper VITS 中文单音色 INT8，多音色可选）。
 *
 * 流程：
 *   1. 下载各音色固定版本的 Piper 中文单音色 INT8 模型包并校验 SHA-256
 *   2. 提取端侧运行所需文件（ONNX、词典、token、文本规则 FST）
 *   3. 生成 TtsModelMeta.kt（端侧下载清单/镜像地址/校验信息，按音色区分）
 *   4. 指定 --release-dir 时把模型文件按 GitHub Release 资产名复制出去
 *
 * 模型不随 APK 打包，APK 构建只需要本脚本生成的 TtsModelMeta.kt；
 * 模型资产按音色上传到各自固定发布的 prerelease，端侧按需下载。
 */
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {
    copyFileSync,
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    readFileSync,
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
const outputRoot = join(clientDir, '.vits-model-int8-cache');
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

// 顺序即端侧说话人索引（sid），新增音色请追加在末尾，保持旧索引稳定
const VOICE_MODELS = [
    {
        id: 'xiaoya',
        label: '女声 · 小雅',
        taskId: 'tts-vits-xiaoya-model',
        modelDir: 'tts/vits-piper-zh_CN-xiao_ya-medium',
        archiveName: 'vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2',
        archiveSize: 14016124,
        archiveSha256: 'eab027e194e70289233cf12308373611fa4e2e96ef2d97354ef433ab663d831f',
        archiveRoot: 'vits-piper-zh_CN-xiao_ya-medium-int8',
        modelFile: 'zh_CN-xiao_ya-medium.onnx',
        releaseTag: 'vits-model-v2',
    },
    {
        id: 'chaowen',
        label: '男声 · 超文',
        taskId: 'tts-vits-chaowen-model',
        modelDir: 'tts/vits-piper-zh_CN-chaowen-medium',
        archiveName: 'vits-piper-zh_CN-chaowen-medium-int8.tar.bz2',
        archiveSize: 14011298,
        archiveSha256: 'f5f7c8628427fbb259ea4b7ec1a9a822a0c04e3f267071f0abfa0610371d9e0c',
        archiveRoot: 'vits-piper-zh_CN-chaowen-medium-int8',
        modelFile: 'zh_CN-chaowen-medium.onnx',
        releaseTag: 'vits-model-v1',
    },
];

// 端侧实际使用的共用文本前端文件（相对模型目录）
const COMMON_MODEL_FILES = [
    'lexicon.txt',
    'tokens.txt',
    'date.fst',
    'number.fst',
    'phone.fst',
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

function archiveUrls(spec) {
    const base = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/';
    return [
        `https://gh-proxy.com/${base}${spec.archiveName}`,
        `https://ghfast.top/${base}${spec.archiveName}`,
        `https://ghproxy.net/${base}${spec.archiveName}`,
        `https://github.moeyy.xyz/${base}${spec.archiveName}`,
        `${base}${spec.archiveName}`,
    ];
}

function modelFilesFor(spec) {
    return [spec.modelFile, ...COMMON_MODEL_FILES];
}

function modelRootFor(spec) {
    return join(outputRoot, spec.id, 'model');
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

async function prepareArchive(spec) {
    mkdirSync(cacheRoot, {recursive: true});
    const dest = join(cacheRoot, spec.archiveName);
    const valid = async () => (
        existsSync(dest)
        && statSync(dest).size === spec.archiveSize
        && (await sha256File(dest)) === spec.archiveSha256
    );
    if (await valid()) {
        log(`✓ 缓存命中 ${spec.archiveName}`);
        return dest;
    }
    rmSync(dest, {force: true});
    let lastError = null;
    for (const url of archiveUrls(spec)) {
        const temp = `${dest}.part`;
        try {
            rmSync(temp, {force: true});
            log(`下载 ${url}`);
            await downloadOnce(url, temp);
            renameSync(temp, dest);
            if (!(await valid())) throw new Error('文件校验失败');
            log(`✓ 已下载 ${spec.archiveName} (${formatBytes(spec.archiveSize)})`);
            return dest;
        } catch (err) {
            lastError = err;
            rmSync(temp, {force: true});
            log(`失败（${url}）：${err.message}`);
        }
    }
    throw lastError || new Error(`无法下载模型压缩包：${spec.archiveName}`);
}

function prepareModel(spec, archive) {
    const modelRoot = modelRootFor(spec);
    mkdirSync(modelRoot, {recursive: true});
    const extractRoot = join(cacheRoot, 'extract', spec.id);
    const rootDir = join(extractRoot, spec.archiveRoot);
    const modelFiles = modelFilesFor(spec);
    if (!modelFiles.every((name) => existsSync(join(rootDir, name)))) {
        rmSync(extractRoot, {recursive: true, force: true});
        mkdirSync(extractRoot, {recursive: true});
        const result = spawnSync('tar', ['-xjf', archive, '-C', extractRoot], {stdio: 'inherit'});
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`解压失败（退出码 ${result.status}）`);
    }
    for (const name of modelFiles) {
        const source = join(rootDir, name);
        if (!existsSync(source)) throw new Error(`压缩包缺少文件：${name}`);
        copyFileSync(source, join(modelRoot, name));
    }
}

async function collectVoiceMeta(spec) {
    const modelRoot = modelRootFor(spec);
    const files = [];
    let total = 0;
    log(`音色 ${spec.label}（${spec.id}，${spec.releaseTag}）`);
    for (const name of modelFilesFor(spec)) {
        const source = join(modelRoot, name);
        const size = statSync(source).size;
        const sha256 = await sha256File(source);
        files.push({
            path: name,
            size,
            sha256,
            assetName: `vits-model-${name}`,
        });
        total += size;
        log(`  ${name}: ${formatBytes(size)}`);
    }
    const sizeLabel = `约 ${Math.ceil(total / (1024 * 1024))}MB`;
    log(`  模型总大小：${sizeLabel}（${total} 字节）`);
    return {
        ...spec,
        total,
        sizeLabel,
        files,
    };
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
        const directRelease = `https://github.com/${REPO_SLUG}/releases/download/${voice.releaseTag}/`;
        const bases = [
            directRelease,
            ...MIRROR_PREFIXES.map((prefix) => `${prefix}${directRelease}`),
        ];
        lines.push('        TtsModel.Voice(');
        lines.push(`            id = ${kotlinString(voice.id)},`);
        lines.push(`            label = ${kotlinString(voice.label)},`);
        lines.push(`            taskId = ${kotlinString(voice.taskId)},`);
        lines.push(`            modelDir = ${kotlinString(voice.modelDir)},`);
        lines.push(`            modelFile = ${kotlinString(voice.modelFile)},`);
        lines.push(`            sizeLabel = ${kotlinString(voice.sizeLabel)},`);
        lines.push('            urlBases = listOf(');
        for (const base of bases) lines.push(`                ${kotlinString(base)},`);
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

function exportReleaseAssets(voices, releaseDir) {
    if (!releaseDir) return;
    const dir = resolve(releaseDir);
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {recursive: true});
    let count = 0;
    for (const voice of voices) {
        const modelRoot = modelRootFor(voice);
        for (const entry of voice.files) {
            copyFileSync(join(modelRoot, entry.path), join(dir, entry.assetName));
            count += 1;
        }
    }
    const tags = [...new Set(voices.map((voice) => voice.releaseTag))].join(', ');
    log(`已导出 ${count} 个 Release 资产到 ${dir}（${tags}）`);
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
    const selected = tag
        ? VOICE_MODELS.filter((voice) => voice.releaseTag === tag)
        : VOICE_MODELS;
    if (!selected.length) {
        const known = VOICE_MODELS.map((voice) => voice.releaseTag).join(', ');
        throw new Error(`未知模型 tag：${tag}（可用：${known}）`);
    }
    const voices = [];
    for (const spec of selected) {
        const archive = await prepareArchive(spec);
        prepareModel(spec, archive);
        voices.push(await collectVoiceMeta(spec));
    }
    if (!tag) writeKotlinMeta(voices);
    exportReleaseAssets(voices, releaseDir);
    if (!releaseDir) log('模型构建完成');
}

main().catch((err) => {
    console.error('[vits-model] 失败：', err);
    process.exit(1);
});
