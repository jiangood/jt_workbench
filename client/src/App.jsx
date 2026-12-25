import React, {useCallback, useEffect, useRef, useState} from 'react';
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
import BrandLogo from './components/Logo.jsx';
import MusicMiniBar from './components/MusicMiniBar.jsx';
import NowPlayingPlayer from './components/NowPlayingPlayer.jsx';
import {GlobalSpeechMiniBar, SpeechGlobalToast, SpeechPlayerOverlay} from './components/SpeechPlayerUi.jsx';
import {SpeechModelModal} from './components/SpeechModelModal.jsx';
import {initMusicPlayer, releaseMusicPlayer, useMusicSelector} from './musicPlayer.js';
import {setBookProgressAuthorized} from './bookProgress.js';
import {
    closeSpeechModelModal,
    confirmSpeechModelReady,
    initSpeechPlayer,
    setSpeechModelVoice,
    stopSpeech,
    useSpeechPlayer,
} from './speechPlayer.js';

const PAGES = [
    {key: 'notes', label: '笔记', icon: '✎'},
    {key: 'books', label: '书籍', icon: '▤'},
    {key: 'music', label: '音乐', icon: '♫'},
    {key: 'zsxq', label: '星球', icon: '◎'},
    {key: 'stock', label: '鱼池', icon: '↗'},
    {key: 'netdisk', label: '网盘', icon: '☁'},
];

const MOBILE_PAGES = PAGES;

function BellIcon() {
    return (
        <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/>
            <path d="M13.7 21a2 2 0 0 1-3.4 0"/>
        </svg>
    );
}

export default function App() {
    const [status, setStatus] = useState(null);
    const [page, setPage] = useState('music');
    const [pageHistory, setPageHistory] = useState([]);
    const pageRef = useRef('music');
    const historyRef = useRef([]);
    const [bootError, setBootError] = useState('');
    const [playerOpen, setPlayerOpen] = useState(false);
    const activeTrackId = useMusicSelector((value) => value.currentTrack?.id || null);
    const speech = useSpeechPlayer();
    const speechActive = !!speech.book && (speech.status !== 'idle' || speech.starting);
    const hasMini = !!activeTrackId || speechActive;

    const navigate = useCallback((next) => {
        if (!next || next === pageRef.current) return;
        historyRef.current = [...historyRef.current.slice(-19), pageRef.current];
        setPageHistory(historyRef.current);
        pageRef.current = next;
        setPage(next);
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
                    api.cancelAndroidUpdate().catch(() => {});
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
                const target = next?.authorized ? 'music' : 'settings';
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
                    <BrandLogo className="brand-mark"/>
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
        if (page === 'reminders') return <RemindersPage status={status} onBack={goBack}/>;
        if (page === 'stock') return <StockPage status={status}/>;
        return <NotesPage status={status}/>;
    };

    return (
        <div className={`app-shell ${hasMini ? 'has-mini' : ''} ${activeTrackId && speechActive ? 'has-both-mini' : ''}`.trim()}>
            <aside className="sidebar">
                <div className="brand">
                    <BrandLogo className="brand-mark"/>
                    <div>
                        <div className="brand-title">个人工作台</div>
                        <div className="brand-sub">本地客户端</div>
                    </div>
                    <button
                        className={`header-icon-btn sidebar-reminder-btn ${page === 'reminders' ? 'active' : ''}`}
                        onClick={() => navigate('reminders')}
                        title="提醒"
                        aria-label="提醒"
                    >
                        <BellIcon/>
                    </button>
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
                    <BrandLogo className="brand-mark"/>
                    <div>
                        <div className="brand-title">个人工作台</div>
                        <div className="brand-sub">本地客户端</div>
                    </div>
                </div>
                <div className="mobile-header-actions">
                    <GlobalSpeechMiniBar
                        className="music-mini-header speech-mini-header"
                        hidden={playerOpen}
                    />
                    <MusicMiniBar
                        className="music-mini-header"
                        hidden={playerOpen}
                        onOpen={() => {
                            if (activeTrackId) setPlayerOpen(true);
                        }}
                    />
                    <button
                        className={`header-icon-btn ${page === 'reminders' ? 'active' : ''}`}
                        onClick={() => navigate('reminders')}
                        title="提醒"
                        aria-label="提醒"
                    >
                        <BellIcon/>
                    </button>
                    <button
                        className="mobile-connection"
                        onClick={() => navigate('settings')}
                        aria-label={status.authorized ? '百度网盘已连接' : '尚未授权'}
                    >
                        <span className={`status-dot ${status.authorized ? 'ok' : ''}`}/>
                        <span>{status.authorized ? '已连接' : '未授权'}</span>
                    </button>
                </div>
            </header>

            <div className="main-area">
                {renderPage()}
            </div>

            <GlobalSpeechMiniBar
                className="music-mini-dock speech-mini-dock"
                hidden={playerOpen}
            />

            <MusicMiniBar
                className="music-mini-dock"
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

            <SpeechPlayerOverlay/>
            <SpeechGlobalToast/>
            <SpeechModelModal
                open={speech.modelModal.open}
                intent={speech.modelModal.intent}
                notice={speech.modelModal.notice}
                voice={speech.modelModal.voice}
                onVoiceChange={setSpeechModelVoice}
                onClose={closeSpeechModelModal}
                onReady={confirmSpeechModelReady}
            />
        </div>
    );
}
