import './polyfills.js';
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider} from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';

import App from './App.jsx';
import theme from './ui/muiTheme.js';
import './styles/app.css';
import './ui/shell.css';

if (typeof document !== 'undefined') {
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    const isTauri = typeof window !== 'undefined' && !!(window.__TAURI_INTERNALS__ || window.__TAURI__);
    document.documentElement.classList.add('jt-app');
    if (isTauri && /Android/i.test(ua)) document.documentElement.classList.add('jt-android');
}

createRoot(document.getElementById('root')).render(
    <ThemeProvider theme={theme}>
        <CssBaseline/>
        <App/>
    </ThemeProvider>
);
