#!/usr/bin/env node
/**
 * 下载并准备 MOSS-TTS-Nano 离线语音模型（仅构建期需要联网，运行时完全离线）。
 *
 * 产物写入 Android 工程 assets：
 *   client/src-tauri/gen/android/app/src/main/assets/moss/
 * 模型版本固定到 Hugging Face 提交哈希并逐文件校验 SHA-256。
 * 同时把官方 tokenizer.model 转成纯 JSON，供端侧 Kotlin 分词器直接读取。
 */
import {createHash} from 'node:crypto';
import {copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import https from 'node:https';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const clientDir = resolve(scriptDir, '..');
const assetRoot = join(clientDir, 'src-tauri', 'gen', 'android', 'app', 'src', 'main', 'assets', 'moss');
const cacheRoot = join(clientDir, '.moss-model-cache');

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

const FILES = [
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

async function download(repo, file, dest, revision) {
    const path = encodeURI(file);
    const urls = [
        `https://hf-mirror.com/${repo.id}/resolve/${revision}/${path}`,
        `https://huggingface.co/${repo.id}/resolve/${revision}/${path}`,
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
    const pieces = [];    for (const top of protoFields(data)) {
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

async function main() {
    mkdirSync(assetRoot, {recursive: true});
    mkdirSync(cacheRoot, {recursive: true});
    const totalBytes = FILES.reduce((sum, item) => sum + item[2], 0);
    log(`准备模型资源到 ${assetRoot}（约 ${formatBytes(totalBytes)}）`);

    for (const [repoKey, file, expectedSize, expectedSha] of FILES) {
        const repo = REPOS[repoKey];
        const cached = join(cacheRoot, repo.dir, file);
        const target = join(assetRoot, repo.dir, file);
        mkdirSync(dirname(cached), {recursive: true});
        mkdirSync(dirname(target), {recursive: true});

        const valid = async (path) => {
            if (!existsSync(path)) return false;
            const size = statSync(path).size;
            if (size !== expectedSize) return false;
            if (expectedSha && (await sha256File(path)) !== expectedSha) return false;
            return true;
        };

        if (!(await valid(cached))) {
            await download(repo, file, cached, repo.revision);
            if (!(await valid(cached))) {
                rmSync(cached, {force: true});
                throw new Error(`文件校验失败：${repo.dir}/${file}`);
            }
        }
        // tokenizer.model 只在构建期用于生成 tokenizer.json，不随 APK 打包
        if (file !== 'tokenizer.model' && (!(await valid(target)) || (expectedSha && (await sha256File(target)) !== expectedSha))) {
            rmSync(target, {force: true});
            copyFileSync(cached, target);
        }
        log(`✓ ${repo.dir}/${file} (${formatBytes(expectedSize)})`);
    }

    const tokenizerJson = join(assetRoot, REPOS.tts.dir, 'tokenizer.json');
    convertTokenizer(join(cacheRoot, REPOS.tts.dir, 'tokenizer.model'), tokenizerJson);
    log('模型资源准备完成');
}

main().catch((err) => {
    console.error('[moss-model] 失败：', err);
    process.exit(1);
});
