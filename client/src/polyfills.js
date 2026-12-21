// pdf.js 6 依赖较新的 Uint8Array 十六进制/Base64 提案方法；
// 部分 Android WebView / 旧 Chromium 尚未提供，启动时补齐。
if (typeof Uint8Array !== 'undefined') {
    if (!Uint8Array.prototype.toHex) {
        Object.defineProperty(Uint8Array.prototype, 'toHex', {
            configurable: true,
            writable: true,
            value: function toHex() {
                let out = '';
                for (let i = 0; i < this.length; i++) {
                    out += this[i].toString(16).padStart(2, '0');
                }
                return out;
            },
        });
    }
    if (!Uint8Array.prototype.toBase64) {
        Object.defineProperty(Uint8Array.prototype, 'toBase64', {
            configurable: true,
            writable: true,
            value: function toBase64() {
                let binary = '';
                const chunk = 0x8000;
                for (let i = 0; i < this.length; i += chunk) {
                    binary += String.fromCharCode.apply(null, this.subarray(i, i + chunk));
                }
                return btoa(binary);
            },
        });
    }
    if (!Uint8Array.fromBase64) {
        Uint8Array.fromBase64 = function fromBase64(value) {
            const binary = atob(String(value ?? '').replace(/\s+/g, ''));
            const out = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
            return out;
        };
    }
}
