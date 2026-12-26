import './polyfills.js';
import React from 'react';
import {createRoot} from 'react-dom/client';
import {initialize} from '@ionic/core/components';
import {ThemeProvider} from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';

import '@ionic/react/css/core.css';
import '@ionic/react/css/normalize.css';
import '@ionic/react/css/structure.css';
import '@ionic/react/css/typography.css';
import './ui/icons.js';
import './ui/theme.css';

import App from './App.jsx';
import theme from './ui/muiTheme.js';
import './styles/app.css';
import './ui/shell.css';

// 等价于 setupIonicReact({mode: 'md'})，但避免从 @ionic/react 根入口导入导致整包 Ionic 进入主包
if (typeof document !== 'undefined') document.documentElement.classList.add('ion-ce');
initialize({mode: 'md'});

createRoot(document.getElementById('root')).render(
    <ThemeProvider theme={theme}>
        <CssBaseline/>
        <App/>
    </ThemeProvider>
);
