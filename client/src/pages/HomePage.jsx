import React, {useCallback, useEffect, useMemo, useState} from 'react';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import IconButton from '@mui/material/IconButton';
import CloseIcon from '@mui/icons-material/Close';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import MenuBookOutlinedIcon from '@mui/icons-material/MenuBookOutlined';
import MusicNoteOutlinedIcon from '@mui/icons-material/MusicNoteOutlined';
import PublicOutlinedIcon from '@mui/icons-material/PublicOutlined';
import TrendingUpOutlinedIcon from '@mui/icons-material/TrendingUpOutlined';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import NotificationsOutlinedIcon from '@mui/icons-material/NotificationsOutlined';
import FormatListBulletedOutlinedIcon from '@mui/icons-material/FormatListBulletedOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import RefreshOutlinedIcon from '@mui/icons-material/RefreshOutlined';
import {CLOUD_PATHS, LEGACY_CLOUD_PATHS, readCloudText} from '../cloudData.js';
import {normalizeProgressFile} from '../books.js';
import {
    REMINDERS_SIDECAR,
    REMINDERS_SIDECAR_LEGACY,
    countdownLabel,
    normalizeReminderFile,
    reminderView,
    todayDate,
    weekdayLabel,
} from '../reminders.js';
import {isAndroidClient} from '../speech.js';
import {
    loadHomeShortcuts,
    removeHomeShortcut,
    useHomeShortcutsFile,
    useHomeShortcutsSyncError,
} from '../homeShortcuts.js';

function greetingOf(date) {
    const hour = date.getHours();
    if (hour < 6) return '夜深了';
    if (hour < 11) return '早上好';
    if (hour < 14) return '中午好';
    if (hour < 18) return '下午好';
    return '晚上好';
}

