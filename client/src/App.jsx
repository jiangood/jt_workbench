import React, {useEffect, useState} from 'react';
import {api, errorText} from './api.js';
import SettingsPage from './pages/SettingsPage.jsx';
import NotesPage from './pages/NotesPage.jsx';
import NetdiskPage from './pages/NetdiskPage.jsx';

const PAGES = [
    {key: 'notes', label: '笔记', icon: '✎'},
    {key: 'netdisk', label: '网盘', icon: '☁'},
];

export default function App() {
    const [status, setStatus] = useState(null);
    const [page, setPage] = useState('settings');
    const [bootError, setBootError] = useState('');

    useEffect(() => {
        let disposed = false;
        (async () => {
            try {
                const next = await api.status();
                if (disposed) return;
                setStatus(next);
                setPage(next?.authorized ? 'notes' : 'settings');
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

    return (
        <div className="app-shell">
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
                            onClick={() => setPage(item.key)}
                        >
                            <span className="nav-icon">{item.icon}</span>
                            <span>{item.label}</span>
                        </button>
                    ))}
                </nav>

                <div className="sidebar-foot">
                    <button
                        className={`nav-item ${page === 'settings' ? 'active' : ''}`}
                        onClick={() => setPage('settings')}
                    >
                        <span className="nav-icon">⚙</span>
                        <span>设置</span>
                    </button>
                    <button className="connection" onClick={() => setPage('settings')}>
                        <span className={`status-dot ${status.authorized ? 'ok' : ''}`}/>
                        <span className="connection-text">
                            {status.authorized ? '百度网盘已连接' : '尚未授权'}
                        </span>
                    </button>
                </div>
            </aside>

            <div className="main-area">
                {page === 'settings' ? (
                    <SettingsPage status={status} onStatus={setStatus}/>
                ) : page === 'netdisk' ? (
                    <NetdiskPage status={status}/>
                ) : (
                    <NotesPage status={status}/>
                )}
            </div>
        </div>
    );
}
