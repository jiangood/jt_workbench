(function () {
    var API_BASE = "__API_BASE__";
    var IS_ANDROID = __IS_ANDROID__;
    window.__OPEN_ADMIN_API_BASE__ = API_BASE;

    var API_HOST = "";
    try { API_HOST = new URL(API_BASE).host.toLowerCase(); } catch (e) {}

    function invoke(cmd, args) {
        var tauri = window.__TAURI__;
        if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") {
            return Promise.reject(new Error("Tauri bridge unavailable"));
        }
        return tauri.core.invoke("plugin:jt-shell|" + cmd, args || {});
    }

    function mobile(command, payload) {
        return invoke("mobile_call", {command: command, payload: payload || {}}).catch(function () {});
    }

    function absoluteUrl(value) {
        try { return new URL(String(value || ""), location.href); } catch (e) { return null; }
    }

    function isApiUrl(u) {
        return !!u && (u.protocol === "http:" || u.protocol === "https:") && u.host.toLowerCase() === API_HOST;
    }

    function routeLink(rawHref, target, hasDownload) {
        var u = absoluteUrl(rawHref);
        if (!u) return false;
        if (u.protocol === "mailto:" || u.protocol === "tel:") {
            invoke("open_external", {url: u.href});
            return true;
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") return false;
        if (isApiUrl(u)) {
            if (u.pathname.indexOf("/api/file/") === 0 || u.pathname.indexOf("/file/") === 0) {
                if (hasDownload) {
                    if (IS_ANDROID) mobile("downloadUrl", {url: u.href});
                    else invoke("open_external", {url: u.href});
                } else if (IS_ANDROID) {
                    mobile("previewFile", {url: u.href});
                } else {
                    invoke("open_external", {url: u.href});
                }
                return true;
            }
            if (target === "_blank" && (u.pathname.indexOf("/api/book/download/") === 0 || u.pathname.indexOf("/api/sys-file/download/") === 0 || u.pathname.indexOf("/admin/book/download/") === 0 || u.pathname.indexOf("/admin/sys-file/download/") === 0)) {
                if (IS_ANDROID) mobile("downloadUrl", {url: u.href});
                else invoke("open_external", {url: u.href});
                return true;
            }
            return false;
        }
        invoke("open_external", {url: u.href});
        return true;
    }

    document.addEventListener("click", function (ev) {
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        var el = ev.target;
        while (el && el.nodeType === 1 && el.tagName !== "A") el = el.parentElement;
        if (!el || el.tagName !== "A") return;
        var href = el.getAttribute("href") || "";
        if (!href || href.charAt(0) === "#" || /^javascript:/i.test(href)) return;
        var hasDownload = el.hasAttribute("download");
        var handled;
        if (hasDownload && href.indexOf("blob:") === 0) return;
        try {
            handled = routeLink(href, (el.target || "").toLowerCase(), hasDownload);
        } catch (e) {
            handled = false;
        }
        if (handled) ev.preventDefault();
    }, true);

    var origOpen = window.open;
    window.open = function (url, target, features) {
        if (url) {
            var u = absoluteUrl(url);
            if (u && (u.protocol === "http:" || u.protocol === "https:")) {
                if (isApiUrl(u) && (u.pathname.indexOf("/api/file/") === 0 || u.pathname.indexOf("/file/") === 0)) {
                    if (IS_ANDROID) mobile("previewFile", {url: u.href});
                    else invoke("open_external", {url: u.href});
                    return null;
                }
                if (!isApiUrl(u)) {
                    invoke("open_external", {url: u.href});
                    return null;
                }
            }
        }
        return origOpen.call(window, url, target, features);
    };

    if (!IS_ANDROID) {
        window.JTDesktop = {
            checkUpdate: function () {
                invoke("check_update", {silent: false}).catch(function (e) {
                    console.warn("[jt-shell] check update failed", e);
                });
            }
        };
        return;
    }

    window.AndroidTTS = {
        startQueue: function (chunksJson, title) { mobile("ttsStart", {chunks: chunksJson || "[]", title: title || ""}); },
        appendQueue: function (chunksJson, title) { mobile("ttsAppend", {chunks: chunksJson || "[]", title: title || ""}); },
        pause: function () { mobile("ttsPause", {}); },
        resume: function () { mobile("ttsResume", {}); },
        stop: function () { mobile("ttsStop", {}); },
        setRate: function (rate) { mobile("ttsRate", {rate: String(rate)}); },
        setVolume: function (volume) { mobile("ttsVolume", {volume: String(volume)}); },
        openSettings: function () { mobile("ttsOpenSettings", {}); }
    };
    window.AndroidApp = {
        checkUpdate: function () { mobile("checkUpdate", {}); }
    };

    function reportFingerprint() {
        try {
            var fp = localStorage.getItem("oa-browser-fingerprint");
            if (fp) mobile("notifyFingerprint", {value: fp});
        } catch (e) {}
    }
    reportFingerprint();
    document.addEventListener("DOMContentLoaded", reportFingerprint, {once: true});
    window.addEventListener("load", reportFingerprint, {once: true});

    var blobMap = new Map();
    var origCreate = URL.createObjectURL.bind(URL);
    var origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
        var url = origCreate(obj);
        try { if (obj instanceof Blob) blobMap.set(url, obj); } catch (e) {}
        return url;
    };
    URL.revokeObjectURL = function (url) {
        try { setTimeout(function () { blobMap.delete(url); }, 120000); } catch (e) {}
        return origRevoke(url);
    };

    function toBase64(buffer) {
        var bytes = new Uint8Array(buffer);
        var binary = "";
        var step = 0x8000;
        for (var i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
        }
        return btoa(binary);
    }

    async function saveBlob(blob, name) {
        var id = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2);
        var mime = blob.type || "application/octet-stream";
        await mobile("blobStart", {id: id, name: name || "download.bin", mime: mime, size: blob.size});
        var chunk = 512 * 1024;
        for (var offset = 0; offset < blob.size; offset += chunk) {
            var buf = await blob.slice(offset, offset + chunk).arrayBuffer();
            await mobile("blobChunk", {id: id, data: toBase64(buf)});
        }
        await mobile("blobEnd", {id: id});
    }

    var origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
        try {
            var href = this.href || "";
            if (this.hasAttribute("download") && href.indexOf("blob:") === 0 && blobMap.has(href)) {
                saveBlob(blobMap.get(href), this.download || "download.bin").catch(function (e) {
                    console.warn("[jt-shell] save blob failed", e);
                });
                return;
            }
        } catch (e) {}
        return origClick.apply(this, arguments);
    };
})();
