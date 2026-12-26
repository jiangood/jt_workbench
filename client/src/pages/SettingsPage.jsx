import React, {useCallback, useEffect, useRef, useState} from 'react';
import {check as checkDesktopUpdate} from '@tauri-apps/plugin-updater';
import {canInstall, install as installAndroidApk, requestInstallPermission} from 'tauri-plugin-android-installer-api';
import {api, errorText} from '../api.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';
import {formatBytes} from '../notes.js';
import {clearAutoCacheQueue, useMusicSelector} from '../musicPlayer.js';
import {useAndroidBack} from '../useAndroidBack.js';

const DEFAULT_APP_NAME = '个人工作台';
const RELEASES_URL = 'https://github.com/jiangood/jt_workbench/releases/latest';
const AI_DEFAULT_BASE_URL = 'https://opencode.ai/inference/openai/v1';
const AI_DEFAULT_MODEL = 'deepseek-v4.1-flash-free';
const PLATFORM_LABELS = {
    android: 'Android',
    windows: 'Windows',
    macos: 'macOS',
};
const DESKTOP_PREFS_DEFAULT = {
    supported: false,
    trayEnabled: false,
    startMinimized: false,
    autostartEnabled: false,
};
let updateCheckCache = null;
let androidApkCache = null;

function normalizeDesktopUpdate(update, platform, currentVersion) {
    if (!update) {
        return {
            currentVersion,
            latestVersion: currentVersion,
            hasUpdate: false,
            notes: '',
            publishedAt: '',
            htmlUrl: RELEASES_URL,
            platform,
            asset: null,
            manualInstall: false,
        };
    }
    return {
        currentVersion,
        latestVersion: update.version,
        hasUpdate: true,
        notes: update.body || '',
        publishedAt: update.date || '',
        htmlUrl: `https://github.com/jiangood/jt_workbench/releases/tag/v${update.version}`,
        platform,
        asset: {name: '', size: 0, downloadUrl: ''},
        manualInstall: false,
    };
}

function renderReleaseNotes(notes) {
    const lines = String(notes || '').split(/\r?\n/);
    return lines.map((raw, lineIndex) => {
        const line = raw.replace(/\*\*/g, '');
        if (!line.trim()) {
            return <div key={lineIndex} className="release-notes-empty" aria-hidden="true" />;
        }
        const parts = [];
        const pattern = /https?:\/\/[^\s<>"']+/g;
        let cursor = 0;
        let match;
        let partIndex = 0;
        while ((match = pattern.exec(line))) {
            if (match.index > cursor) parts.push(line.slice(cursor, match.index));
            const matched = match[0];
            const url = matched.replace(/[),.;，。；）]+$/, '');
            const trailing = matched.slice(url.length);
            parts.push(
                <button
                    type="button"
                    className="link-btn release-notes-link"
                    key={`${lineIndex}-${partIndex++}`}
                    onClick={() => api.openExternal(url)}
                >
                    {url}
                </button>,
            );
            if (trailing) parts.push(trailing);
            cursor = match.index + matched.length;
        }
        if (cursor < line.length) parts.push(line.slice(cursor));
        return <div key={lineIndex}>{parts}</div>;
    });
}

