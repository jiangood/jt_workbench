import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {defineConfig, loadEnv} from 'vite';
import react from '@vitejs/plugin-react';
import openAdmin from '@jiangood/open-admin/vite-plugin';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({mode}) => {
    const env = loadEnv(mode, process.cwd(), '');
    const serverPort = env.SERVER_PORT;
    const port = Number(env.PORT);

    return {
        plugins: [react(), openAdmin()],
        base: './',
        resolve: {
            alias: [
                // 移动端单页布局改为保留最近页面（不卸载），避免每次切页重新请求与闪烁
                {
                    find: /^\.\/SinglePageLayout$/,
                    replacement: path.resolve(rootDir, 'src/smooth/KeepAliveSinglePageLayout.jsx'),
                },
            ],
        },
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
            proxy: {
                '/api': {
                    target: `http://127.0.0.1:${serverPort}`,
                    changeOrigin: true,
                    ws: true,
                },
            },
        },
    };
});
