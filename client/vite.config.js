import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    plugins: [react()],
    clearScreen: false,
    server: {
        port: 1420,
        strictPort: true,
        host: '127.0.0.1',
        watch: {
            ignored: ['**/src-tauri/**'],
        },
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        rolldownOptions: {
            treeshake: {
                // @ionic/react 根入口聚合了全部组件，但大部分为未使用的重导出；
                // 显式按 sideEffects=false 处理，交由 Rolldown 仅保留实际导入的组件。
                moduleSideEffects(id) {
                    if (id.includes('node_modules') && id.includes('@ionic')) return false;
                    return true;
                },
            },
        },
    },
});