function parseJsonSafe(raw) {
    if (raw == null) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function displayBookName(key) {
    const base = String(key || '').split('/').pop() || '';
    const stripped = base.replace(/\.[a-z0-9]{2,5}$/i, '');
    return stripped || base || '未命名书籍';
}

function formatDateText(date) {
    const month = date.getMonth() + 1;
    const day = date.getDate();
    return `${date.getFullYear()}年${month}月${day}日 ${weekdayLabel(date)}`;
}

function FeatureCard({item, onOpen, disabled}) {
    const Icon = item.icon;
    return (
        <button
            type="button"
            className={`home-feature-card ${item.tone ? `tone-${item.tone}` : ''}`.trim()}
            onClick={() => onOpen(item.key)}
            disabled={disabled}
        >
            <span className="home-feature-icon"><Icon/></span>
            <span className="home-feature-text">
                <span className="home-feature-title">{item.label}</span>
                <span className="home-feature-desc">{item.desc}</span>
            </span>
        </button>
    );
}

export default function HomePage({status, onNavigate, onOpenShortcut}) {
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [refreshToken, setRefreshToken] = useState(0);
    const [reminders, setReminders] = useState(null);
    const [progress, setProgress] = useState(null);
    const [notesCount, setNotesCount] = useState(null);
    const authorized = !!status?.authorized;
    const android = isAndroidClient();
    const shortcutsFile = useHomeShortcutsFile();
    const shortcutsSyncError = useHomeShortcutsSyncError();
    const shortcuts = shortcutsFile.shortcuts || [];

    const today = useMemo(() => new Date(), [refreshToken]);

    const features = useMemo(() => {
        const list = [
            {key: 'notes', label: '笔记', desc: '记录想法与资料', icon: DescriptionOutlinedIcon, tone: 'green'},
            {key: 'books', label: '书籍', desc: '阅读电子书与听书', icon: MenuBookOutlinedIcon, tone: 'amber'},
            {key: 'music', label: '音乐', desc: '本地曲库与在线音乐', icon: MusicNoteOutlinedIcon, tone: 'rose'},
            {key: 'zsxq', label: '星球', desc: '知识星球内容同步', icon: PublicOutlinedIcon, tone: 'blue'},
            {key: 'stock', label: '鱼池', desc: '自选股与持仓记录', icon: TrendingUpOutlinedIcon, tone: 'red'},
            {key: 'netdisk', label: '网盘', desc: '浏览百度网盘文件', icon: CloudOutlinedIcon, tone: 'sky'},
            {key: 'reminders', label: '提醒', desc: '日程与纪念日提醒', icon: NotificationsOutlinedIcon, tone: 'violet'},
        ];
        if (!android) {
            list.push({key: 'tasks', label: '任务', desc: '后台任务与进度', icon: FormatListBulletedOutlinedIcon, tone: 'slate'});
        }
        list.push({key: 'settings', label: '设置', desc: '账号、同步与偏好', icon: SettingsOutlinedIcon, tone: 'slate'});
        return list;
    }, [android]);

    const loadOverview = useCallback(async () => {
        if (!authorized) return;
        setLoading(true);
        setError('');
        void loadHomeShortcuts(true);
        const [remRes, progRes, notesRes] = await Promise.allSettled([
            readCloudText(REMINDERS_SIDECAR, REMINDERS_SIDECAR_LEGACY).then(normalizeReminderFile),
            readCloudText(CLOUD_PATHS.bookProgress, LEGACY_CLOUD_PATHS.bookProgress).then(normalizeProgressFile),
            readCloudText(CLOUD_PATHS.notesIndex, LEGACY_CLOUD_PATHS.notesIndex)
                .then((raw) => parseJsonSafe(raw))
                .then((data) => (data && data.notes && typeof data.notes === 'object' ? Object.keys(data.notes).length : 0)),
        ]);
        if (remRes.status === 'fulfilled') setReminders(remRes.value);
        if (progRes.status === 'fulfilled') setProgress(progRes.value);
        if (notesRes.status === 'fulfilled') setNotesCount(notesRes.value);
        if ([remRes, progRes, notesRes].every((r) => r.status === 'rejected')) {
            setError('读取网盘概览数据失败，可稍后重试');
        }
        setLoading(false);
    }, [authorized]);

    useEffect(() => {
        if (!authorized) {
            setReminders(null);
            setProgress(null);
            setNotesCount(null);
            return;
        }
        void loadOverview();
    }, [authorized, loadOverview, refreshToken]);

    const reminderSummary = useMemo(() => {
        const items = reminders?.items || [];
        const date = todayDate();
        const views = items
            .filter((row) => row.enabled)
            .map((row) => reminderView(row, date))
            .filter((view) => view.next)
            .sort((a, b) => (a.countdownDays ?? 99999) - (b.countdownDays ?? 99999));
        const dueToday = views.filter((view) => view.dueToday).length;
        const upcoming = views.slice(0, 3);
        return {total: items.length, dueToday, upcoming};
    }, [reminders, today]);

    const readingSummary = useMemo(() => {
        const items = progress?.items || {};
        const list = Object.entries(items)
            .filter(([, item]) => item && (item.status === 'reading' || (item.status !== 'read' && item.progress > 0)))
            .map(([key, item]) => ({key, ...item}))
            .sort((a, b) => (Number(b.lastReadAt) || 0) - (Number(a.lastReadAt) || 0));
        const readCount = Object.values(items).filter((item) => item?.status === 'read').length;
        return {list: list.slice(0, 3), readingCount: list.length, readCount};
    }, [progress]);

    const dateText = formatDateText(today);

    return (
        <div className="page-pad home-page">
            <header className="page-header home-header">
                <div>
                    <h2>{greetingOf(today)}</h2>
                    <p>{dateText}，欢迎回到个人工作台</p>
                </div>
                <div className="home-header-actions">
                    {authorized ? (
                        <Button
                            variant="outlined"
                            size="small"
                            startIcon={<RefreshOutlinedIcon/>}
                            onClick={() => setRefreshToken((value) => value + 1)}
                            disabled={loading}
                        >
                            {loading ? '刷新中…' : '刷新概览'}
                        </Button>
                    ) : null}
                    <Button variant="outlined" size="small" onClick={() => onNavigate('settings')}>
                        设置
                    </Button>
                </div>
            </header>

            {!authorized ? (
                <div className="banner warn home-auth-banner">
                    尚未连接百度网盘，<Button size="small" onClick={() => onNavigate('settings')}>前往设置完成授权</Button>
                </div>
            ) : null}

            <section className="home-section" aria-label="快捷方式">
                <div className="home-section-head">
                    <h3>快捷方式</h3>
                    <span className="muted small">在书籍或音乐的「更多」菜单中添加到首页</span>
                </div>
                {shortcutsSyncError ? <div className="banner warn small">{shortcutsSyncError}</div> : null}
                {shortcuts.length ? (
                    <div className="home-shortcut-grid">
                        {shortcuts.map((item) => (
                            <div
                                key={item.id}
                                role="button"
                                tabIndex={0}
                                className={`home-shortcut-card is-${item.type}`}
                                onClick={() => onOpenShortcut?.(item)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault();
                                        onOpenShortcut?.(item);
                                    }
                                }}
                            >
                                <span className="home-shortcut-icon">
                                    {item.type === 'music'
                                        ? <PlayArrowRoundedIcon/>
                                        : <MenuBookOutlinedIcon/>}
                                </span>
                                <span className="home-shortcut-text">
                                    <span className="home-shortcut-title" title={item.title}>{item.title}</span>
                                    <span className="home-shortcut-sub">{item.sub || (item.type === 'music' ? '音乐' : '书籍')}</span>
                                </span>
                                <IconButton
                                    size="small"
                                    className="home-shortcut-remove"
                                    aria-label={`移除快捷方式 ${item.title}`}
                                    title="从首页移除"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        removeHomeShortcut(item.id);
                                    }}
                                >
                                    <CloseIcon fontSize="small"/>
                                </IconButton>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="home-shortcut-empty">
                        还没有快捷方式，把常听的歌或常看的书添加到首页，一点即达。
                    </div>
                )}
            </section>

            <section className="home-section" aria-label="功能区">
                <div className="home-section-head">
                    <h3>功能区</h3>
                    <span className="muted small">点击卡片进入对应模块</span>
                </div>
                <div className="home-feature-grid">
                    {features.map((item) => (
                        <FeatureCard key={item.key} item={item} onOpen={onNavigate}/>
                    ))}
                </div>
            </section>

            {authorized ? (
                <section className="home-section" aria-label="今日概览">
                    <div className="home-section-head">
                        <h3>今日概览</h3>
                        {loading ? <CircularProgress size={14} thickness={5}/> : null}
                    </div>
                    {error ? <div className="banner warn small">{error}</div> : null}
                    <div className="home-overview-grid">
                        <div className="home-panel">
                            <div className="home-panel-head">
                                <div>
                                    <div className="home-panel-title">提醒</div>
                                    <div className="home-panel-sub">
                                        {reminders
                                            ? `共 ${reminderSummary.total} 条${reminderSummary.dueToday ? ` · 今天 ${reminderSummary.dueToday} 条待提醒` : ''}`
                                            : '读取中…'}
                                    </div>
                                </div>
                                <Button size="small" onClick={() => onNavigate('reminders')}>查看全部</Button>
                            </div>
                            {reminderSummary.upcoming.length ? (
                                <ul className="home-list">
                                    {reminderSummary.upcoming.map((view) => (
                                        <li key={view.row.id} className="home-list-item">
                                            <span className="home-list-main">
                                                <span className="home-list-title">{view.row.title}</span>
                                                <span className="home-list-sub">
                                                    {view.nextOccurrenceDate || ''}
                                                    {view.row.lunar ? ' · 农历' : ''}
                                                </span>
                                            </span>
                                            <Chip
                                                size="small"
                                                label={countdownLabel(view.countdownDays, view)}
                                                color={view.dueToday ? 'primary' : 'default'}
                                                variant={view.dueToday ? 'filled' : 'outlined'}
                                                className="home-mini-chip"
                                            />
                                        </li>
                                    ))}
                                </ul>
                            ) : (
                                <div className="home-empty">{reminders ? '暂无即将到来的提醒' : '读取中…'}</div>
                            )}
                        </div>

                        <div className="home-panel">
                            <div className="home-panel-head">
                                <div>
                                    <div className="home-panel-title">阅读进度</div>
                                    <div className="home-panel-sub">
                                        {progress
                                            ? `在读 ${readingSummary.readingCount} 本 · 已读完 ${readingSummary.readCount} 本`
                                            : '读取中…'}
                                    </div>
                                </div>
                                <Button size="small" onClick={() => onNavigate('books')}>去书架</Button>
                            </div>
                            {readingSummary.list.length ? (
                                <ul className="home-list">
                                    {readingSummary.list.map((item) => (
                                        <li key={item.key} className="home-list-item">
                                            <span className="home-list-main">
                                                <span className="home-list-title">{displayBookName(item.key)}</span>
                                                <span className="home-book-bar" aria-hidden="true">
                                                    <span style={{width: `${item.progress}%`}}/>
                                                </span>
                                            </span>
                                            <span className="home-progress-text">{item.progress}%</span>
                                        </li>
                                    ))}
                                </ul>
                            ) : (
                                <div className="home-empty">{progress ? '还没有阅读记录，去书架挑一本吧' : '读取中…'}</div>
                            )}
                        </div>

                        <div className="home-panel home-panel-wide">
                            <div className="home-panel-head">
                                <div>
                                    <div className="home-panel-title">数据速览</div>
                                    <div className="home-panel-sub">数据统一保存在百度网盘 .db 目录</div>
                                </div>
                            </div>
                            <div className="home-stats">
                                <button type="button" className="home-stat" onClick={() => onNavigate('notes')}>
                                    <b>{notesCount == null ? '—' : notesCount}</b>
                                    <span>笔记</span>
                                </button>
                                <button type="button" className="home-stat" onClick={() => onNavigate('reminders')}>
                                    <b>{reminders ? reminderSummary.total : '—'}</b>
                                    <span>提醒</span>
                                </button>
                                <button type="button" className="home-stat" onClick={() => onNavigate('books')}>
                                    <b>{progress ? readingSummary.readCount : '—'}</b>
                                    <span>已读完</span>
                                </button>
                                <button type="button" className="home-stat" onClick={() => onNavigate('settings')}>
                                    <b className={authorized ? 'is-ok' : 'is-warn'}>{authorized ? '已连接' : '未授权'}</b>
                                    <span>百度网盘</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </section>
            ) : null}
        </div>
    );
}
