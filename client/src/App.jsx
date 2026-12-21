import React, {useCallback, useEffect, useRef, useState} from 'react';
import {api, errorText} from './api.js';
import {useAndroidBack} from './useAndroidBack.js';
import SettingsPage from './pages/SettingsPage.jsx';
import NotesPage from './pages/NotesPage.jsx';
import NetdiskPage from './pages/NetdiskPage.jsx';
import BooksPage from './pages/BooksPage.jsx';
import MusicPage from './pages/MusicPage.jsx';
import ZsxqPage from './pages/ZsxqPage.jsx';
import MusicMiniBar from './components/MusicMiniBar.jsx';
import NowPlayingPlayer from './components/NowPlayingPlayer.jsx';
import {initMusicPlayer, releaseMusicPlayer, useMusicSelector} from './musicPlayer.js';

const PAGES = [
    {key: 'notes', label: '笔记', icon: '✎'},
    {key: 'books', label: '书籍', icon: '▤'},
    {key: 'music', label: '音乐', icon: '♫'},
    {key: 'zsxq', label: '知识星球', icon: '◎'},
    {key: 'netdisk', label: '网盘', icon: '☁'},
];

const MOBILE_PAGES = [...PAGES, {key: 'settings', label: '设置', icon: '⚙'}];

export default function App() {
    const [status, setStatus] = useState(null);
    const [page, setPage] = useState('settings');
    const [pageHistory, setPageHistory] = useState([]);
    const pageRef = useRef('settings');
    const [bootError, setBootError] = useState('');
    const [playerOpen, setPlayerOpen] = useState(false);
    const activeTrackId = useMusicSelector((value) => value.currentTrack?.id || null);

    const navigate = useCallback((next) => {
        if (!next || next === pageRef.current) return;
        setPageHistory((history) => [...history.slice(-19), pageRef.current]);
        pageRef.current = next;
        setPage(next);
    }, []);

    useAndroidBack(() => {
        if (!pageHistory.length) return false;
        const previous = pageHistory[pageHistory.length - 1];
        setPageHistory((history) => history.slice(0, -1));
        pageRef.current = previous;
        setPage(previous);
        return true;
    }, {enabled: pageHistory.length > 0, priority: -10});

    useEffect(() => {
        initMusicPlayer();
    }, []);

    useEffect(() => {
        if (status && !status.authorized) {
            releaseMusicPlayer();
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
                const target = next?.authorized ? 'notes' : 'settings';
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
            <div className="splash">
                <div className="splash-card">
                    <div className="brand-mark">JT</div>
                    <div>个人工作台</div>
                    {bootError ? <div className="form-error">{bootError}</div> : <div className="muted small">正在读取本机配置…</div>}
                </div>
            </div>
        );
    }

    const renderPage = () => {
        if (page === 'settings') return <SettingsPage status={status} onStatus={setStatus} onNavigate={navigate}/>;
        if (page === 'netdisk') return <NetdiskPage status={status}/>;
        if (page === 'books') return <BooksPage status={status}/>;
        if (page === 'music') return <MusicPage status={status} onOpenPlayer={() => setPlayerOpen(true)}/>;
        if (page === 'zsxq') return <ZsxqPage/>;
        return <NotesPage status={status}/>;
    };

    return (
        <div className={`app-shell ${activeTrackId ? 'has-mini' : ''}`.trim()}>
            <aside className="sidebar">
                <div className="brand">
                    <div className="brand-mark">JT</div>
                    <div>
                        <div className="brand-title">个人工作台</div>
                        <div className="brand-sub">本地客户端</div>
                    </div>
                </div>

                <nav className="nav">
                    {PAGES.map((item) => (
                        <button
                            key={item.key}
                            className={`nav-item ${page === item.key ? 'active' : ''}`}
                            onClick={() => navigate(item.key)}
                        >
                            <span className="nav-icon">{item.icon}</span>
                            <span>{item.label}</span>
                        </button>
                    ))}
                </nav>

                <div className="sidebar-foot">
                    <button
                        className={`nav-item ${page === 'settings' ? 'active' : ''}`}
                        onClick={() => navigate('settings')}
                    >
                        <span className="nav-icon">⚙</span>
                        <span>设置</span>
                    </button>
                    <button className="connection" onClick={() => navigate('settings')}>
                        <span className={`status-dot ${status.authorized ? 'ok' : ''}`}/>
                        <span className="connection-text">
                            {status.authorized ? '百度网盘已连接' : '尚未授权'}
                        </span>
                    </button>
                </div>
            </aside>

            <header className="mobile-header">
                <div className="brand">
                    <div className="brand-mark">JT</div>
                    <div>
                        <div className="brand-title">个人工作台</div>
                        <div className="brand-sub">本地客户端</div>
                    </div>
                </div>
                <button
                    className="mobile-connection"
                    onClick={() => navigate('settings')}
                    aria-label={status.authorized ? '百度网盘已连接' : '尚未授权'}
                >
                    <span className={`status-dot ${status.authorized ? 'ok' : ''}`}/>
                    <span>{status.authorized ? '已连接' : '未授权'}</span>
                </button>
            </header>

            <div className="main-area">
                {renderPage()}
            </div>

            <MusicMiniBar
                hidden={playerOpen}
                onOpen={() => {
                    if (activeTrackId) setPlayerOpen(true);
                }}
            />

            <nav className="mobile-nav">
                {MOBILE_PAGES.map((item) => (
                    <button
                        key={item.key}
                        className={`mobile-nav-item ${page === item.key ? 'active' : ''}`}
                        onClick={() => navigate(item.key)}
                    >
                        <span className="mobile-nav-icon">{item.icon}</span>
                        <span>{item.label}</span>
                    </button>
                ))}
            </nav>

            {playerOpen && activeTrackId ? (
                <NowPlayingPlayer onClose={() => setPlayerOpen(false)}/>
            ) : null}
        </div>
    );
}
