import {defineConfig, loadEnv} from 'vite';
import react from '@vitejs/plugin-react';
import openAdmin from '@jiangood/open-admin/vite-plugin';


export default defineConfig(({mode}) => {
    const env = loadEnv(mode, process.cwd(), '');
    const serverPort = env.SERVER_PORT;
    const port = Number(env.PORT);

    return {
        // 客户端资源全部本地内嵌：关闭页面 lazy 分块，避免切换路由时的分块请求与 Suspense 等待
        plugins: [react(), openAdmin({lazy: false})],
        base: './',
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
