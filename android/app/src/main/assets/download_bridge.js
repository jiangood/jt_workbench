/*
 * 在页面框架脚本之前注入，接管框架 HttpClient.download() 使用的
 * blob + <a download> 下载方式：Android WebView 不会把 blob: 交给
 * DownloadListener，所以这里把 Blob 分块通过 WebMessageListener 交给原生保存。
 *
 * 注意：HttpClient.download() 在 link.click() 之后会立即 revokeObjectURL，
 * 因此这里保存 Blob 对象本身，而不是再次 fetch(blobUrl)。
 */
(function () {
    if (window.__jtShellPatched) {
        return;
    }
    window.__jtShellPatched = true;

    var blobMap = new Map();
    var origCreate = URL.createObjectURL.bind(URL);
    var origRevoke = URL.revokeObjectURL.bind(URL);

    URL.createObjectURL = function (obj) {
        var url = origCreate(obj);
        try {
            if (obj instanceof Blob) {
                blobMap.set(url, obj);
            }
        } catch (e) {
        }
        return url;
    };

    URL.revokeObjectURL = function (url) {
        try {
            setTimeout(function () {
                blobMap.delete(url);
            }, 120000);
        } catch (e) {
        }
        return origRevoke(url);
    };

    function toBase64(buffer) {
        var bytes = new Uint8Array(buffer);
        var binary = '';
        var step = 0x8000;
        for (var i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
        }
        return btoa(binary);
    }

    async function saveBlob(blob, name) {
        if (!window.JTApp || typeof window.JTApp.postMessage !== 'function') {
            return false;
        }
        var id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2);
        var mime = blob.type || 'application/octet-stream';
        window.JTApp.postMessage(JSON.stringify({
            type: 'download-start',
            id: id,
            name: name,
            mime: mime,
            size: blob.size
        }));
        var chunk = 512 * 1024;
        for (var offset = 0; offset < blob.size; offset += chunk) {
            var buf = await blob.slice(offset, offset + chunk).arrayBuffer();
            window.JTApp.postMessage(JSON.stringify({
                type: 'download-chunk',
                id: id,
                data: toBase64(buf)
            }));
            await new Promise(function (resolve) {
                setTimeout(resolve, 0);
            });
        }
        window.JTApp.postMessage(JSON.stringify({type: 'download-end', id: id}));
        return true;
    }

    var origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
        try {
            var href = this.href || '';
            if (this.hasAttribute('download') && href.indexOf('blob:') === 0 && blobMap.has(href)) {
                saveBlob(blobMap.get(href), this.download || 'download.bin').catch(function (e) {
                    console.warn('[jt-shell] save blob failed', e);
                });
                return;
            }
        } catch (e) {
        }
        return origClick.apply(this, arguments);
    };

    /*
     * 听书：网页只检测 window.AndroidTTS 是否存在，命令通过应用同源的
     * WebMessageListener（JTApp）转发给原生 TTS 服务，避免额外暴露 JS 接口。
     */
    function postTts(payload) {
        try {
            if (window.JTApp && typeof window.JTApp.postMessage === 'function') {
                window.JTApp.postMessage(JSON.stringify(payload));
            }
        } catch (e) {
        }
    }

    window.AndroidTTS = {
        startQueue: function (chunksJson, title) {
            postTts({type: 'tts-start', chunks: chunksJson, title: title || ''});
        },
        appendQueue: function (chunksJson, title) {
            postTts({type: 'tts-append', chunks: chunksJson, title: title || ''});
        },
        pause: function () {
            postTts({type: 'tts-pause'});
        },
        resume: function () {
            postTts({type: 'tts-resume'});
        },
        stop: function () {
            postTts({type: 'tts-stop'});
        },
        setRate: function (rate) {
            postTts({type: 'tts-rate', rate: String(rate)});
        },
        setVolume: function (volume) {
            postTts({type: 'tts-volume', volume: String(volume)});
        },
        openSettings: function () {
            postTts({type: 'tts-settings'});
        }
    };

    window.AndroidApp = {
        checkUpdate: function () {
            postTts({type: 'check-update'});
        }
    };

    function sendFingerprint() {
        try {
            var fp = localStorage.getItem('oa-browser-fingerprint');
            if (fp && window.JTApp) {
                window.JTApp.postMessage(JSON.stringify({type: 'fingerprint', value: fp}));
            }
        } catch (e) {
        }
    }

    sendFingerprint();
    document.addEventListener('DOMContentLoaded', sendFingerprint, {once: true});
    window.addEventListener('load', sendFingerprint, {once: true});
})();
