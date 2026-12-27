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

if (typeof document !== 'undefined') {
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    const isTauri = typeof window !== 'undefined' && !!(window.__TAURI_INTERNALS__ || window.__TAURI__);
    document.documentElement.classList.add('jt-app');
    if (isTauri && /Android/i.test(ua)) document.documentElement.classList.add('jt-android');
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
