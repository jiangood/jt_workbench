import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
    IonApp,
    IonButton,
    IonContent,
    IonFooter,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonPage,
    IonSpinner,
    IonTabBar,
    IonTabButton,
    IonToolbar,
} from '@ionic/react';
import {
    bookOutline,
    cloudOutline,
    documentTextOutline,
    listOutline,
    musicalNotesOutline,
    notificationsOutline,
    planetOutline,
    settingsOutline,
    trendingUpOutline,
} from 'ionicons/icons';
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
import BrandLogo from './components/Logo.jsx';
import {isAndroidClient} from './speech.js';
import MusicMiniBar from './components/MusicMiniBar.jsx';
import NowPlayingPlayer from './components/NowPlayingPlayer.jsx';
import {GlobalSpeechMiniBar, SpeechGlobalToast} from './components/SpeechPlayerUi.jsx';
import {SpeechModelModal} from './components/SpeechModelModal.jsx';
import {SpeechSettingsModal} from './components/SpeechSettingsModal.jsx';
import {initMusicPlayer, releaseMusicPlayer, useMusicSelector} from './musicPlayer.js';
import {setBookProgressAuthorized} from './bookProgress.js';
import {
    closeSpeechModelModal,
    closeSpeechSettings,
    confirmSpeechModelReady,
    initSpeechPlayer,
    setSpeechModelVoice,
    stopSpeech,
    useSpeechPlayer,
} from './speechPlayer.js';

const PAGES = [
    {key: 'notes', label: '笔记', icon: documentTextOutline},
    {key: 'books', label: '书籍', icon: bookOutline},
    {key: 'music', label: '音乐', icon: musicalNotesOutline},
    {key: 'zsxq', label: '星球', icon: planetOutline},
    {key: 'stock', label: '鱼池', icon: trendingUpOutline},
    {key: 'netdisk', label: '网盘', icon: cloudOutline},
];

const TASK_PAGE = {key: 'tasks', label: '任务', icon: listOutline};

