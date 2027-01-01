import React, {useCallback, useEffect, useRef, useState} from 'react';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Toolbar from '@mui/material/Toolbar';
import CloseIcon from '@mui/icons-material/Close';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import HomeOutlinedIcon from '@mui/icons-material/HomeOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import MenuIcon from '@mui/icons-material/Menu';
import FormatListBulletedOutlinedIcon from '@mui/icons-material/FormatListBulletedOutlined';
import MenuBookOutlinedIcon from '@mui/icons-material/MenuBookOutlined';
import MusicNoteOutlinedIcon from '@mui/icons-material/MusicNoteOutlined';
import NotificationsOutlinedIcon from '@mui/icons-material/NotificationsOutlined';
import PublicOutlinedIcon from '@mui/icons-material/PublicOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import TrendingUpOutlinedIcon from '@mui/icons-material/TrendingUpOutlined';
import {api, errorText} from './api.js';
import {useAndroidBack} from './useAndroidBack.js';
import SettingsPage from './pages/SettingsPage.jsx';
import NotesPage from './pages/NotesPage.jsx';
import NetdiskPage from './pages/NetdiskPage.jsx';
import BooksPage from './pages/BooksPage.jsx';
import MusicPage from './pages/MusicPage.jsx';
import ZsxqPage from './pages/ZsxqPage.jsx';
import RemindersPage from './pages/RemindersPage.jsx';
import StockPage from './pages/StockPage.jsx';
import TasksPage from './pages/TasksPage.jsx';
import HomePage from './pages/HomePage.jsx';
import BrandLogo from './components/Logo.jsx';
import {isAndroidClient} from './speech.js';
import MusicMiniBar from './components/MusicMiniBar.jsx';
import NowPlayingPlayer from './components/NowPlayingPlayer.jsx';
import {GlobalSpeechMiniBar, SpeechGlobalToast} from './components/SpeechPlayerUi.jsx';
import {SpeechSettingsModal} from './components/SpeechSettingsModal.jsx';
import {initMusicPlayer, releaseMusicPlayer, useMusicSelector} from './musicPlayer.js';
import {setBookProgressAuthorized} from './bookProgress.js';
import {setHomeShortcutsAuthorized} from './homeShortcuts.js';
import {
    closeSpeechSettings,
    initSpeechPlayer,
    stopSpeech,
    useSpeechPlayer,
} from './speechPlayer.js';

const PAGES = [
    {key: 'home', label: '首页', icon: HomeOutlinedIcon},
    {key: 'notes', label: '笔记', icon: DescriptionOutlinedIcon},
    {key: 'books', label: '书籍', icon: MenuBookOutlinedIcon},
    {key: 'music', label: '音乐', icon: MusicNoteOutlinedIcon},
    {key: 'zsxq', label: '星球', icon: PublicOutlinedIcon},
    {key: 'stock', label: '鱼池', icon: TrendingUpOutlinedIcon},
    {key: 'netdisk', label: '网盘', icon: CloudOutlinedIcon},
];

const TASK_PAGE = {key: 'tasks', label: '任务', icon: FormatListBulletedOutlinedIcon};
const REMINDER_PAGE = {key: 'reminders', label: '提醒', icon: NotificationsOutlinedIcon};
function NavItemButton({item, active, onClick}) {
    const Icon = item.icon;
    return (
        <ListItem disablePadding>
            <ListItemButton
                component="button"
                type="button"
                selected={active}
                className={`jt-nav-item ${active ? 'is-active' : ''}`.trim()}
                aria-current={active ? 'page' : undefined}
                onClick={onClick}
            >
                <ListItemIcon className="jt-nav-icon"><Icon/></ListItemIcon>
                <ListItemText primary={item.label}/>
            </ListItemButton>
        </ListItem>
    );
}

function BellButton({active, onClick, className = ''}) {
    return (
        <IconButton
            color="inherit"
            className={`jt-header-btn ${active ? 'is-active' : ''} ${className}`.trim()}
            onClick={onClick}
            aria-label="提醒"
            title="提醒"
        >
            <NotificationsOutlinedIcon/>
        </IconButton>
    );
}

