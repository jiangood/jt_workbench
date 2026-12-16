import {defineConfig, loadEnv} from 'vite';
import react from '@vitejs/plugin-react';
import openAdmin from '@jiangood/open-admin/vite-plugin';

const OPEN_ADMIN_HTTP_CLIENT_RE = /@jiangood[\\/]open-admin[\\/]src[\\/]framework[\\/]utils[\\/]HttpClient\.ts$/;

/** 临时补丁：3.4.3-SNAPSHOT.20261216122627 的 HttpClient 调用 getApiBaseUrl 但漏了导入，运行时会白屏 */
function patchOpenAdminHttpClient() {
    return {
        name: 'patch-open-admin-http-client',
        enforce: 'pre',
        transform(code, id) {
            if (!OPEN_ADMIN_HTTP_CLIENT_RE.test(id.replace(/[?#].*$/, ''))) return null;
            if (code.includes('getApiBaseUrl') && !/from\s+['"]\.\/ApiConfig['"]/.test(code)) {
                return {code: `import {getApiBaseUrl} from './ApiConfig';\n${code}`, map: null};
            }
            return null;
        },
    };
}


export default defineConfig(({mode, command}) => {
    const env = loadEnv(mode, process.cwd(), '');
    const servletContext = env.VITE_SERVER_SERVLET_CONTEXT_PATH;
    const serverPort = env.SERVER_PORT;
    const port = Number(env.PORT);

    return {
        plugins: [patchOpenAdminHttpClient(), react(), openAdmin()],
        base: command === 'build' ? './' : '/',
        build: {
            // 旧版 Android WebView / iOS Safari 不支持媒体查询范围语法（width<=768px），
            // 指定 CSS 目标让压缩器回退为 max-width/min-width，保证移动端断点生效。
            cssTarget: ['chrome100', 'safari15'],
        },
        optimizeDeps: {
            entries: [
                'index.html',
                './node_modules/@jiangood/open-admin/src/**/*.{ts,tsx,js,jsx}',
            ],
        },
        server: {
            port: port,
            // 精确匹配后端真实路径前缀，避免 context-path 为 "/" 时全量代理（会拦截前端静态资源）
            proxy: (() => {
                const proxy = {};
                const prefix = servletContext === '/' ? '' : servletContext;
                for (const p of ['admin', 'file', 'ureport']) {
                    proxy[prefix + '/' + p] = {
                        target: `http://127.0.0.1:${serverPort}`,
                        changeOrigin: true,
                        ws: true,
                    };
                }
                return proxy;
            })(),
        },
    };
});
