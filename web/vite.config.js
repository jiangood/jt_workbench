import {defineConfig, loadEnv} from 'vite';
import react from '@vitejs/plugin-react';
import openAdmin from '@jiangood/open-admin/vite-plugin';

/**
 * 客户端资源全部本地内嵌，页面改为静态引入：
 * 避免切换路由时动态加载分块与 Suspense 加载态，导航更接近原生。
 */
function eagerRoutesPlugin() {
    return {
        name: 'jt-eager-routes',
        enforce: 'post',
        transform(code, id) {
            if (id !== '\0open-admin:routes' || !code.includes('React.lazy')) return null;
            const staticImports = [];
            const next = code.replace(
                /\bconst\s+(P\d+)\s*=\s*React\.lazy\(\(\)\s*=>\s*import\(([^)]+)\)\);?/g,
                (_, name, specifier) => {
                    staticImports.push(`import ${name} from ${specifier};`);
                    return '';
                },
            );
            if (!staticImports.length) return null;
            return {code: `${staticImports.join('\n')}\n${next}`, map: null};
        },
    };
}

export default defineConfig(({mode}) => {
    const env = loadEnv(mode, process.cwd(), '');
    const serverPort = env.SERVER_PORT;
    const port = Number(env.PORT);

    return {
        plugins: [react(), openAdmin(), eagerRoutesPlugin()],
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
