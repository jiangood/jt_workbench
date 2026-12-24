#!/usr/bin/env node
/**
 * 构建 Android 听书离线语音模型（MOSS-TTS-Nano INT8）。
 *
 * 流程：
 *   1. 下载固定版本的 FP32 ONNX 模型到 client/.moss-model-cache 并校验 SHA-256
 *   2. 调用 scripts/quantize_moss.py 生成 INT8 量化模型与去重后的共享外部数据
 *   3. 生成 TtsModelMeta.kt（端侧下载清单/镜像地址/校验信息）
 *   4. 指定 --release-dir 时把模型文件按 GitHub Release 资产名复制出去
 *
 * 模型不随 APK 打包，APK 构建只需要本脚本生成的 TtsModelMeta.kt；
 * 模型资产由 clients.yml 上传到同一 GitHub Release，端侧按需下载。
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
const repoDir = resolve(clientDir, '..');
const cacheRoot = join(clientDir, '.moss-model-cache');
const outputRoot = join(clientDir, '.moss-model-int8-cache');
const modelRoot = join(outputRoot, 'model');
const metaPath = join(outputRoot, 'meta.json');
const markerPath = join(outputRoot, 'build.sha256');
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
const rustMetaPath = join(clientDir, 'src-tauri', 'src', 'tts_model_meta.rs');

const REPOS = {
    tts: {
        id: 'OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX',
        revision: '1a901c370ea95b087bb36ed0b6e227c51c9801ef',
        dir: 'MOSS-TTS-Nano-100M-ONNX',
    },
    codec: {
        id: 'OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX',
        revision: 'ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae',
        dir: 'MOSS-Audio-Tokenizer-Nano-ONNX',
    },
};

// 源 FP32 文件，只用于构建期下载/量化（tokenizer.model 仅用于生成 tokenizer.json）
const SOURCE_FILES = [
    ['tts', 'browser_poc_manifest.json', 503354, ''],
    ['tts', 'tokenizer.model', 470897, 'c353ee1479b536bf414c1b247f5542b6607fb8ae91320e5af1781fee200fddff'],
    ['tts', 'tts_browser_onnx_meta.json', 4487, ''],
    ['tts', 'moss_tts_prefill.onnx', 283305, 'd56126dcd0574c2f15d98fc6b35eda68d0386b5bd9c5e38e28548d6f2ea8f3db'],
    ['tts', 'moss_tts_decode_step.onnx', 291483, '698cbc2fc1c2feca16e5895614ed52bbb32ded10f236c076f477b2e69abf32d8'],
    ['tts', 'moss_tts_local_fixed_sampled_frame.onnx', 471262, '40cdb00efc171c450cf91468e01429caa41b0252222cd308e978f58fe354afa8'],
    ['tts', 'moss_tts_global_shared.data', 440813568, 'bce8312c3df6a44545302cae229b61054fe0672e0b252ba59cba47adeed831dc'],
    ['tts', 'moss_tts_local_shared.data', 229678080, 'bae7782032c0fb12490ab42afe009f87ae6c75a0f0596fc7b5c08e4d5ee93916'],
    ['codec', 'codec_browser_onnx_meta.json', 17036, ''],
    ['codec', 'moss_audio_tokenizer_decode_full.onnx', 681902, '0fbbafe3fd4afa2a019af5c5ced204af6e2d1db044fa40f021525d2aee95b4ac'],
    ['codec', 'moss_audio_tokenizer_decode_shared.data', 44198912, 'e69d52e0f4e84ca27850557ee54face46632d3a5a16c89bd246c7c408466dcad'],
];

// 量化后随 Release 发布、由端侧按需下载的文件（相对模型目录）
const PUBLISH_FILES = [
    ['tts', 'browser_poc_manifest.json'],
    ['tts', 'tokenizer.json'],
    ['tts', 'tts_browser_onnx_meta.json'],
    ['tts', 'moss_tts_prefill.onnx'],
    ['tts', 'moss_tts_decode_step.onnx'],
    ['tts', 'moss_tts_local_fixed_sampled_frame.onnx'],
    ['tts', 'moss_tts_global_shared.data'],
    ['tts', 'moss_tts_local_shared.data'],
    ['codec', 'codec_browser_onnx_meta.json'],
    ['codec', 'moss_audio_tokenizer_decode_full.onnx'],
    ['codec', 'moss_audio_tokenizer_decode_shared.data'],
];

const VOICES = ['Junhao', 'Zhiming', 'Weiguo', 'Xiaoyu', 'Yuewen', 'Lingyu', 'Trump', 'Ava', 'Bella', 'Adam', 'Nathan', 'Soyo', 'Saki', 'Mortis', 'Umiri', 'Mei', 'Anon', 'Arisa'];
const MIRROR_PREFIXES = [
    'https://gh-proxy.com/',
    'https://ghfast.top/',
    'https://ghproxy.net/',
    'https://github.moeyy.xyz/',
];
const REPO_SLUG = 'jiangood/jt_workbench';

function log(...args) {
    console.log('[moss-model]', ...args);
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

async function download(repo, file, dest) {
    const path = encodeURI(file);
    const urls = [
        `https://hf-mirror.com/${repo.id}/resolve/${repo.revision}/${path}`,
        `https://huggingface.co/${repo.id}/resolve/${repo.revision}/${path}`,
    ];
    let lastError = null;
    for (const url of urls) {
        const temp = `${dest}.part`;
        try {
            rmSync(temp, {force: true});
            log(`下载 ${repo.dir}/${file}`);
            await downloadOnce(url, temp);
            renameSync(temp, dest);
            return;
        } catch (err) {
            lastError = err;
            rmSync(temp, {force: true});
            log(`失败（${url}）：${err.message}`);
        }
    }
    throw lastError || new Error(`无法下载 ${file}`);
}

function readVarint(buf, cursor) {
    let result = 0;
    let shift = 0;
    let index = cursor;
    while (index < buf.length) {
        const byte = buf[index++];
        result |= (byte & 0x7f) << shift;
        if (byte < 0x80) return {value: result >>> 0, next: index};
        shift += 7;
        if (shift > 35) throw new Error('Invalid protobuf varint');
    }
    throw new Error('Truncated protobuf varint');
}

function* protoFields(buf) {
    let cursor = 0;
    while (cursor < buf.length) {
        const key = readVarint(buf, cursor);
        cursor = key.next;
        const field = key.value >>> 3;
        const wire = key.value & 7;
        if (wire === 0) {
            const value = readVarint(buf, cursor);
            cursor = value.next;
            yield {field, wire, value: value.value};
        } else if (wire === 1) {
            yield {field, wire, value: buf.subarray(cursor, cursor + 8)};
            cursor += 8;
        } else if (wire === 2) {
            const len = readVarint(buf, cursor);
            cursor = len.next;
            const value = buf.subarray(cursor, cursor + len.value);
            cursor += len.value;
            yield {field, wire, value};
        } else if (wire === 5) {
            yield {field, wire, value: buf.subarray(cursor, cursor + 4)};
            cursor += 4;
        } else {
            throw new Error(`Unsupported protobuf wire type: ${wire}`);
        }
    }
}

function convertTokenizer(modelPath, outputPath) {
    const data = readFileSync(modelPath);
    const pieces = [];
    for (const top of protoFields(data)) {
        if (top.field !== 1 || top.wire !== 2) continue;
        let piece = '';
        let score = 0;
        let type = 1;
        for (const sub of protoFields(top.value)) {
            if (sub.field === 1 && sub.wire === 2) {
                piece = sub.value.toString('utf8');
            } else if (sub.field === 2 && sub.wire === 5) {
                score = sub.value.readFloatLE(0);
            } else if (sub.field === 3 && sub.wire === 0) {
                type = sub.value;
            }
        }
        if (piece.length) pieces.push([piece, score, type]);
    }
    if (pieces.length < 1000) throw new Error(`Unexpected tokenizer size: ${pieces.length}`);
    writeFileSync(outputPath, JSON.stringify({pieces}), 'utf8');
    log(`tokenizer.json 已生成：${pieces.length} 个词片，${formatBytes(statSync(outputPath).size)}`);
}

async function prepareSource() {
    mkdirSync(cacheRoot, {recursive: true});
    const totalBytes = SOURCE_FILES.reduce((sum, item) => sum + item[2], 0);
    log(`准备 FP32 源模型到 ${cacheRoot}（约 ${formatBytes(totalBytes)}）`);
    for (const [repoKey, file, expectedSize, expectedSha] of SOURCE_FILES) {
        const repo = REPOS[repoKey];
        const cached = join(cacheRoot, repo.dir, file);
        mkdirSync(dirname(cached), {recursive: true});
        const valid = async () => {
            if (!existsSync(cached)) return false;
            if (statSync(cached).size !== expectedSize) return false;
            return !expectedSha || (await sha256File(cached)) === expectedSha;
        };
        if (await valid()) {
            log(`✓ 缓存命中 ${repo.dir}/${file}`);
        } else {
            rmSync(cached, {force: true});
            await download(repo, file, cached);
            if (!(await valid())) {
                rmSync(cached, {force: true});
                throw new Error(`文件校验失败：${repo.dir}/${file}`);
            }
            log(`✓ 已下载 ${repo.dir}/${file} (${formatBytes(expectedSize)})`);
        }
    }
    convertTokenizer(
        join(cacheRoot, REPOS.tts.dir, 'tokenizer.model'),
        join(cacheRoot, REPOS.tts.dir, 'tokenizer.json'),
    );
}

function buildHash() {
    const files = [
        join(scriptDir, 'build-moss-model.mjs'),
        join(scriptDir, 'quantize_moss.py'),
        join(scriptDir, 'moss-model-requirements.txt'),
    ];
    const hash = createHash('sha256');
    for (const file of files) {
        hash.update(readFileSync(file));
    }
    hash.update(JSON.stringify({tts: REPOS.tts.revision, codec: REPOS.codec.revision}));
    return hash.digest('hex');
}

function expectedModelPaths() {
    return PUBLISH_FILES
        .filter(([repoKey, file]) => !file.endsWith('.json') && file !== 'tokenizer.json')
        .map(([repoKey, file]) => join(modelRoot, REPOS[repoKey].dir, file));
}

function runQuantize() {
    const python = process.env.MOSS_PYTHON || 'python3';
    const script = join(scriptDir, 'quantize_moss.py');
    log(`使用 ${python} 量化模型`);
    const result = spawnSync(
        python,
        [script, '--input-dir', cacheRoot, '--output-dir', modelRoot],
        {stdio: 'inherit'},
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`量化脚本失败（退出码 ${result.status}）`);
}

function prepareModel() {
    mkdirSync(outputRoot, {recursive: true});
    const marker = buildHash();
    const ready = existsSync(markerPath)
        && readFileSync(markerPath, 'utf8').trim() === marker
        && expectedModelPaths().every((file) => existsSync(file));
    if (ready) {
        log('✓ 量化结果已缓存，跳过量化');
    } else {
        rmSync(modelRoot, {recursive: true, force: true});
        rmSync(markerPath, {force: true});
        runQuantize();
        for (const file of expectedModelPaths()) {
            if (!existsSync(file)) throw new Error(`量化输出缺失：${file}`);
        }
        writeFileSync(markerPath, marker, 'utf8');
    }
    // 同步 JSON 元数据与分词器（体积很小，每次构建都覆盖）
    const copies = [
        [join(cacheRoot, REPOS.tts.dir, 'browser_poc_manifest.json'), join(modelRoot, REPOS.tts.dir, 'browser_poc_manifest.json')],
        [join(cacheRoot, REPOS.tts.dir, 'tts_browser_onnx_meta.json'), join(modelRoot, REPOS.tts.dir, 'tts_browser_onnx_meta.json')],
        [join(cacheRoot, REPOS.tts.dir, 'tokenizer.json'), join(modelRoot, REPOS.tts.dir, 'tokenizer.json')],
        [join(cacheRoot, REPOS.codec.dir, 'codec_browser_onnx_meta.json'), join(modelRoot, REPOS.codec.dir, 'codec_browser_onnx_meta.json')],
    ];
    for (const [from, to] of copies) {
        mkdirSync(dirname(to), {recursive: true});
        copyFileSync(from, to);
    }
}

async function collectMeta() {
    const files = [];
    let total = 0;
    for (const [repoKey, file] of PUBLISH_FILES) {
        const source = join(modelRoot, REPOS[repoKey].dir, file);
        const size = statSync(source).size;
        const sha256 = await sha256File(source);
        const relPath = `${REPOS[repoKey].dir}/${file}`;
        files.push({
            path: relPath,
            size,
            sha256,
            assetName: `moss-int8-${file}`,
        });
        total += size;
        log(`  ${relPath}: ${formatBytes(size)}`);
    }
    const version = (process.env.VERSION || readFileSync(join(repoDir, 'VERSION'), 'utf8'))
        .trim()
        .replace(/^v/i, '');
    const meta = {
        version,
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
    const tag = `v${meta.version}`;
    const directRelease = `https://github.com/${REPO_SLUG}/releases/download/${tag}/`;
    const bases = [
        directRelease,
        ...MIRROR_PREFIXES.map((prefix) => `${prefix}${directRelease}`),
        `https://github.com/${REPO_SLUG}/releases/latest/download/`,
    ];
    const lines = [
        'package com.jt.workbench',
        '',
        '// 由 client/scripts/build-moss-model.mjs 生成，请勿手工修改。',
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

function writeRustMeta(meta) {
    const lines = [
        '// 由 client/scripts/build-moss-model.mjs 生成，请勿手工修改。',
        '',
        'pub struct ModelFileSpec {',
        "    pub path: &'static str,",
        "    pub asset: &'static str,",
        '    pub size: u64,',
        "    pub sha256: &'static str,",
        '}',
        '',
        'pub const NETDISK_DIR: &str = "听书模型/moss-tts-nano-int8";',
        '',
        'pub const FILES: &[ModelFileSpec] = &[',
        ...meta.files.map((entry) => `    ModelFileSpec { path: ${kotlinString(entry.path)}, asset: ${kotlinString(entry.assetName)}, size: ${entry.size}, sha256: ${kotlinString(entry.sha256)} },`),
        '];',
        '',
    ];
    writeFileSync(rustMetaPath, lines.join('\n'), 'utf8');
    log(`已生成 ${rustMetaPath}`);
}

function exportReleaseAssets(meta, releaseDir) {
    if (!releaseDir) return;
    const dir = resolve(releaseDir);
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {recursive: true});
    for (const entry of meta.files) {
        const repoKey = entry.path.startsWith(`${REPOS.codec.dir}/`) ? 'codec' : 'tts';
        const rel = entry.path.slice(REPOS[repoKey].dir.length + 1);
        const source = join(modelRoot, REPOS[repoKey].dir, rel);
        const target = join(dir, entry.assetName);
        copyFileSync(source, target);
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
    await prepareSource();
    prepareModel();
    const meta = await collectMeta();
    writeKotlinMeta(meta);
    writeRustMeta(meta);
    exportReleaseAssets(meta, releaseDir);
    log('模型构建完成');
}

main().catch((err) => {
    console.error('[moss-model] 失败：', err);
    process.exit(1);
});