export default function App() {
    const [status, setStatus] = useState(null);
    const [page, setPage] = useState('home');
    const [pageHistory, setPageHistory] = useState([]);
    const [openTarget, setOpenTarget] = useState(null);
    const openTargetNonceRef = useRef(0);
    const pageRef = useRef('home');
    const historyRef = useRef([]);
    const contentRef = useRef(null);
    const [bootError, setBootError] = useState('');
    const [playerOpen, setPlayerOpen] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const activeTrackId = useMusicSelector((value) => value.currentTrack?.id || null);
    const speech = useSpeechPlayer();
    const speechActive = !!speech.book && (speech.status !== 'idle' || speech.starting);
    const hasMusicMini = !!activeTrackId;
    const hasSpeechMini = speechActive;
    const hasMini = hasMusicMini || hasSpeechMini;
    const navPages = isAndroidClient() ? PAGES : [...PAGES, TASK_PAGE];

    const navigate = useCallback((next, target = null) => {
        setMenuOpen(false);
        if (!next) return;
        if (target && typeof target === 'object') {
            openTargetNonceRef.current += 1;
            const nonce = openTargetNonceRef.current;
            setOpenTarget({...target, nonce});
            if (next === pageRef.current) return;
        }
        if (next === pageRef.current) return;
        historyRef.current = [...historyRef.current.slice(-19), pageRef.current];
        setPageHistory(historyRef.current);
        pageRef.current = next;
        setPage(next);
    }, []);

    const consumeOpenTarget = useCallback((nonce) => {
        setOpenTarget((prev) => (prev && prev.nonce === nonce ? null : prev));
    }, []);

    const goBack = useCallback(() => {
        if (!historyRef.current.length) return false;
        const previous = historyRef.current[historyRef.current.length - 1];
        historyRef.current = historyRef.current.slice(0, -1);
        setPageHistory(historyRef.current);
        pageRef.current = previous;
        setPage(previous);
        return true;
    }, []);

    useAndroidBack(goBack, {enabled: pageHistory.length > 0, priority: -10});
    useAndroidBack(() => {
        setMenuOpen(false);
        return true;
    }, {enabled: menuOpen, priority: 10});

    useEffect(() => {
        if (contentRef.current) contentRef.current.scrollTop = 0;
    }, [page]);

    useEffect(() => {
        initMusicPlayer();
        initSpeechPlayer();
    }, []);

    // 听书页点击「原文」时切换到书籍页，由 BooksPage 打开对应书籍的阅读器
    const handledRevealTokenRef = useRef(0);
    useEffect(() => {
        const token = speech.reveal?.token || 0;
        if (!token || token === handledRevealTokenRef.current) return;
        handledRevealTokenRef.current = token;
        navigate('books');
    }, [speech.reveal?.token, navigate]);

    useEffect(() => {
        let disposed = false;
        let listener = null;
        import('@tauri-apps/api/core')
            .then(({addPluginListener}) =>
                addPluginListener('update-service', 'update-cancel', () => {
                    api.cancelUpdateDownload().catch(() => {});
                })
            )
            .then((handle) => {
                if (disposed) handle?.unregister?.();
                else listener = handle;
            })
            .catch(() => {});
        return () => {
            disposed = true;
            try {
                const result = listener?.unregister?.();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch {
                /* ignore */
            }
        };
    }, []);

    useEffect(() => {
        setBookProgressAuthorized(!!status?.authorized);
        setHomeShortcutsAuthorized(!!status?.authorized);
    }, [status?.authorized]);

    useEffect(() => {
        if (status && !status.authorized) {
            releaseMusicPlayer();
            stopSpeech();
            setPlayerOpen(false);
        }
    }, [status?.authorized]);

    useEffect(() => {
        if (!activeTrackId) setPlayerOpen(false);
    }, [activeTrackId]);

    useEffect(() => {
        let disposed = false;
        (async () => {
            try {
                const next = await api.status();
                if (disposed) return;
                setStatus(next);
                const target = next?.authorized ? 'home' : 'settings';
                pageRef.current = target;
                setPage(target);
            } catch (err) {
                if (!disposed) setBootError(errorText(err));
            }
        })();
        return () => {
            disposed = true;
        };
    }, []);

    if (!status) {
        return (
            <Box className="jt-splash">
                <div className="jt-splash-card">
                    <BrandLogo className="brand-mark"/>
                    <div className="jt-brand-title">个人工作台</div>
                    {bootError
                        ? <div className="form-error">{bootError}</div>
                        : <div className="muted small jt-splash-status">
                            <CircularProgress size={16} thickness={5} aria-hidden="true"/>
                            正在读取本机配置…
                        </div>}
                </div>
            </Box>
        );
    }

    const renderPage = () => {
        if (page === 'settings') return <SettingsPage status={status} onStatus={setStatus} onNavigate={navigate}/>;
        if (page === 'netdisk') return <NetdiskPage status={status}/>;
        if (page === 'books') return <BooksPage status={status} openTarget={openTarget} onOpenTargetConsumed={consumeOpenTarget}/>;
        if (page === 'music') return <MusicPage status={status} onOpenPlayer={() => setPlayerOpen(true)} openTarget={openTarget} onOpenTargetConsumed={consumeOpenTarget}/>;
        if (page === 'zsxq') return <ZsxqPage onNavigate={navigate}/>;
        if (page === 'reminders') return <RemindersPage status={status} onBack={goBack}/>;
        if (page === 'stock') return <StockPage status={status}/>;
        if (page === 'tasks') return <TasksPage status={status}/>;
        if (page === 'home') {
            return (
                <HomePage
                    status={status}
                    onNavigate={navigate}
                    onOpenShortcut={(shortcut) => {
                        if (shortcut?.type === 'book') {
                            navigate('books', {
                                kind: 'book',
                                bookId: shortcut.bookId,
                                r2Key: shortcut.r2Key,
                                version: shortcut.version,
                                title: shortcut.title,
                            });
                        } else if (shortcut?.type === 'music') {
                            navigate('music', {
                                kind: 'music',
                                trackId: shortcut.trackId,
                                track: shortcut.track,
                            });
                        }
                    }}
                />
            );
        }
        return <NotesPage status={status}/>;
    };

    const openSettings = () => navigate('settings');

    return (
        <Box className={`app-shell jt-shell ${hasMini ? 'has-mini' : ''} ${hasMusicMini ? 'has-music-mini' : ''} ${hasSpeechMini ? 'has-speech-mini' : ''} ${hasMusicMini && hasSpeechMini ? 'has-both-mini' : ''}`.trim()}>
            <Box component="aside" className="jt-sidebar jt-chrome" aria-label="侧边栏">
                <div className="jt-brand-row">
                    <div className="jt-brand-text">
                        <div className="jt-brand-title">个人工作台</div>
                        <div className="jt-brand-sub">本地客户端</div>
                    </div>
                    <BellButton active={page === 'reminders'} onClick={() => navigate('reminders')}/>
                </div>

                <Box component="nav" className="jt-side-nav" aria-label="主导航">
                    <div className="jt-side-label">工作台</div>
                    <List disablePadding>
                        {navPages.map((item) => (
                            <NavItemButton
                                key={item.key}
                                item={item}
                                active={page === item.key}
                                onClick={() => navigate(item.key)}
                            />
                        ))}
                        <NavItemButton
                            item={REMINDER_PAGE}
                            active={page === 'reminders'}
                            onClick={() => navigate('reminders')}
                        />
                    </List>
                </Box>

                <div className="jt-side-foot">
                    <List disablePadding>
                        <ListItem disablePadding>
                            <ListItemButton
                                component="button"
                                type="button"
                                selected={page === 'settings'}
                                className={`jt-nav-item ${page === 'settings' ? 'is-active' : ''}`.trim()}
                                aria-current={page === 'settings' ? 'page' : undefined}
                                onClick={openSettings}
                            >
                                <ListItemIcon className="jt-nav-icon"><SettingsOutlinedIcon/></ListItemIcon>
                                <ListItemText primary="设置"/>
                            </ListItemButton>
                        </ListItem>
                    </List>
                    <div className="jt-side-status">
                        <List disablePadding>
                            <ListItem disablePadding>
                                <ListItemButton
                                    component="button"
                                    type="button"
                                    className="jt-status-item"
                                    onClick={openSettings}
                                >
                                    <span className={`jt-status-dot ${status.authorized ? 'is-ok' : ''}`.trim()}/>
                                    <ListItemText primary={status.authorized ? '百度网盘已连接' : '尚未授权'}/>
                                </ListItemButton>
                            </ListItem>
                        </List>
                    </div>
                </div>
            </Box>

            <Drawer
                anchor="left"
                open={menuOpen}
                onClose={() => setMenuOpen(false)}
                className="jt-drawer"
            >
                <Box component="nav" className="jt-shell jt-drawer-panel" aria-label="主导航">
                    <div className="jt-brand-row">
                        <div className="jt-brand-text">
                            <div className="jt-brand-title">个人工作台</div>
                            <div className="jt-brand-sub">本地客户端</div>
                        </div>
                        <IconButton
                            color="inherit"
                            className="jt-header-btn"
                            onClick={() => setMenuOpen(false)}
                            aria-label="关闭菜单"
                            title="关闭"
                        >
                            <CloseIcon/>
                        </IconButton>
                    </div>

                    <div className="jt-side-nav">
                        <div className="jt-side-label">工作台</div>
                        <List disablePadding>
                            {navPages.map((item) => (
                                <NavItemButton
                                    key={item.key}
                                    item={item}
                                    active={page === item.key}
                                    onClick={() => navigate(item.key)}
                                />
                            ))}
                            <NavItemButton
                                item={REMINDER_PAGE}
                                active={page === 'reminders'}
                                onClick={() => navigate('reminders')}
                            />
                        </List>
                    </div>

                    <div className="jt-side-foot">
                        <List disablePadding>
                            <NavItemButton
                                item={{key: 'settings', label: '设置', icon: SettingsOutlinedIcon}}
                                active={page === 'settings'}
                                onClick={openSettings}
                            />
                        </List>
                        <div className="jt-side-status">
                            <List disablePadding>
                                <ListItem disablePadding>
                                    <ListItemButton
                                        component="button"
                                        type="button"
                                        className="jt-status-item"
                                        onClick={openSettings}
                                    >
                                        <span className={`jt-status-dot ${status.authorized ? 'is-ok' : ''}`.trim()}/>
                                        <ListItemText primary={status.authorized ? '百度网盘已连接' : '尚未授权'}/>
                                    </ListItemButton>
                                </ListItem>
                            </List>
                        </div>
                    </div>
                </Box>
            </Drawer>

            <Box className="jt-main">
                <Box className="jt-page">
                    <AppBar position="static" elevation={0} color="inherit" className="jt-mobile-header">
                        <Toolbar disableGutters className="jt-mobile-toolbar">
                            <div className="jt-mobile-bar">
                                <IconButton
                                    color="inherit"
                                    className="jt-header-btn jt-mobile-menu-btn"
                                    onClick={() => setMenuOpen(true)}
                                    aria-label="打开菜单"
                                    title="菜单"
                                    aria-expanded={menuOpen}
                                >
                                    <MenuIcon/>
                                </IconButton>
                                <div className="jt-mobile-brand">
                                    <div className="jt-brand-text">
                                        <div className="jt-brand-title">个人工作台</div>
                                        <div className="jt-brand-sub">本地客户端</div>
                                    </div>
                                </div>
                                <div className="jt-mobile-actions">
                                    <GlobalSpeechMiniBar
                                        className="music-mini-header speech-mini-header"
                                        hidden={playerOpen}
                                    />
                                    <BellButton active={page === 'reminders'} onClick={() => navigate('reminders')}/>
                                </div>
                            </div>
                        </Toolbar>
                    </AppBar>

                    <Box component="main" className="jt-content" ref={contentRef}>
                        <div className="jt-page-host">
                            {renderPage()}
                        </div>
                    </Box>
                </Box>
            </Box>

            <GlobalSpeechMiniBar
                className="music-mini-dock speech-mini-dock"
                hidden={playerOpen}
            />

            <MusicMiniBar
                className="music-mini-player-dock"
                hidden={playerOpen}
                onOpen={() => {
                    if (activeTrackId) setPlayerOpen(true);
                }}
            />

            {playerOpen && activeTrackId ? (
                <NowPlayingPlayer onClose={() => setPlayerOpen(false)}/>
            ) : null}

            <SpeechGlobalToast/>
            <SpeechSettingsModal
                open={!!speech.settingsOpen}
                onClose={closeSpeechSettings}
            />
            <div id="jt-reader-root"/>
        </Box>
    );
}