function BellButton({active, onClick, className = ''}) {
    return (
        <IonButton
            fill="clear"
            className={`jt-header-btn ${active ? 'is-active' : ''} ${className}`.trim()}
            onClick={onClick}
            aria-label="提醒"
            title="提醒"
        >
            <IonIcon slot="icon-only" icon={notificationsOutline}/>
        </IonButton>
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
    const navPages = isAndroidClient() ? PAGES : [...PAGES, TASK_PAGE];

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
            <IonApp>
                <div className="jt-splash">
                    <div className="jt-splash-card">
                        <BrandLogo className="brand-mark"/>
                        <div className="jt-brand-title">个人工作台</div>
                        {bootError
                            ? <div className="form-error">{bootError}</div>
                            : <div className="muted small" style={{display: 'flex', alignItems: 'center', gap: 8}}>
                                <IonSpinner name="crescent" style={{width: 16, height: 16}}/>
                                正在读取本机配置…
                            </div>}
                    </div>
                </div>
            </IonApp>
        );
    }

    const renderPage = () => {
        if (page === 'settings') return <SettingsPage status={status} onStatus={setStatus} onNavigate={navigate}/>;
        if (page === 'netdisk') return <NetdiskPage status={status}/>;
        if (page === 'books') return <BooksPage status={status}/>;
        if (page === 'music') return <MusicPage status={status} onOpenPlayer={() => setPlayerOpen(true)}/>;
        if (page === 'zsxq') return <ZsxqPage onNavigate={navigate}/>;
        if (page === 'reminders') return <RemindersPage status={status} onBack={goBack}/>;
        if (page === 'stock') return <StockPage status={status}/>;
        if (page === 'tasks') return <TasksPage status={status}/>;
        return <NotesPage status={status}/>;
    };

    const openSettings = () => navigate('settings');

    return (
        <IonApp>
            <div className={`app-shell jt-shell ${hasMini ? 'has-mini' : ''} ${activeTrackId && speechActive ? 'has-both-mini' : ''}`.trim()}>
                <aside className="jt-sidebar jt-chrome">
                    <div className="jt-brand-row">
                        <BrandLogo className="brand-mark"/>
                        <div className="jt-brand-text">
                            <div className="jt-brand-title">个人工作台</div>
                            <div className="jt-brand-sub">本地客户端</div>
                        </div>
                        <BellButton active={page === 'reminders'} onClick={() => navigate('reminders')}/>
                    </div>

                    <div className="jt-side-nav">
                        <IonList lines="none">
                            {navPages.map((item) => (
                                <IonItem
                                    key={item.key}
                                    button
                                    detail={false}
                                    className={`jt-nav-item ${page === item.key ? 'is-active' : ''}`.trim()}
                                    aria-current={page === item.key ? 'page' : undefined}
                                    onClick={() => navigate(item.key)}
                                >
                                    <IonIcon slot="start" icon={item.icon}/>
                                    <IonLabel>{item.label}</IonLabel>
                                </IonItem>
                            ))}
                        </IonList>
                    </div>

                    <div className="jt-side-foot">
                        <IonList lines="none">
                            <IonItem
                                button
                                detail={false}
                                className={`jt-nav-item ${page === 'settings' ? 'is-active' : ''}`.trim()}
                                aria-current={page === 'settings' ? 'page' : undefined}
                                onClick={openSettings}
                            >
                                <IonIcon slot="start" icon={settingsOutline}/>
                                <IonLabel>设置</IonLabel>
                            </IonItem>
                        </IonList>
                        <div className="jt-side-status">
                            <IonList lines="none">
                                <IonItem button detail={false} className="jt-status-item" onClick={openSettings}>
                                    <span slot="start" className={`jt-status-dot ${status.authorized ? 'is-ok' : ''}`}/>
                                    <IonLabel>{status.authorized ? '百度网盘已连接' : '尚未授权'}</IonLabel>
                                </IonItem>
                            </IonList>
                        </div>
                    </div>
                </aside>

                <div className="jt-main">
                    <IonPage className="jt-page">
                        <IonHeader className="jt-mobile-header ion-no-border">
                            <IonToolbar>
                                <div className="jt-mobile-bar">
                                    <div className="jt-mobile-brand">
                                        <BrandLogo className="brand-mark"/>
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
                                        <MusicMiniBar
                                            className="music-mini-header"
                                            hidden={playerOpen}
                                            onOpen={() => {
                                                if (activeTrackId) setPlayerOpen(true);
                                            }}
                                        />
                                        <BellButton active={page === 'reminders'} onClick={() => navigate('reminders')}/>
                                        <IonButton
                                            fill="clear"
                                            className="jt-connection-btn"
                                            onClick={openSettings}
                                            aria-label={status.authorized ? '百度网盘已连接' : '尚未授权'}
                                        >
                                            <span className={`jt-status-dot ${status.authorized ? 'is-ok' : ''}`}/>
                                            <span>{status.authorized ? '已连接' : '未授权'}</span>
                                        </IonButton>
                                    </div>
                                </div>
                            </IonToolbar>
                        </IonHeader>

                        <IonContent className="jt-content">
                            <div className="jt-page-host">
                                {renderPage()}
                            </div>
                        </IonContent>

                        <IonFooter className="jt-mobile-footer ion-no-border">
                            <IonTabBar className="jt-tabbar">
                                {navPages.map((item) => (
                                    <IonTabButton
                                        key={item.key}
                                        tab={item.key}
                                        selected={page === item.key}
                                        aria-current={page === item.key ? 'page' : undefined}
                                        onClick={() => navigate(item.key)}
                                        aria-label={item.label}
                                    >
                                        <IonIcon icon={item.icon}/>
                                        <IonLabel>{item.label}</IonLabel>
                                    </IonTabButton>
                                ))}
                            </IonTabBar>
                        </IonFooter>
                    </IonPage>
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

                {playerOpen && activeTrackId ? (
                    <NowPlayingPlayer onClose={() => setPlayerOpen(false)}/>
                ) : null}

                <SpeechGlobalToast/>
                <SpeechSettingsModal
                    open={!!speech.settingsOpen}
                    onClose={closeSpeechSettings}
                />
                <SpeechModelModal
                    open={!!speech.modelModal?.open}
                    intent={speech.modelModal?.intent || 'start'}
                    notice={speech.modelModal?.notice || ''}
                    voice={speech.modelModal?.voice ?? speech.voice}
                    onVoiceChange={setSpeechModelVoice}
                    onClose={closeSpeechModelModal}
                    onReady={confirmSpeechModelReady}
                />
                <div id="jt-reader-root"/>
            </div>
        </IonApp>
    );
}