export default function SettingsPage({status, onStatus, onNavigate}) {
    const [form, setForm] = useState({
        appKey: '',
        secretKey: '',
    });
    const [busy, setBusy] = useState('');
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [configOpen, setConfigOpen] = useState(false);
    const [configError, setConfigError] = useState('');
    const [secretVisible, setSecretVisible] = useState(false);
    const [device, setDevice] = useState(null);
    const [qrFailed, setQrFailed] = useState(false);
    const [baiduOpen, setBaiduOpen] = useState(false);
    const [logoutOpen, setLogoutOpen] = useState(false);
    const [cacheStats, setCacheStats] = useState({audioBytes: 0, audioCount: 0, lyricCount: 0});
    const [appCache, setAppCache] = useState({
        totalBytes: 0,
        musicBytes: 0,
        booksBytes: 0,
        cacheBytes: 0,
        updateBytes: 0,
    });
    const [cacheClearOpen, setCacheClearOpen] = useState(false);
    const [cacheClearing, setCacheClearing] = useState(false);
    const [allCacheClearOpen, setAllCacheClearOpen] = useState(false);
    const [allCacheClearing, setAllCacheClearing] = useState(false);
    const [aiConfig, setAiConfig] = useState(null);
    const [aiConfigOpen, setAiConfigOpen] = useState(false);
    const [aiForm, setAiForm] = useState({baseUrl: AI_DEFAULT_BASE_URL, model: AI_DEFAULT_MODEL, apiKey: ''});
    const [aiConfigError, setAiConfigError] = useState('');
    const [aiSaving, setAiSaving] = useState(false);
    const [aiKeyVisible, setAiKeyVisible] = useState(false);
    const pollTimerRef = useRef(null);
    const pollActiveRef = useRef(false);
    const [appMeta, setAppMeta] = useState({version: '', platform: ''});
    const [updateInfo, setUpdateInfo] = useState(updateCheckCache);
    const [updateBusy, setUpdateBusy] = useState('');
    const [updateError, setUpdateError] = useState('');
    const [updateMessage, setUpdateMessage] = useState('');
    const [updateProgress, setUpdateProgress] = useState(null);
    const [androidApk, setAndroidApk] = useState(androidApkCache);
    const [desktopPrefs, setDesktopPrefs] = useState(null);
    const [desktopBusy, setDesktopBusy] = useState('');
    const [desktopError, setDesktopError] = useState('');
    const activeTrackId = useMusicSelector((value) => value.currentTrack?.id || null);

    const readonlyAppName = status?.appName || DEFAULT_APP_NAME;
    const isConfigured = !!status?.configured;
    const isAuthorized = !!status?.authorized;
    const platformLabel = PLATFORM_LABELS[appMeta.platform] || appMeta.platform || '桌面端';

    const stopPolling = () => {
        pollActiveRef.current = false;
        if (pollTimerRef.current) {
            window.clearTimeout(pollTimerRef.current);
            pollTimerRef.current = null;
        }
    };

    const refreshCacheStats = useCallback(async () => {
        const [musicResult, appResult] = await Promise.allSettled([
            api.musicCacheStats(),
            api.appCacheStats(),
        ]);
        if (musicResult.status === 'fulfilled') {
            const stats = musicResult.value;
            setCacheStats({
                audioBytes: Number(stats?.audioBytes) || 0,
                audioCount: Number(stats?.audioCount) || 0,
                lyricCount: Number(stats?.lyricCount) || 0,
            });
        }
        if (appResult.status === 'fulfilled') {
            const stats = appResult.value;
            setAppCache({
                totalBytes: Number(stats?.totalBytes) || 0,
                musicBytes: Number(stats?.musicBytes) || 0,
                booksBytes: Number(stats?.booksBytes) || 0,
                cacheBytes: Number(stats?.cacheBytes) || 0,
                updateBytes: Number(stats?.updateBytes) || 0,
            });
        }
    }, []);

    useEffect(() => {
        setForm({
            appKey: status?.appKey || '',
            secretKey: '',
        });
    }, [status?.appKey]);

    useEffect(() => () => stopPolling(), []);

    useEffect(() => {
        refreshCacheStats();
    }, [refreshCacheStats, status?.authorized]);

    useEffect(() => {
        let disposed = false;
        api.desktopPrefsGet()
            .then((prefs) => {
                if (!disposed) setDesktopPrefs({...DESKTOP_PREFS_DEFAULT, ...(prefs || {})});
            })
            .catch(() => {});
        return () => {
            disposed = true;
        };
    }, []);

    const updateDesktopPrefs = async (patch, busyKey) => {
        if (desktopBusy) return;
        setDesktopBusy(busyKey);
        setDesktopError('');
        try {
            const next = await api.desktopPrefsSave(patch);
            setDesktopPrefs({...DESKTOP_PREFS_DEFAULT, ...(next || {})});
        } catch (err) {
            setDesktopError(`保存桌面设置失败：${errorText(err)}`);
        } finally {
            setDesktopBusy('');
        }
    };

    useEffect(() => {
        let disposed = false;
        api.aiConfigGet()
            .then((cfg) => {
                if (!disposed) setAiConfig(cfg);
            })
            .catch(() => {});
        return () => {
            disposed = true;
        };
    }, [status?.authorized]);

    useEffect(() => {
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('update-download-progress', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (!payload) return;
                const done = !!payload.done;
                const total = Number(payload.total) || 0;
                const downloaded = done && total > 0 ? total : Number(payload.downloaded) || 0;
                const percent = done
                    ? 100
                    : payload.percent != null
                        ? Math.max(0, Math.min(100, Number(payload.percent) || 0))
                        : (total > 0 ? Math.min(100, (downloaded / total) * 100) : 0);
                setUpdateProgress({downloaded, total, percent});
            }))
            .then((handle) => {
                if (disposed) handle?.();
                else unlisten = handle;
            })
            .catch(() => {});
        return () => {
            disposed = true;
            try {
                const result = unlisten?.();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch {
                /* ignore */
            }
        };
    }, []);

    useEffect(() => {
        let disposed = false;
        (async () => {
            let meta = {version: '', platform: ''};
            try {
                const info = await api.appInfo();
                meta = {
                    version: info?.version || '',
                    platform: info?.platform || '',
                };
            } catch {
                // ignore app info error
            }
            if (disposed) return;
            setAppMeta(meta);
            if (updateCheckCache) {
                setUpdateInfo(updateCheckCache);
                return;
            }
            try {
                let result;
                if (meta.platform === 'android') {
                    result = await api.checkUpdate();
                } else {
                    const found = await checkDesktopUpdate({ timeout: 12000 });
                    result = normalizeDesktopUpdate(found, meta.platform, meta.version);
                    if (found?.close) await found.close().catch(() => {});
                }
                if (disposed) return;
                updateCheckCache = result;
                setUpdateInfo(result);
            } catch {
                // 自动检查失败保持静默，用户可手动点击检查更新
            }
        })();
        return () => {
            disposed = true;
        };
    }, []);

    const checkUpdate = async () => {
        setUpdateBusy('checking');
        setUpdateError('');
        setUpdateMessage('');
        try {
            const platform = appMeta.platform || '';
            let result;
            if (platform === 'android') {
                result = await api.checkUpdate();
            } else {
                const found = await checkDesktopUpdate({ timeout: 12000 });
                result = normalizeDesktopUpdate(found, platform, appMeta.version || '');
                if (found?.close) await found.close().catch(() => {});
            }
            updateCheckCache = result;
            setUpdateInfo(result);
        } catch (err) {
            setUpdateError(`检查更新失败：${errorText(err)}`);
        } finally {
            setUpdateBusy('');
        }
    };

    const installAndroidUpdate = async () => {
        const asset = updateInfo?.asset;
        if (!asset?.downloadUrl) {
            setUpdateError('更新包下载地址无效，请重新检查更新');
            return;
        }
        setUpdateError('');
        setUpdateMessage('');
        try {
            const cacheKey = `${updateInfo.latestVersion}:${asset.downloadUrl}`;
            let apkPath = androidApkCache?.key === cacheKey ? androidApkCache.path : '';
            let background = false;
            if (!apkPath) {
                setUpdateBusy('downloading');
                const total = Number(asset.size) || 0;
                setUpdateProgress({downloaded: 0, total, percent: 0});
                const downloaded = await api.downloadAndroidUpdate(
                    asset.downloadUrl,
                    total || null,
                    updateInfo.latestVersion,
                    asset.sha256Url || null,
                );
                apkPath = downloaded?.path || '';
                background = !!downloaded?.background;
                if (!apkPath) throw new Error('下载结果无效');
                androidApkCache = {key: cacheKey, path: apkPath};
                setAndroidApk(androidApkCache);
                if (!background) {
                    const foreground = await api.androidUpdateIsForeground().catch(() => true);
                    background = !foreground;
                }
            }
            if (background) {
                setUpdateBusy('');
                setUpdateProgress(null);
                setUpdateMessage('更新包已在后台下载完成，可点击通知栏「立即安装」，或回到本页点击「立即安装」。');
                return;
            }
            setUpdateBusy('installing');
            if (!(await canInstall())) {
                await requestInstallPermission();
                if (!(await canInstall())) {
                    setUpdateBusy('');
                    setUpdateProgress(null);
                    setUpdateMessage('未授予「安装未知应用」权限，授权后再次点击「立即安装」继续。');
                    return;
                }
            }
            await installAndroidApk(apkPath);
            api.dismissUpdateNotification().catch(() => {});
            setUpdateBusy('');
            setUpdateProgress(null);
            setUpdateMessage('已下载完成并启动系统安装程序，请确认安装以完成升级。');
        } catch (err) {
            const text = errorText(err);
            const cancelled = text.includes('已取消');
            setUpdateBusy('');
            setUpdateProgress(null);
            if (cancelled) {
                setUpdateMessage('已取消下载。');
            } else {
                setUpdateError(`更新失败：${text}`);
            }
        }
    };

    const cancelDownload = async () => {
        setUpdateMessage('正在取消下载…');
        try {
            await api.cancelUpdateDownload();
        } catch (err) {
            setUpdateError(`取消下载失败：${errorText(err)}`);
        }
    };

    const clearLocalUpdateCache = async () => {
        androidApkCache = null;
        setAndroidApk(null);
        setUpdateProgress(null);
        const result = await api.clearUpdateCache();
        return {
            cleared: !!result?.cleared,
            freedBytes: Number(result?.freedBytes) || 0,
        };
    };

    const clearAndroidUpdateCache = async () => {
        if (updateBusy) return;
        setUpdateBusy('clearing');
        setUpdateError('');
        setUpdateMessage('');
        try {
            const result = await clearLocalUpdateCache();
            setUpdateMessage(
                result.cleared
                    ? `已清除更新包缓存（${formatBytes(result.freedBytes)}），可重新下载。`
                    : '没有需要清除的更新包缓存。',
            );
        } catch (err) {
            setUpdateError(`清除更新包失败：${errorText(err)}`);
        } finally {
            setUpdateBusy('');
        }
    };

    const reDownloadAndroidUpdate = async () => {
        if (updateBusy) return;
        setUpdateError('');
        setUpdateMessage('');
        setUpdateBusy('clearing');
        try {
            await clearLocalUpdateCache();
        } catch (err) {
            setUpdateBusy('');
            setUpdateError(`清除更新包失败：${errorText(err)}`);
            return;
        }
        setUpdateBusy('');
        await installAndroidUpdate();
    };

    const installUpdate = async () => {
        if (appMeta.platform === 'android') {
            await installAndroidUpdate();
            return;
        }
        setUpdateBusy('downloading');
        setUpdateError('');
        setUpdateMessage('');
        const total = Number(updateInfo?.asset?.size || 0);
        setUpdateProgress({downloaded: 0, total, percent: 0});
        try {
            await api.downloadDesktopUpdate();
            updateCheckCache = null;
            setUpdateMessage('更新已安装，应用即将重启');
            setUpdateBusy('');
        } catch (err) {
            const text = errorText(err);
            const cancelled = text.includes('已取消');
            setUpdateBusy('');
            setUpdateProgress(null);
            if (cancelled) {
                setUpdateMessage('已取消下载。');
            } else {
                setUpdateError(`更新失败：${text}`);
            }
        }
    };

    const currentVersion = updateInfo?.currentVersion || appMeta.version || '—';
    const updateCacheKey = updateInfo?.asset?.downloadUrl
        ? `${updateInfo.latestVersion}:${updateInfo.asset.downloadUrl}`
        : '';
    const hasReadyApk = !!(updateCacheKey && androidApk?.key === updateCacheKey);

    const update = (key) => (event) => {
        if (configError) setConfigError('');
        setForm((prev) => ({...prev, [key]: event.target.value}));
    };

    const openConfigEditor = () => {
        setForm({
            appKey: status?.appKey || '',
            secretKey: '',
        });
        setConfigError('');
        setSecretVisible(false);
        setConfigOpen(true);
    };

    const closeConfigEditor = () => {
        if (busy === 'save') return;
        setConfigOpen(false);
        setConfigError('');
        setSecretVisible(false);
        setForm({
            appKey: status?.appKey || '',
            secretKey: '',
        });
    };

    const saveConfig = async () => {
        const appKey = form.appKey.trim();
        const secretKey = form.secretKey.trim();
        if (!appKey) {
            setConfigError('请填写 AppKey');
            return;
        }
        if (!secretKey && !status?.hasSecretKey) {
            setConfigError('请填写 SecretKey');
            return;
        }
        const keyChanged = !!status?.appKey && status.appKey !== appKey;
        setBusy('save');
        setError('');
        setMessage('');
        setConfigError('');
        try {
            const next = await api.saveConfig({
                appKey,
                secretKey,
            });
            onStatus(next);
            setForm((prev) => ({...prev, appKey: next?.appKey || appKey, secretKey: ''}));
            setSecretVisible(false);
            setConfigOpen(false);
            setMessage(keyChanged ? '配置已保存；AppKey 已变更，请重新完成百度授权' : '配置已保存到本机');
        } catch (err) {
            setConfigError(errorText(err));
        } finally {
            setBusy('');
        }
    };

    const startOAuth = async () => {
        stopPolling();
        setBusy('oauth');
        setError('');
        setMessage('');
        setDevice(null);
        setQrFailed(false);
        try {
            const result = await api.oauthStart();
            setDevice(result);
            setBusy('waiting');
            setMessage('请用手机百度/网盘扫码，或在浏览器授权页输入用户码完成授权');
            if (result?.authUrl) {
                const authUrl = result.authUrl;
                window.setTimeout(() => {
                    api.openExternal(authUrl).catch((err) => {
                        setError(`自动打开授权页失败，请点击「打开授权页」：${errorText(err)}`);
                    });
                }, 50);
            }
            const intervalMs = Math.max(5, Number(result?.interval || 5)) * 1000;
            pollActiveRef.current = true;
            const tick = async () => {
                if (!pollActiveRef.current) return;
                try {
                    const polled = await api.oauthPoll();
                    if (!pollActiveRef.current) return;
                    if (polled?.status === 'pending') {
                        pollTimerRef.current = window.setTimeout(tick, intervalMs);
                        return;
                    }
                    stopPolling();
                    setDevice(null);
                    setBusy('');
                    onStatus(polled);
                    setMessage('百度网盘授权成功');
                } catch (err) {
                    stopPolling();
                    setDevice(null);
                    setBusy('');
                    setError(errorText(err));
                }
            };
            pollTimerRef.current = window.setTimeout(tick, intervalMs);
        } catch (err) {
            stopPolling();
            setBusy('');
            setError(errorText(err));
        }
    };

    const cancelOAuthWait = () => {
        stopPolling();
        setDevice(null);
        setBusy('');
        setMessage('已取消授权等待');
    };

    useAndroidBack(() => {
        if (!device) return false;
        cancelOAuthWait();
        return true;
    }, {enabled: !!device});

    const doLogout = async () => {
        setBusy('logout');
        setError('');
        try {
            const next = await api.logout();
            onStatus(next);
            setMessage('已清除本机百度网盘授权');
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy('');
            setLogoutOpen(false);
        }
    };

    const openAiConfigEditor = () => {
        const cfg = aiConfig || {};
        setAiForm({
            baseUrl: cfg.baseUrl || cfg.defaultBaseUrl || AI_DEFAULT_BASE_URL,
            model: cfg.model || cfg.defaultModel || AI_DEFAULT_MODEL,
            apiKey: '',
        });
        setAiConfigError('');
        setAiKeyVisible(false);
        setAiConfigOpen(true);
    };

    const closeAiConfigEditor = () => {
        if (aiSaving) return;
        setAiConfigOpen(false);
        setAiConfigError('');
        setAiKeyVisible(false);
    };

    const updateAiForm = (key) => (event) => {
        if (aiConfigError) setAiConfigError('');
        setAiForm((previous) => ({...previous, [key]: event.target.value}));
    };

    const restoreAiDefaults = () => {
        setAiConfigError('');
        setAiForm((previous) => ({
            ...previous,
            baseUrl: aiConfig?.defaultBaseUrl || AI_DEFAULT_BASE_URL,
            model: aiConfig?.defaultModel || AI_DEFAULT_MODEL,
            apiKey: '',
        }));
        setAiKeyVisible(false);
    };

    const saveAiConfig = async () => {
        const baseUrl = aiForm.baseUrl.trim();
        const model = aiForm.model.trim();
        if (!baseUrl) {
            setAiConfigError('请填写 Base URL');
            return;
        }
        if (!/^https?:\/\//i.test(baseUrl)) {
            setAiConfigError('Base URL 需以 http:// 或 https:// 开头');
            return;
        }
        if (!model) {
            setAiConfigError('请填写模型名称');
            return;
        }
        setAiSaving(true);
        setAiConfigError('');
        setMessage('');
        try {
            const next = await api.aiConfigSave({
                baseUrl,
                model,
                apiKey: aiForm.apiKey,
            });
            setAiConfig(next);
            setAiForm((previous) => ({...previous, baseUrl: next?.baseUrl || baseUrl, model: next?.model || model, apiKey: ''}));
            setAiKeyVisible(false);
            setAiConfigOpen(false);
            setMessage('AI 模型配置已保存到本机');
        } catch (err) {
            setAiConfigError(errorText(err));
        } finally {
            setAiSaving(false);
        }
    };

    const clearMusicCache = async () => {
        setCacheClearing(true);
        setError('');
        setMessage('');
        try {
            const result = await api.musicCacheClear(activeTrackId || null);
            clearAutoCacheQueue();
            setCacheClearOpen(false);
            setMessage(`已清理本机音乐缓存，释放 ${formatBytes(Number(result?.removedBytes) || 0)}`);
            await refreshCacheStats();
        } catch (err) {
            setCacheClearOpen(false);
            setError(`清理缓存失败：${errorText(err)}`);
        } finally {
            setCacheClearing(false);
        }
    };

    const clearAllCache = async () => {
        setAllCacheClearing(true);
        setError('');
        setMessage('');
        try {
            const result = await api.appCacheClear(activeTrackId || null);
            clearAutoCacheQueue();
            setAllCacheClearOpen(false);
            setMessage(`已清理本机缓存，释放 ${formatBytes(Number(result?.freedBytes) || 0)}`);
            await refreshCacheStats();
        } catch (err) {
            setAllCacheClearOpen(false);
            setError(`清理缓存失败：${errorText(err)}`);
        } finally {
            setAllCacheClearing(false);
        }
    };

    const expiresText = () => {
        if (!isAuthorized || !status?.expiresAt) return '';
        try {
            const formatted = new Date(status.expiresAt).toLocaleString();
            return status?.expired ? `${formatted}（已过期，访问时自动刷新）` : formatted;
        } catch {
            return '';
        }
    };

    const appKeyChanged = !!status?.appKey && form.appKey.trim() !== status.appKey;
    const statusText = isAuthorized ? '已连接' : (isConfigured ? '待授权' : '未配置');
    const hasCache = cacheStats.audioCount > 0 || cacheStats.lyricCount > 0 || cacheStats.audioBytes > 0;
    const hasAllCache = appCache.totalBytes > 0;

    return (
        <div className="page-pad settings-page">
            <div className="page-header settings-header">
                <div>
                    <h2>设置</h2>
                    <p className="muted">个人使用，无服务端、无账号体系；数据以百度网盘为中心。</p>
                </div>
            </div>

            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}

            <section className="card settings-card">
                <div className="section-head">
                    <div>
                        <h3>版本更新</h3>
                        <p className="muted small">当前版本 v{currentVersion} · {platformLabel}</p>
                    </div>
                    <button className="btn" onClick={checkUpdate} disabled={!!updateBusy}>
                        {updateBusy === 'checking' ? '检查中…' : '检查更新'}
                    </button>
                </div>
                {updateError ? <div className="banner error" role="alert">{updateError}</div> : null}
                {updateMessage ? <div className="banner info" role="status">{updateMessage}</div> : null}
                {!updateInfo ? (
                    <p className="muted small">
                        {updateBusy === 'checking' ? '正在检查最新版本…' : '点击「检查更新」从 GitHub Releases 获取最新版本。'}
                    </p>
                ) : updateInfo.hasUpdate ? (
                    <div className="update-box">
                        <div className="update-title">
                            发现新版本 <strong>v{updateInfo.latestVersion}</strong>
                            {updateInfo.publishedAt ? (
                                <span className="muted small"> · 发布于 {String(updateInfo.publishedAt).slice(0, 10)}</span>
                            ) : null}
                        </div>
                        {updateInfo.notes ? (
                            <div className="release-notes">{renderReleaseNotes(updateInfo.notes)}</div>
                        ) : null}
                        {updateBusy === 'downloading' || updateBusy === 'installing' ? (
                            <div className="update-progress">
                                <div className="progress-track">
                                    <div
                                        className="progress-fill"
                                        style={{width: `${Math.max(0, Math.min(100, Number(updateProgress?.percent || 0)))}%`}}
                                    />
                                </div>
                                <div className="update-progress-row">
                                    <div className="field-hint">
                                        {updateBusy === 'installing'
                                            ? '下载完成，正在启动安装程序…'
                                            : updateProgress
                                                ? `正在下载 ${formatBytes(updateProgress.downloaded)} / ${formatBytes(updateProgress.total)}（${Number(updateProgress.percent || 0).toFixed(0)}%）${updateInfo.platform === 'android' ? '，可最小化或锁屏，下载将在后台继续' : '，自动选择最快镜像并分片并发下载'}`
                                                : '正在连接下载服务器…'}
                                    </div>
                                    {updateBusy === 'downloading' ? (
                                        <button className="btn danger-ghost" onClick={cancelDownload}>
                                            取消下载
                                        </button>
                                    ) : null}
                                </div>
                            </div>
                        ) : null}
                        {updateBusy !== 'downloading' && updateBusy !== 'installing' ? (
                            <div className="update-actions">
                                <div className="update-actions-main">
                                    {updateInfo.asset ? (
                                        <button className="btn primary" onClick={installUpdate} disabled={!!updateBusy}>
                                            {updateBusy === 'clearing'
                                                ? '处理中…'
                                                : hasReadyApk
                                                    ? '立即安装'
                                                    : '下载并安装'}
                                        </button>
                                    ) : (
                                        <span className="field-hint">当前平台暂无自动安装包</span>
                                    )}
                                    {updateInfo.platform === 'android' && updateInfo.asset && hasReadyApk ? (
                                        <button
                                            className="btn"
                                            onClick={reDownloadAndroidUpdate}
                                            disabled={!!updateBusy}
                                        >
                                            重新下载
                                        </button>
                                    ) : null}
                                    {updateInfo.platform === 'android' && updateInfo.asset ? (
                                        <button
                                            className="btn"
                                            onClick={clearAndroidUpdateCache}
                                            disabled={!!updateBusy}
                                        >
                                            清除更新包
                                        </button>
                                    ) : null}
                                </div>
                                {updateInfo.htmlUrl ? (
                                    <button
                                        className="link-btn update-release-link"
                                        onClick={() => api.openExternal(updateInfo.htmlUrl)}
                                    >
                                        打开发布页
                                    </button>
                                ) : null}
                            </div>
                        ) : null}
                        {updateInfo.platform === 'android' ? (
                            <p className="field-hint" style={{marginTop: 8}}>
                                将在应用内下载 APK（自动选择最快镜像并分片并发下载），下载过程在后台运行（可最小化/锁屏），通知栏显示进度并支持取消；首次安装需允许「安装未知应用」，完成后可直接点击通知栏安装。
                            </p>
                        ) : null}
                    </div>
                ) : (
                    <div className="settings-latest">
                        <span className="settings-latest-mark" aria-hidden="true">✓</span>
                        <span>当前已是最新版本（v{updateInfo.currentVersion}）</span>
                    </div>
                )}
            </section>

            <section className="card settings-card">
                <button
                    type="button"
                    className="settings-collapse-head"
                    onClick={() => setBaiduOpen((value) => !value)}
                    aria-expanded={baiduOpen}
                >
                    <div className={`settings-status-icon ${isAuthorized ? '' : 'warn'}`} aria-hidden="true">
                        {isAuthorized ? '✓' : '☁'}
                    </div>
                    <div className="settings-status-main">
                        <div className="settings-status-title">百度网盘</div>
                        <p className="settings-status-desc">
                            {isAuthorized
                                ? '本机已完成授权，可直接读写百度网盘中的数据。'
                                : isConfigured
                                    ? '应用配置已完成，使用手机百度 App 或百度网盘扫码完成设备码授权。'
                                    : '请先填写百度网盘开放平台的 AppKey 与 SecretKey，再完成授权。'}
                        </p>
                    </div>
                    <span className={`pill ${isAuthorized ? 'ok' : ''}`}>{statusText}</span>
                    <span className={`settings-collapse-arrow ${baiduOpen ? 'is-open' : ''}`} aria-hidden="true">▾</span>
                </button>

                {baiduOpen ? (
                    <div className="settings-collapse-body">
                        {isAuthorized ? (
                            <div className="settings-kv-grid">
                                <div className="settings-kv">
                                    <div className="settings-kv-label">应用目录</div>
                                    <div className="settings-kv-value">
                                        <code>{status.rootPath || `/apps/${readonlyAppName}`}</code>
                                    </div>
                                </div>
                                <div className="settings-kv">
                                    <div className="settings-kv-label">令牌有效期至</div>
                                    <div className="settings-kv-value">{expiresText() || '—'}</div>
                                </div>
                            </div>
                        ) : null}

                        {!device && (isAuthorized || isConfigured) ? (
                            <div className="settings-actions">
                                {isAuthorized ? (
                                    <>
                                        <button className="btn" onClick={startOAuth} disabled={!!busy}>
                                            {busy === 'oauth' ? '获取设备码…' : busy === 'waiting' ? '等待授权…' : '重新授权'}
                                        </button>
                                        <button
                                            className="btn danger-ghost"
                                            onClick={() => setLogoutOpen(true)}
                                            disabled={!!busy}
                                        >
                                            清除本机授权
                                        </button>
                                    </>
                                ) : (
                                    <button className="btn primary" onClick={startOAuth} disabled={!!busy}>
                                        {busy === 'oauth' ? '获取设备码…' : busy === 'waiting' ? '等待授权…' : '开始百度授权'}
                                    </button>
                                )}
                            </div>
                        ) : null}

                        {device ? (
                            <div className="sub-card device-auth">
                                <div className="sub-title">等待百度网盘授权</div>
                                <div className="field-hint" style={{marginBottom: 8}}>
                                    使用手机百度 App 或百度网盘扫描二维码，或在浏览器页面输入下面的用户码。
                                </div>
                                <div className="device-code">{device.userCode}</div>
                                <div className="actions">
                                    {device.authUrl ? (
                                        <button className="btn" onClick={() => api.openExternal(device.authUrl)}>
                                            打开授权页
                                        </button>
                                    ) : null}
                                    <button className="btn" onClick={cancelOAuthWait}>取消等待</button>
                                </div>
                                {device.qrcodeUrl && !qrFailed ? (
                                    <img
                                        className="device-qr"
                                        src={device.qrcodeUrl}
                                        alt="百度授权二维码"
                                        onError={() => setQrFailed(true)}
                                    />
                                ) : null}
                                <div className="field-hint settings-device-wait">
                                    正在等待授权确认，完成后页面会自动更新，无需手动刷新。
                                </div>
                            </div>
                        ) : null}

                        <div className="settings-subsection">
                            <div className="section-head settings-section-head">
                                <div>
                                    <h3>应用配置</h3>
                                    <p className="muted small">
                                        在百度网盘开放平台创建应用后填写；凭据与授权令牌仅保存在本机应用数据目录。
                                    </p>
                                </div>
                                <span className={`settings-tag ${isConfigured ? 'ok' : ''}`}>
                                    {isConfigured ? '已配置' : '待配置'}
                                </span>
                            </div>

                            {isConfigured ? (
                                <>
                                    <div className="settings-kv-grid">
                                        <div className="settings-kv">
                                            <div className="settings-kv-label">AppKey</div>
                                            <div className="settings-kv-value">
                                                <code>{status.appKey || '—'}</code>
                                            </div>
                                        </div>
                                        <div className="settings-kv">
                                            <div className="settings-kv-label">SecretKey</div>
                                            <div className="settings-kv-value">
                                                {status.hasSecretKey ? '已保存（仅本机）' : '未保存'}
                                            </div>
                                        </div>
                                        <div className="settings-kv">
                                            <div className="settings-kv-label">产品名称与目录</div>
                                            <div className="settings-kv-value">
                                                {readonlyAppName} · <code>/apps/{readonlyAppName}</code>
                                            </div>
                                        </div>
                                        <div className="settings-kv">
                                            <div className="settings-kv-label">授权方式</div>
                                            <div className="settings-kv-value">设备码（免回调）</div>
                                        </div>
                                    </div>
                                    <div className="settings-actions">
                                        <button className="btn" onClick={openConfigEditor} disabled={!!busy}>
                                            修改配置
                                        </button>
                                        {!status.hasSecretKey ? (
                                            <span className="field-hint warn">缺少 SecretKey，请补全后再授权</span>
                                        ) : null}
                                    </div>
                                </>
                            ) : (
                                <div className="settings-empty-inline">
                                    <span className="field-hint">
                                        {status?.missing?.length
                                            ? `还缺少：${(status.missing || []).join('、')}`
                                            : '尚未填写 AppKey 与 SecretKey'}
                                    </span>
                                    <button className="btn primary" onClick={openConfigEditor} disabled={!!busy}>
                                        填写应用配置
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                ) : null}
            </section>

            <section className="card settings-card">
                <div className="section-head">
                    <div>
                        <h3>AI 模型（公共配置）</h3>
                        <p className="muted small">
                            全客户端共用这一份本机 OpenAI 兼容模型配置：音乐「AI 纠正歌曲信息」、阅读「AI 伴读」等 AI 功能都使用它，无需分别配置。
                        </p>
                    </div>
                    <button className="btn" onClick={openAiConfigEditor} disabled={!!busy || aiSaving}>
                        配置
                    </button>
                </div>
                <div className="settings-kv-grid">
                    <div className="settings-kv">
                        <div className="settings-kv-label">Base URL</div>
                        <div className="settings-kv-value">
                            <code>{aiConfig?.baseUrl || AI_DEFAULT_BASE_URL}</code>
                        </div>
                    </div>
                    <div className="settings-kv">
                        <div className="settings-kv-label">模型</div>
                        <div className="settings-kv-value">{aiConfig?.model || AI_DEFAULT_MODEL}</div>
                    </div>
                    <div className="settings-kv">
                        <div className="settings-kv-label">API Key</div>
                        <div className="settings-kv-value">
                            {aiConfig?.hasApiKey ? '已保存（仅本机）' : '未填写（默认尝试免费模型，额度受限时自动回退备用免费模型）'}
                        </div>
                    </div>
                    <div className="settings-kv">
                        <div className="settings-kv-label">配置状态</div>
                        <div className="settings-kv-value">{aiConfig?.configured ? '已自定义配置' : '使用默认 OpenCode 免费模型'}</div>
                    </div>
                </div>
                <p className="field-hint" style={{marginTop: 10}}>
                    默认使用 OpenCode 免费模型（deepseek-v4.1-flash-free）；免费额度受限时会自动尝试备用免费模型，伴读请求在备用模型也不可用时进入冷却重试，音乐信息仍会回退音乐网站校验。需要更稳定效果时，可在「配置」中填写 OpenCode API Key 或其他 OpenAI 兼容服务的地址、模型与密钥。
                </p>
            </section>

            {desktopPrefs?.supported ? (
                <section className="card settings-card">
                    <div className="section-head">
                        <div>
                            <h3>Windows 桌面集成</h3>
                            <p className="muted small">
                                系统托盘与开机自启动仅保存在本机，不写入百度网盘；托盘右键菜单可显示主窗口或退出应用。
                            </p>
                        </div>
                    </div>
                    {desktopError ? (
                        <div className="banner error" role="alert" style={{marginTop: 10}}>{desktopError}</div>
                    ) : null}
                    <div className="desktop-pref-list">
                        <div className="desktop-pref-row">
                            <div className="desktop-pref-info">
                                <div className="desktop-pref-title">托盘模式</div>
                                <div className="desktop-pref-desc">
                                    显示系统托盘图标；关闭主窗口时最小化到托盘而不退出，点击托盘图标或右键「显示主窗口」可重新打开。
                                </div>
                            </div>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={!!desktopPrefs.trayEnabled}
                                aria-label="托盘模式"
                                className={`desktop-switch ${desktopPrefs.trayEnabled ? 'is-on' : ''}`}
                                onClick={() => updateDesktopPrefs({trayEnabled: !desktopPrefs.trayEnabled}, 'tray')}
                                disabled={!!desktopBusy}
                            >
                                <span className="desktop-switch-thumb" aria-hidden="true" />
                            </button>
                        </div>
                        <div className="desktop-pref-row">
                            <div className="desktop-pref-info">
                                <div className="desktop-pref-title">开机自动启动</div>
                                <div className="desktop-pref-desc">
                                    登录 Windows 后自动启动个人工作台（写入系统启动项，普通权限下写入当前用户启动项，无需管理员权限）。
                                </div>
                            </div>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={!!desktopPrefs.autostartEnabled}
                                aria-label="开机自动启动"
                                className={`desktop-switch ${desktopPrefs.autostartEnabled ? 'is-on' : ''}`}
                                onClick={() => updateDesktopPrefs({autostartEnabled: !desktopPrefs.autostartEnabled}, 'autostart')}
                                disabled={!!desktopBusy}
                            >
                                <span className="desktop-switch-thumb" aria-hidden="true" />
                            </button>
                        </div>
                        <div className="desktop-pref-row">
                            <div className="desktop-pref-info">
                                <div className="desktop-pref-title">开机自启动时最小化到托盘</div>
                                <div className="desktop-pref-desc">
                                    开机自动启动时不弹出主窗口，仅在系统托盘后台运行；手动启动仍会正常显示窗口。需同时开启「托盘模式」，否则仍会显示主窗口。
                                </div>
                            </div>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={!!desktopPrefs.startMinimized}
                                aria-label="开机自启动时最小化到托盘"
                                className={`desktop-switch ${desktopPrefs.startMinimized ? 'is-on' : ''}`}
                                onClick={() => updateDesktopPrefs({startMinimized: !desktopPrefs.startMinimized}, 'minimized')}
                                disabled={!!desktopBusy}
                            >
                                <span className="desktop-switch-thumb" aria-hidden="true" />
                            </button>
                        </div>
                    </div>
                    <p className="field-hint" style={{marginTop: 10}}>
                        修改后立即生效。重复启动客户端不会打开新窗口，而是唤回正在运行的主窗口；如需彻底退出，请使用托盘右键菜单中的「退出」。
                    </p>
                </section>
            ) : null}

            <section className="card settings-card">
                <div className="section-head">
                    <div>
                        <h3>本机存储</h3>
                        <p className="muted small">
                            百度网盘 <code>/apps/{readonlyAppName}/</code> 是数据真源；本机仅保存百度令牌、离线缓存和界面缓存。
                        </p>
                    </div>
                </div>
                <div className="settings-stat-grid">
                    <div className="settings-stat">
                        <span className="settings-stat-label">音乐音频缓存</span>
                        <strong className="settings-stat-value">{cacheStats.audioCount} 首</strong>
                        <span className="settings-stat-sub">{formatBytes(cacheStats.audioBytes)}</span>
                    </div>
                    <div className="settings-stat">
                        <span className="settings-stat-label">歌词缓存</span>
                        <strong className="settings-stat-value">{cacheStats.lyricCount} 份</strong>
                        <span className="settings-stat-sub">离线时可随缓存歌曲显示</span>
                    </div>
                    <div className="settings-stat">
                        <span className="settings-stat-label">全部可清理缓存</span>
                        <strong className="settings-stat-value">{formatBytes(appCache.totalBytes)}</strong>
                        <span className="settings-stat-sub">
                            音乐 {formatBytes(appCache.musicBytes)} · 书籍 {formatBytes(appCache.booksBytes)} · 界面/更新包 {formatBytes(appCache.cacheBytes + appCache.updateBytes)}
                        </span>
                    </div>
                </div>
                <div className="settings-actions">
                    <button
                        className="btn danger-ghost"
                        onClick={() => setAllCacheClearOpen(true)}
                        disabled={allCacheClearing || cacheClearing || !hasAllCache}
                    >
                        {allCacheClearing ? '清理中…' : '清理全部缓存'}
                    </button>
                    <button
                        className="btn danger-ghost"
                        onClick={() => setCacheClearOpen(true)}
                        disabled={cacheClearing || allCacheClearing || !hasCache}
                    >
                        {cacheClearing ? '清理中…' : '清理音乐缓存'}
                    </button>
                    {onNavigate ? (
                        <button className="btn" onClick={() => onNavigate('books')}>管理书籍缓存</button>
                    ) : null}
                    {activeTrackId ? (
                        <span className="field-hint">清理缓存时会保留正在播放的曲目</span>
                    ) : null}
                </div>
                <p className="field-hint" style={{marginTop: 10}}>
                    「清理全部缓存」会删除音乐、书籍离线缓存、界面/列表缓存与更新包，保留百度授权、应用配置、AI 配置及播放/阅读偏好；清除本机授权不会删除已下载的缓存。
                </p>
            </section>

            <div className="settings-footer">
                个人工作台客户端 v{currentVersion} · {platformLabel} · 数据保存在百度网盘与本机应用数据目录
            </div>

            <Modal
                open={configOpen}
                title={isConfigured ? '修改应用配置' : '填写应用配置'}
                onClose={busy === 'save' ? undefined : closeConfigEditor}
                width={480}
                footer={(
                    <>
                        <button className="btn" onClick={closeConfigEditor} disabled={busy === 'save'}>取消</button>
                        <button className="btn primary" onClick={saveConfig} disabled={busy === 'save'}>
                            {busy === 'save' ? '保存中…' : '保存配置'}
                        </button>
                    </>
                )}
            >
                {configError ? <div className="banner error" role="alert">{configError}</div> : null}
                <div className="form-grid settings-config-form">
                    <label>
                        <span>AppKey</span>
                        <input
                            className="input"
                            value={form.appKey}
                            onChange={update('appKey')}
                            placeholder="百度开放平台 AppKey"
                            autoFocus
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy === 'save'}
                        />
                    </label>
                    <label>
                        <span>SecretKey</span>
                        <div className="input-row">
                            <input
                                className="input"
                                type={secretVisible ? 'text' : 'password'}
                                value={form.secretKey}
                                onChange={update('secretKey')}
                                placeholder={status?.hasSecretKey ? '已保存，留空则不修改' : '百度开放平台 SecretKey'}
                                autoComplete="new-password"
                                spellCheck={false}
                                disabled={busy === 'save'}
                            />
                            <button
                                type="button"
                                className="btn"
                                onClick={() => setSecretVisible((value) => !value)}
                                disabled={busy === 'save'}
                            >
                                {secretVisible ? '隐藏' : '显示'}
                            </button>
                        </div>
                    </label>
                </div>
                {appKeyChanged ? (
                    <p className="field-hint warn" style={{marginTop: 10}}>
                        修改 AppKey 会清除本机授权，保存后需要重新授权。
                    </p>
                ) : null}
                <p className="field-hint" style={{marginTop: 10}}>
                    产品名称固定为「{readonlyAppName}」，对应网盘目录 <code>/apps/{readonlyAppName}</code>；授权采用设备码方式，无需回调地址。
                </p>
            </Modal>

            <Modal
                open={aiConfigOpen}
                title="公共 AI 模型配置"
                onClose={closeAiConfigEditor}
                width={500}
                footer={(
                    <>
                        <button className="btn" onClick={closeAiConfigEditor} disabled={aiSaving}>取消</button>
                        <button className="btn primary" onClick={saveAiConfig} disabled={aiSaving}>
                            {aiSaving ? '保存中…' : '保存配置'}
                        </button>
                    </>
                )}
            >
                {aiConfigError ? <div className="banner error" role="alert">{aiConfigError}</div> : null}
                <div className="form-grid settings-config-form">
                    <label>
                        <span>Base URL</span>
                        <input
                            className="input"
                            value={aiForm.baseUrl}
                            onChange={updateAiForm('baseUrl')}
                            placeholder={AI_DEFAULT_BASE_URL}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={aiSaving}
                        />
                    </label>
                    <label>
                        <span>模型</span>
                        <input
                            className="input"
                            value={aiForm.model}
                            onChange={updateAiForm('model')}
                            placeholder={AI_DEFAULT_MODEL}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={aiSaving}
                        />
                    </label>
                    <label>
                        <span>API Key（可选）</span>
                        <div className="input-row">
                            <input
                                className="input"
                                type={aiKeyVisible ? 'text' : 'password'}
                                value={aiForm.apiKey}
                                onChange={updateAiForm('apiKey')}
                                placeholder={aiConfig?.hasApiKey ? '已保存，留空则保持不变' : '免费模型可留空'}
                                autoComplete="new-password"
                                spellCheck={false}
                                disabled={aiSaving}
                            />
                            <button
                                type="button"
                                className="btn"
                                onClick={() => setAiKeyVisible((value) => !value)}
                                disabled={aiSaving}
                            >
                                {aiKeyVisible ? '隐藏' : '显示'}
                            </button>
                        </div>
                    </label>
                </div>
                <div className="actions" style={{marginTop: 10}}>
                    <button type="button" className="btn" onClick={restoreAiDefaults} disabled={aiSaving}>
                        恢复 OpenCode 免费模型默认配置
                    </button>
                </div>
                <p className="field-hint" style={{marginTop: 10}}>
                    请求由本机直接发送至 Base URL 的 <code>/chat/completions</code> 接口（OpenAI 兼容格式），所有 AI 功能（歌曲信息、阅读伴读等）共用；API Key 仅保存在本机应用数据目录。默认免费配置额度受限时会尝试备用免费模型；音乐网站（QQ 音乐、酷狗音乐、网易云音乐、LRCLIB）检索无需额外配置。
                </p>
            </Modal>

            <ConfirmModal
                open={logoutOpen}
                title="清除本机授权"
                message="确定清除本机保存的百度网盘授权吗？清除后需要重新授权才能访问网盘。"
                confirmText="清除授权"
                danger
                busy={busy === 'logout'}
                onCancel={() => setLogoutOpen(false)}
                onConfirm={doLogout}
            />

            <ConfirmModal
                open={cacheClearOpen}
                title="清理音乐缓存"
                message={`将删除本机已缓存的音乐与歌词${hasCache ? `（音频 ${cacheStats.audioCount} 首，约 ${formatBytes(cacheStats.audioBytes)}）` : ''}${activeTrackId ? '，并保留正在播放的曲目缓存' : ''}。删除后仍可在线播放，需要时客户端会自动重新缓存。`}
                confirmText="清理缓存"
                danger
                busy={cacheClearing || allCacheClearing}
                onCancel={() => {
                    if (!cacheClearing && !allCacheClearing) setCacheClearOpen(false);
                }}
                onConfirm={clearMusicCache}
            />

            <ConfirmModal
                open={allCacheClearOpen}
                title="清理全部缓存"
                message={`将删除本机可重新获取的缓存（约 ${formatBytes(appCache.totalBytes)}：音乐 ${formatBytes(appCache.musicBytes)}、书籍离线缓存 ${formatBytes(appCache.booksBytes)}、界面/列表缓存 ${formatBytes(appCache.cacheBytes)}、更新包 ${formatBytes(appCache.updateBytes)}）${activeTrackId ? '，并保留正在播放的曲目缓存' : ''}。百度授权、应用配置、AI 配置与播放/阅读偏好会保留，网盘数据不受影响；清理后离线内容需要重新下载。`}
                confirmText="清理全部缓存"
                danger
                busy={allCacheClearing || cacheClearing}
                onCancel={() => {
                    if (!allCacheClearing && !cacheClearing) setAllCacheClearOpen(false);
                }}
                onConfirm={clearAllCache}
            />
        </div>
    );
}
