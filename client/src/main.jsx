import './polyfills.js';
import React, {useEffect, useMemo} from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider} from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';

import App from './App.jsx';
import {createAppTheme} from './ui/muiTheme.js';
import {useColorMode} from './ui/colorMode.js';
import './styles/app.css';
import './ui/shell.css';

function installAndroidInsetsBridge(retry = 0) {
    const bridge = window.jtAndroidInsets;
    if (!bridge || typeof bridge.getInsets !== 'function') {
        // 极少数情况下 JS 接口晚于页面脚本注入，短暂重试即可
        if (retry < 20) {
            window.setTimeout(() => installAndroidInsetsBridge(retry + 1), 100);
        }
        return;
    }
    const root = document.documentElement;
    const apply = () => {
        try {
            const raw = bridge.getInsets();
            const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!data || data.ready !== true) return;
            const setVar = (name, value) => {
                const n = Number(value);
                if (!Number.isFinite(n) || n < 0) return;
                root.style.setProperty(name, `${Math.round(n)}px`);
            };
            setVar('--jt-safe-top', data.top);
            setVar('--jt-safe-right', data.right);
            setVar('--jt-safe-bottom', data.bottom);
            setVar('--jt-safe-left', data.left);
        } catch {
            /* 桥接读取失败时退回 CSS 安全区兜底 */
        }
    };
    apply();
    window.addEventListener('jt-insets', apply);
}

if (typeof document !== 'undefined') {
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    const isTauri = typeof window !== 'undefined' && !!(window.__TAURI_INTERNALS__ || window.__TAURI__);
    document.documentElement.classList.add('jt-app');
    if (isTauri && /Android/i.test(ua)) {
        document.documentElement.classList.add('jt-android');
        installAndroidInsetsBridge();
    }
}

function Root() {
    const mode = useColorMode();
    const theme = useMemo(() => createAppTheme(mode), [mode]);

    useEffect(() => {
        const root = document.documentElement;
        root.dataset.theme = mode;
        root.style.colorScheme = mode;
    }, [mode]);

    return (
        <ThemeProvider theme={theme}>
            <CssBaseline/>
            <App/>
        </ThemeProvider>
    );
}

createRoot(document.getElementById('root')).render(<Root/>);
