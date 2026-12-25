#!/usr/bin/env node
/**
 * 构建 Android 听书离线语音模型（Piper VITS zh_CN-xiao_ya-medium INT8）。
 *
 * 流程：
 *   1. 下载固定版本的 Piper 中文单音色 INT8 模型包并校验 SHA-256
 *   2. 提取端侧运行所需文件（ONNX、词典、token、文本规则 FST）
 *   3. 生成 TtsModelMeta.kt（端侧下载清单/镜像地址/校验信息）
 *   4. 指定 --release-dir 时把模型文件按 GitHub Release 资产名复制出去
 *
 * 模型不随 APK 打包，APK 构建只需要本脚本生成的 TtsModelMeta.kt；
 * 模型资产上传到独立固定 prerelease，端侧按需下载。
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
const modelRoot = join(outputRoot, 'model');
const metaPath = join(outputRoot, 'meta.json');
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

const ARCHIVE_NAME = 'vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2';
const ARCHIVE_SIZE = 14016124;
const ARCHIVE_SHA256 = 'eab027e194e70289233cf12308373611fa4e2e96ef2d97354ef433ab663d831f';
const ARCHIVE_ROOT = 'vits-piper-zh_CN-xiao_ya-medium-int8';
const ARCHIVE_URLS = [
    'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/',
    'https://ghfast.top/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/',
    'https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/',
    'https://github.moeyy.xyz/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/',
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/',
].map((prefix) => prefix + ARCHIVE_NAME);

// 端侧实际使用的文件（相对模型目录）
const MODEL_FILES = [
    'zh_CN-xiao_ya-medium.onnx',
    'lexicon.txt',
    'tokens.txt',
    'date.fst',
    'number.fst',
    'phone.fst',
];

const VOICES = ['小雅'];
const MIRROR_PREFIXES = [
    'https://gh-proxy.com/',
    'https://ghfast.top/',
    'https://ghproxy.net/',
    'https://github.moeyy.xyz/',
];
const REPO_SLUG = 'jiangood/jt_workbench';
// 模型固定发布在一个独立的 prerelease tag 上，不随客户端版本每次发布
const VITS_MODEL_RELEASE_TAG = 'vits-model-v2';

function log(...args) {
    console.log('[vits-model]', ...args);
}

function formatBytes(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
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

async function prepareArchive() {
    mkdirSync(cacheRoot, {recursive: true});
    const dest = join(cacheRoot, ARCHIVE_NAME);
    const valid = async () => (
        existsSync(dest)
        && statSync(dest).size === ARCHIVE_SIZE
        && (await sha256File(dest)) === ARCHIVE_SHA256
    );
    if (await valid()) {
        log(`✓ 缓存命中 ${ARCHIVE_NAME}`);
        return dest;
    }
    rmSync(dest, {force: true});
    let lastError = null;
    for (const url of ARCHIVE_URLS) {
        const temp = `${dest}.part`;
        try {
            rmSync(temp, {force: true});
            log(`下载 ${url}`);
            await downloadOnce(url, temp);
            renameSync(temp, dest);
            if (!(await valid())) throw new Error('文件校验失败');
            log(`✓ 已下载 ${ARCHIVE_NAME} (${formatBytes(ARCHIVE_SIZE)})`);
            return dest;
        } catch (err) {
            lastError = err;
            rmSync(temp, {force: true});
            log(`失败（${url}）：${err.message}`);
        }
    }
    throw lastError || new Error('无法下载模型压缩包');
}

function prepareModel(archive) {
    mkdirSync(outputRoot, {recursive: true});
    mkdirSync(modelRoot, {recursive: true});
    const extractRoot = join(cacheRoot, 'extract');
    const rootDir = join(extractRoot, ARCHIVE_ROOT);
    if (!MODEL_FILES.every((name) => existsSync(join(rootDir, name)))) {
        rmSync(extractRoot, {recursive: true, force: true});
        mkdirSync(extractRoot, {recursive: true});
        const result = spawnSync('tar', ['-xjf', archive, '-C', extractRoot], {stdio: 'inherit'});
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`解压失败（退出码 ${result.status}）`);
    }
    for (const name of MODEL_FILES) {
        const source = join(rootDir, name);
        if (!existsSync(source)) throw new Error(`压缩包缺少文件：${name}`);
        copyFileSync(source, join(modelRoot, name));
    }
}

async function collectMeta() {
    const files = [];
    let total = 0;
    for (const name of MODEL_FILES) {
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
    const meta = {
        tag: VITS_MODEL_RELEASE_TAG,
        total,
        sizeLabel: `约 ${Math.ceil(total / (1024 * 1024))}MB`,
        files,
    };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    log(`模型总大小：${meta.sizeLabel}（${total} 字节）`);
    return meta;
}

function kotlinString(value) {
    return JSON.stringify(value);
}

function writeKotlinMeta(meta) {
    const directRelease = `https://github.com/${REPO_SLUG}/releases/download/${VITS_MODEL_RELEASE_TAG}/`;
    const bases = [
        directRelease,
        ...MIRROR_PREFIXES.map((prefix) => `${prefix}${directRelease}`),
    ];
    const lines = [
        'package com.jt.workbench',
        '',
        '// 由 client/scripts/build-vits-model.mjs 生成，请勿手工修改。',
        'object TtsModelMeta {',
        `    const val SIZE_LABEL = ${kotlinString(meta.sizeLabel)}`,
        `    val VOICES = listOf(${VOICES.map(kotlinString).join(', ')})`,
        '    val URL_BASES = listOf(',
        ...bases.map((base) => `        ${kotlinString(base)},`),
        '    )',
        '    val FILES = listOf(',
        ...meta.files.map((entry) => `        TtsModel.ModelFile(${kotlinString(entry.path)}, ${entry.size}L, ${kotlinString(entry.sha256)}, ${kotlinString(entry.assetName)}),`),
        '    )',
        '}',
        '',
    ];
    mkdirSync(dirname(kotlinMetaPath), {recursive: true});
    writeFileSync(kotlinMetaPath, lines.join('\n'), 'utf8');
    log(`已生成 ${kotlinMetaPath}`);
}

function exportReleaseAssets(meta, releaseDir) {
    if (!releaseDir) return;
    const dir = resolve(releaseDir);
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {recursive: true});
    for (const entry of meta.files) {
        copyFileSync(join(modelRoot, entry.path), join(dir, entry.assetName));
    }
    log(`已导出 ${meta.files.length} 个 Release 资产到 ${dir}`);
}

function parseArgs() {
    const args = process.argv.slice(2);
    let releaseDir = '';
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--release-dir') {
            releaseDir = args[++i] || '';
        } else if (args[i].startsWith('--release-dir=')) {
            releaseDir = args[i].slice('--release-dir='.length);
        } else {
            throw new Error(`未知参数：${args[i]}`);
        }
    }
    return {releaseDir};
}

async function main() {
    const {releaseDir} = parseArgs();
    const archive = await prepareArchive();
    prepareModel(archive);
    const meta = await collectMeta();
    writeKotlinMeta(meta);
    exportReleaseAssets(meta, releaseDir);
    log('模型构建完成');
}

main().catch((err) => {
    console.error('[vits-model] 失败：', err);
    process.exit(1);
});
