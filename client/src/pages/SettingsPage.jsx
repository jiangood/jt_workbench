import React, {useCallback, useEffect, useRef, useState} from 'react';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import LinearProgress from '@mui/material/LinearProgress';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListSubheader from '@mui/material/ListSubheader';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import CloudDoneOutlinedIcon from '@mui/icons-material/CloudDoneOutlined';
import CloudOffOutlinedIcon from '@mui/icons-material/CloudOffOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import {check as checkDesktopUpdate} from '@tauri-apps/plugin-updater';
import {canInstall, install as installAndroidApk, requestInstallPermission} from 'tauri-plugin-android-installer-api';
import {api, errorText} from '../api.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';
import {formatBytes} from '../notes.js';
import {clearAutoCacheQueue, useMusicSelector} from '../musicPlayer.js';
import {useAndroidBack} from '../useAndroidBack.js';

const DEFAULT_APP_NAME = '个人工作台';
const DEFAULT_SERVER_URL = 'https://jt.soulsoup.cn';
const RELEASES_URL = 'https://github.com/jiangood/jt_workbench/releases/latest';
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
                <Button
                    variant="text"
                    size="small"
                    className="link-btn release-notes-link"
                    key={`${lineIndex}-${partIndex++}`}
                    onClick={() => api.openExternal(url)}
                >
                    {url}
                </Button>,
            );
            if (trailing) parts.push(trailing);
            cursor = match.index + matched.length;
        }
        if (cursor < line.length) parts.push(line.slice(cursor));
        return <div key={lineIndex}>{parts}</div>;
    });
}

function SettingsTextField({label, value, onChange, placeholder, autoComplete, disabled}) {
    return (
        <TextField
            className="jt-input"
            fullWidth
            label={label}
            value={value}
            onChange={(event) => onChange(event.target.value || '')}
            placeholder={placeholder}
            autoComplete={autoComplete}
            disabled={disabled}
            slotProps={{
                inputLabel: {shrink: true},
                htmlInput: {spellCheck: false},
            }}
        />
    );
}

function PasswordField({label, value, onChange, placeholder, autoComplete, disabled}) {
    const [visible, setVisible] = useState(false);
    return (
        <TextField
            className="jt-input"
            fullWidth
            label={label}
            value={value}
            onChange={(event) => onChange(event.target.value || '')}
            placeholder={placeholder}
            autoComplete={autoComplete}
            disabled={disabled}
            type={visible ? 'text' : 'password'}
            slotProps={{
                inputLabel: {shrink: true},
                htmlInput: {spellCheck: false},
                input: {
                    endAdornment: (
                        <InputAdornment position="end">
                            <IconButton
                                aria-label={visible ? '隐藏密码' : '显示密码'}
                                onClick={() => setVisible((prev) => !prev)}
                                disabled={disabled}
                                edge="end"
                                size="small"
                            >
                                {visible
                                    ? <VisibilityOffOutlinedIcon fontSize="small"/>
                                    : <VisibilityOutlinedIcon fontSize="small"/>}
                            </IconButton>
                        </InputAdornment>
                    ),
                },
            }}
        />
    );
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
    const [serverOpen, setServerOpen] = useState(false);
    const [serverForm, setServerForm] = useState({
        serverUrl: status?.serverUrl || DEFAULT_SERVER_URL,
        deviceToken: '',
    });
    const [serverError, setServerError] = useState('');
    const [serverBusy, setServerBusy] = useState('');
    const [appNameConfirm, setAppNameConfirm] = useState(null);
    const [device, setDevice] = useState(null);
    const [qrFailed, setQrFailed] = useState(false);
    const [baiduOpen, setBaiduOpen] = useState(() => !status?.authorized);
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
    const configSource = status?.configSource === 'server' ? 'server' : 'local';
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

    const setFormField = (key, value) => {
        if (configError) setConfigError('');
        setForm((prev) => ({...prev, [key]: value}));
    };

    const openConfigEditor = () => {
        setForm({
            appKey: status?.appKey || '',
            secretKey: '',
        });
        setConfigError('');
        setConfigOpen(true);
    };

    const closeConfigEditor = () => {
        if (busy === 'save') return;
        setConfigOpen(false);
        setConfigError('');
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

    const openServerEditor = () => {
        setServerForm({
            serverUrl: status?.serverUrl || DEFAULT_SERVER_URL,
            deviceToken: '',
        });
        setServerError('');
        setServerOpen(true);
    };

    const closeServerEditor = () => {
        if (serverBusy === 'sync') return;
        setServerOpen(false);
        setServerError('');
    };

    const syncServerConfig = async (allowAppNameChange = false) => {
        const serverUrl = serverForm.serverUrl.trim();
        const deviceToken = serverForm.deviceToken.trim();
        if (!serverUrl) {
            setServerError('请填写服务端地址');
            return;
        }
        if (!deviceToken && !status?.hasDeviceToken) {
            setServerError('请填写服务端访问密码');
            return;
        }
        setServerBusy('sync');
        setServerError('');
        setError('');
        setMessage('');
        try {
            const result = await api.serverConfigSync({
                serverUrl,
                deviceToken,
                allowAppNameChange,
            });
            if (result?.status === 'needsAppNameConfirm') {
                setAppNameConfirm({
                    currentAppName: result.currentAppName,
                    nextAppName: result.nextAppName,
                });
                return;
            }
            onStatus(result);
            setServerOpen(false);
            setServerForm((prev) => ({...prev, deviceToken: ''}));
            setMessage('已同步服务端配置并切换为服务端配置模式');
        } catch (err) {
            setServerError(errorText(err));
        } finally {
            setServerBusy('');
        }
    };

    const confirmAppNameChange = async () => {
        if (!appNameConfirm) return;
        setServerBusy('sync');
        setError('');
        try {
            const result = await api.serverConfigSync({
                serverUrl: serverForm.serverUrl.trim(),
                deviceToken: serverForm.deviceToken.trim(),
                allowAppNameChange: true,
            });
            setAppNameConfirm(null);
            onStatus(result);
            setServerOpen(false);
            setServerForm((prev) => ({...prev, deviceToken: ''}));
            setMessage(`已确认切换服务端应用目录（/apps/${appNameConfirm.nextAppName}）`);
        } catch (err) {
            setAppNameConfirm(null);
            setServerError(errorText(err));
        } finally {
            setServerBusy('');
        }
    };

    const switchConfigSource = async (mode) => {
        setBusy('source');
        setError('');
        setMessage('');
        try {
            const next = await api.setConfigSource(mode);
            onStatus(next);
            setMessage(mode === 'server' ? '已切换到服务端配置（使用本机缓存）' : '已切换到本机配置');
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy('');
        }
    };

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
                    <p className="muted">个人使用，无账号体系；数据以百度网盘为中心，可选用服务端配置中心。</p>
                </div>
            </div>

            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}

            <Paper variant="outlined" className="settings-section">
                <List disablePadding className="settings-list">
                    <ListSubheader disableSticky className="settings-list-header">
                        <span>版本更新</span>
                        <Button variant="outlined" size="small" onClick={checkUpdate} disabled={!!updateBusy}>
                            {updateBusy === 'checking' ? '检查中…' : '检查更新'}
                        </Button>
                    </ListSubheader>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <Box className="settings-item-label">
                            <Typography component="h3" variant="subtitle2">当前版本</Typography>
                            <Typography component="p" variant="body2">v{currentVersion} · {platformLabel}</Typography>
                        </Box>
                    </ListItem>
                    {updateError ? (
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Typography component="p" variant="body2" color="error" className="settings-inline-message">
                                {updateError}
                            </Typography>
                        </ListItem>
                    ) : null}
                    {updateMessage ? (
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Typography component="p" variant="body2" color="primary" className="settings-inline-message">
                                {updateMessage}
                            </Typography>
                        </ListItem>
                    ) : null}
                    {!updateInfo ? (
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Typography component="p" variant="body2" color="text.secondary" className="settings-inline-message">
                                {updateBusy === 'checking' ? '正在检查最新版本…' : '点击「检查更新」从 GitHub Releases 获取最新版本。'}
                            </Typography>
                        </ListItem>
                    ) : updateInfo.hasUpdate ? (
                        <>
                            <ListItem className="settings-item" alignItems="flex-start">
                                <Box className="settings-item-label">
                                    <Typography component="h3" variant="subtitle2">
                                        发现新版本 v{updateInfo.latestVersion}
                                    </Typography>
                                    {updateInfo.publishedAt ? (
                                        <Typography component="p" variant="body2">
                                            发布于 {String(updateInfo.publishedAt).slice(0, 10)}
                                        </Typography>
                                    ) : null}
                                </Box>
                            </ListItem>
                            {updateInfo.notes ? (
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <Box className="settings-item-label">
                                        <div className="release-notes">{renderReleaseNotes(updateInfo.notes)}</div>
                                    </Box>
                                </ListItem>
                            ) : null}
                            {updateBusy === 'downloading' || updateBusy === 'installing' ? (
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <div className="settings-progress">
                                        <LinearProgress
                                            variant="determinate"
                                            value={Math.max(0, Math.min(100, Number(updateProgress?.percent || 0)))}
                                        />
                                        <div className="field-hint">
                                            {updateBusy === 'installing'
                                                ? '下载完成，正在启动安装程序…'
                                                : updateProgress
                                                    ? `正在下载 ${formatBytes(updateProgress.downloaded)} / ${formatBytes(updateProgress.total)}（${Number(updateProgress.percent || 0).toFixed(0)}%）${updateInfo.platform === 'android' ? '，可最小化或锁屏，下载将在后台继续' : '，自动选择最快镜像并分片并发下载'}`
                                                    : '正在连接下载服务器…'}
                                        </div>
                                        {updateBusy === 'downloading' ? (
                                            <div className="settings-actions">
                                                <Button variant="text" color="error" size="small" onClick={cancelDownload}>
                                                    取消下载
                                                </Button>
                                            </div>
                                        ) : null}
                                    </div>
                                </ListItem>
                            ) : null}
                            {updateBusy !== 'downloading' && updateBusy !== 'installing' ? (
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <div className="settings-actions settings-update-actions">
                                        {updateInfo.asset ? (
                                            <Button variant="contained" onClick={installUpdate} disabled={!!updateBusy}>
                                                {updateBusy === 'clearing'
                                                    ? '处理中…'
                                                    : hasReadyApk
                                                        ? '立即安装'
                                                        : '下载并安装'}
                                            </Button>
                                        ) : (
                                            <span className="field-hint">当前平台暂无自动安装包</span>
                                        )}
                                        {updateInfo.platform === 'android' && updateInfo.asset && hasReadyApk ? (
                                            <Button
                                                variant="outlined"
                                                onClick={reDownloadAndroidUpdate}
                                                disabled={!!updateBusy}
                                            >
                                                重新下载
                                            </Button>
                                        ) : null}
                                        {updateInfo.platform === 'android' && updateInfo.asset ? (
                                            <Button
                                                variant="outlined"
                                                onClick={clearAndroidUpdateCache}
                                                disabled={!!updateBusy}
                                            >
                                                清除更新包
                                            </Button>
                                        ) : null}
                                        {updateInfo.htmlUrl ? (
                                            <Button
                                                variant="text"
                                                size="small"
                                                className="link-btn update-release-link"
                                                onClick={() => api.openExternal(updateInfo.htmlUrl)}
                                            >
                                                打开发布页
                                            </Button>
                                        ) : null}
                                    </div>
                                </ListItem>
                            ) : null}
                            {updateInfo.platform === 'android' ? (
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <Typography component="p" variant="body2" color="text.secondary" className="settings-inline-message">
                                        将在应用内下载 APK（自动选择最快镜像并分片并发下载），下载过程在后台运行（可最小化/锁屏），通知栏显示进度并支持取消；首次安装需允许「安装未知应用」，完成后可直接点击通知栏安装。
                                    </Typography>
                                </ListItem>
                            ) : null}
                        </>
                    ) : (
                        <ListItem className="settings-item" alignItems="center">
                            <ListItemIcon className="settings-item-icon">
                                <CheckCircleIcon color="success" fontSize="small" aria-hidden="true"/>
                            </ListItemIcon>
                            <Box className="settings-item-label">
                                <Typography component="p" variant="body2">
                                    当前已是最新版本（v{updateInfo.currentVersion}）
                                </Typography>
                            </Box>
                        </ListItem>
                    )}
                </List>
            </Paper>

            <Accordion
                expanded={baiduOpen}
                onChange={(event, expanded) => setBaiduOpen(expanded)}
                disableGutters
                elevation={0}
                className="settings-section settings-accordion"
            >
                <AccordionSummary
                    expandIcon={<ExpandMoreIcon/>}
                    aria-controls="settings-baidu-content"
                    id="settings-baidu-header"
                    className="settings-accordion-summary"
                >
                    <Box className="settings-accordion-summary-content">
                        {isAuthorized ? (
                            <CloudDoneOutlinedIcon sx={{color: 'success.main'}} aria-hidden="true"/>
                        ) : (
                            <CloudOffOutlinedIcon
                                sx={{color: isConfigured ? 'warning.main' : 'text.disabled'}}
                                aria-hidden="true"
                            />
                        )}
                        <Box className="settings-accordion-summary-text">
                            <Typography component="h2" variant="subtitle1" fontWeight={700}>百度网盘</Typography>
                            <Typography component="p" variant="body2">
                                {isAuthorized
                                    ? '本机已完成授权，可直接读写百度网盘中的数据。'
                                    : isConfigured
                                        ? '应用配置已完成，使用手机百度 App 或百度网盘扫码完成设备码授权。'
                                        : '请先填写百度网盘开放平台的 AppKey 与 SecretKey，再完成授权。'}
                            </Typography>
                        </Box>
                        <Chip
                            label={statusText}
                            color={isAuthorized ? 'success' : (isConfigured ? 'warning' : 'default')}
                            size="small"
                            className="settings-status-chip"
                        />
                    </Box>
                </AccordionSummary>

                <AccordionDetails id="settings-baidu-content" className="settings-accordion-content">
                    {isAuthorized ? (
                        <List disablePadding className="settings-accordion-list">
                            <ListItem className="settings-item" alignItems="flex-start">
                                <Box className="settings-item-label">
                                    <Typography component="h3" variant="subtitle2">应用目录</Typography>
                                    <Typography component="p" variant="body2">
                                        <code>{status.rootPath || `/apps/${readonlyAppName}`}</code>
                                    </Typography>
                                </Box>
                            </ListItem>
                            <ListItem className="settings-item" alignItems="flex-start">
                                <Box className="settings-item-label">
                                    <Typography component="h3" variant="subtitle2">令牌有效期至</Typography>
                                    <Typography component="p" variant="body2">{expiresText() || '—'}</Typography>
                                </Box>
                            </ListItem>
                        </List>
                    ) : null}

                    {!device && (isAuthorized || isConfigured) ? (
                        <div className="settings-actions settings-accordion-actions">
                            {isAuthorized ? (
                                <>
                                    <Button variant="outlined" size="small" onClick={startOAuth} disabled={!!busy}>
                                        {busy === 'oauth' ? '获取设备码…' : busy === 'waiting' ? '等待授权…' : '重新授权'}
                                    </Button>
                                    <Button
                                        variant="text"
                                        color="error"
                                        size="small"
                                        onClick={() => setLogoutOpen(true)}
                                        disabled={!!busy}
                                    >
                                        清除本机授权
                                    </Button>
                                </>
                            ) : (
                                <Button variant="contained" onClick={startOAuth} disabled={!!busy}>
                                    {busy === 'oauth' ? '获取设备码…' : busy === 'waiting' ? '等待授权…' : '开始百度授权'}
                                </Button>
                            )}
                        </div>
                    ) : null}

                    {device ? (
                        <div className="device-auth">
                            <div className="sub-title">等待百度网盘授权</div>
                            <div className="field-hint" style={{marginBottom: 8}}>
                                使用手机百度 App 或百度网盘扫描二维码，或在浏览器页面输入下面的用户码。
                            </div>
                            <div className="device-code">{device.userCode}</div>
                            <div className="actions">
                                {device.authUrl ? (
                                    <Button variant="outlined" size="small" onClick={() => api.openExternal(device.authUrl)}>
                                        打开授权页
                                    </Button>
                                ) : null}
                                <Button variant="outlined" size="small" onClick={cancelOAuthWait}>取消等待</Button>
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

                    <List disablePadding className="settings-accordion-list">
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Box className="settings-item-label">
                                <Typography component="h3" variant="subtitle2">配置来源</Typography>
                                <Typography component="p" variant="body2">
                                    {configSource === 'server'
                                        ? `服务端配置中心 ${status.serverUrl || DEFAULT_SERVER_URL}${status.serverSyncedAt ? `（同步于 ${new Date(status.serverSyncedAt).toLocaleString()}）` : ''}，已缓存到本机，离线时继续使用缓存配置。`
                                        : '使用本机配置，不依赖服务端即可运行。'}
                                </Typography>
                            </Box>
                            <Chip
                                label={configSource === 'server' ? '服务端' : '本机'}
                                color={configSource === 'server' ? 'info' : 'default'}
                                size="small"
                                className="settings-status-chip"
                            />
                        </ListItem>
                        <ListItem className="settings-item" alignItems="flex-start">
                            <div className="settings-actions settings-accordion-actions">
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={openServerEditor}
                                    disabled={!!busy || serverBusy === 'sync'}
                                >
                                    {configSource === 'server' ? '同步/更新服务端配置' : '使用服务端配置'}
                                </Button>
                                {configSource === 'server' ? (
                                    <Button
                                        variant="text"
                                        size="small"
                                        onClick={() => switchConfigSource('local')}
                                        disabled={!!busy || serverBusy === 'sync'}
                                    >
                                        切换到本机配置
                                    </Button>
                                ) : status?.serverCacheAvailable ? (
                                    <Button
                                        variant="text"
                                        size="small"
                                        onClick={() => switchConfigSource('server')}
                                        disabled={!!busy || serverBusy === 'sync'}
                                    >
                                        切回服务端缓存
                                    </Button>
                                ) : null}
                            </div>
                        </ListItem>
                    </List>

                    <List disablePadding className="settings-accordion-list">
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Box className="settings-item-label">
                                <Typography component="h3" variant="subtitle2">应用配置</Typography>
                                <Typography component="p" variant="body2">
                                    {configSource === 'server'
                                        ? '应用配置来自服务端配置中心并缓存到本机；授权令牌仍仅保存在本机应用数据目录。'
                                        : '在百度网盘开放平台创建应用后填写；凭据与授权令牌仅保存在本机应用数据目录。'}
                                </Typography>
                            </Box>
                            <Chip
                                label={isConfigured ? '已配置' : '待配置'}
                                color={isConfigured ? 'success' : 'default'}
                                size="small"
                                className="settings-status-chip"
                            />
                        </ListItem>
                        {isConfigured ? (
                            <>
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <Box className="settings-item-label">
                                        <Typography component="p" variant="body2">AppKey</Typography>
                                        <Typography component="h3" variant="subtitle2">
                                            <code>{status.appKey || '—'}</code>
                                        </Typography>
                                    </Box>
                                </ListItem>
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <Box className="settings-item-label">
                                        <Typography component="p" variant="body2">SecretKey</Typography>
                                        <Typography component="h3" variant="subtitle2">
                                            {status.hasSecretKey ? (configSource === 'server' ? '已缓存（来自服务端）' : '已保存（仅本机）') : '未保存'}
                                        </Typography>
                                    </Box>
                                </ListItem>
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <Box className="settings-item-label">
                                        <Typography component="p" variant="body2">产品名称与目录</Typography>
                                        <Typography component="h3" variant="subtitle2">
                                            {readonlyAppName} · <code>/apps/{readonlyAppName}</code>
                                        </Typography>
                                    </Box>
                                </ListItem>
                                <ListItem className="settings-item" alignItems="flex-start">
                                    <Box className="settings-item-label">
                                        <Typography component="p" variant="body2">授权方式</Typography>
                                        <Typography component="h3" variant="subtitle2">设备码（免回调）</Typography>
                                    </Box>
                                </ListItem>
                            </>
                        ) : null}
                    </List>

                    {configSource === 'server' ? (
                        <div className="settings-actions settings-accordion-actions">
                            <Button variant="outlined" size="small" onClick={openServerEditor} disabled={!!busy}>
                                更新服务端配置
                            </Button>
                            {!status.hasSecretKey ? (
                                <Typography component="span" variant="body2" className="small" sx={{color: 'warning.main'}}>
                                    服务端配置缺少 SecretKey，请重新同步
                                </Typography>
                            ) : null}
                        </div>
                    ) : isConfigured ? (
                        <div className="settings-actions settings-accordion-actions">
                            <Button variant="outlined" size="small" onClick={openConfigEditor} disabled={!!busy}>
                                修改配置
                            </Button>
                            {!status.hasSecretKey ? (
                                <Typography component="span" variant="body2" className="small" sx={{color: 'warning.main'}}>
                                    缺少 SecretKey，请补全后再授权
                                </Typography>
                            ) : null}
                        </div>
                    ) : (
                        <div className="settings-actions settings-accordion-actions">
                            <span className="field-hint">
                                {status?.missing?.length
                                    ? `还缺少：${(status.missing || []).join('、')}`
                                    : '尚未填写 AppKey 与 SecretKey'}
                            </span>
                            <Button variant="contained" size="small" onClick={openConfigEditor} disabled={!!busy}>
                                填写应用配置
                            </Button>
                        </div>
                    )}
                </AccordionDetails>
            </Accordion>

            {desktopPrefs?.supported ? (
                <Paper variant="outlined" className="settings-section">
                    <List disablePadding className="settings-list">
                        <ListSubheader disableSticky className="settings-list-header">
                            <span>Windows 桌面集成</span>
                        </ListSubheader>
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Box className="settings-item-label">
                                <Typography component="p" variant="body2">
                                    系统托盘与开机自启动仅保存在本机，不写入百度网盘；托盘右键菜单可显示主窗口或退出应用。
                                </Typography>
                            </Box>
                        </ListItem>
                        {desktopError ? (
                            <ListItem className="settings-item" alignItems="flex-start">
                                <Typography component="p" variant="body2" color="error" className="settings-inline-message">
                                    {desktopError}
                                </Typography>
                            </ListItem>
                        ) : null}
                        <ListItem className="settings-item" alignItems="center">
                            <Box className="settings-item-label">
                                <Typography component="h3" variant="subtitle2">托盘模式</Typography>
                                <Typography component="p" variant="body2">
                                    显示系统托盘图标；关闭主窗口时最小化到托盘而不退出，点击托盘图标或右键「显示主窗口」可重新打开。
                                </Typography>
                            </Box>
                            <Switch
                                checked={!!desktopPrefs.trayEnabled}
                                onChange={(event) => updateDesktopPrefs({trayEnabled: event.target.checked}, 'tray')}
                                disabled={!!desktopBusy}
                                edge="end"
                                slotProps={{input: {'aria-label': '托盘模式'}}}
                            />
                        </ListItem>
                        <ListItem className="settings-item" alignItems="center">
                            <Box className="settings-item-label">
                                <Typography component="h3" variant="subtitle2">开机自动启动</Typography>
                                <Typography component="p" variant="body2">
                                    登录 Windows 后自动启动个人工作台（写入系统启动项，普通权限下写入当前用户启动项，无需管理员权限）。
                                </Typography>
                            </Box>
                            <Switch
                                checked={!!desktopPrefs.autostartEnabled}
                                onChange={(event) => updateDesktopPrefs({autostartEnabled: event.target.checked}, 'autostart')}
                                disabled={!!desktopBusy}
                                edge="end"
                                slotProps={{input: {'aria-label': '开机自动启动'}}}
                            />
                        </ListItem>
                        <ListItem className="settings-item" alignItems="center">
                            <Box className="settings-item-label">
                                <Typography component="h3" variant="subtitle2">开机自启动时最小化到托盘</Typography>
                                <Typography component="p" variant="body2">
                                    开机自动启动时不弹出主窗口，仅在系统托盘后台运行；手动启动仍会正常显示窗口。需同时开启「托盘模式」，否则仍会显示主窗口。
                                </Typography>
                            </Box>
                            <Switch
                                checked={!!desktopPrefs.startMinimized}
                                onChange={(event) => updateDesktopPrefs({startMinimized: event.target.checked}, 'minimized')}
                                disabled={!!desktopBusy}
                                edge="end"
                                slotProps={{input: {'aria-label': '开机自启动时最小化到托盘'}}}
                            />
                        </ListItem>
                        <ListItem className="settings-item" alignItems="flex-start">
                            <Typography component="p" variant="body2" color="text.secondary" className="settings-inline-message">
                                修改后立即生效。重复启动客户端不会打开新窗口，而是唤回正在运行的主窗口；如需彻底退出，请使用托盘右键菜单中的「退出」。
                            </Typography>
                        </ListItem>
                    </List>
                </Paper>
            ) : null}

            <Paper variant="outlined" className="settings-section">
                <List disablePadding className="settings-list">
                    <ListSubheader disableSticky className="settings-list-header">
                        <span>本机存储</span>
                    </ListSubheader>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <Box className="settings-item-label">
                            <Typography component="p" variant="body2">
                                百度网盘 <code>/apps/{readonlyAppName}/</code> 是数据真源；本机仅保存百度令牌、离线缓存和界面缓存。
                            </Typography>
                        </Box>
                    </ListItem>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <Box className="settings-item-label">
                            <Typography component="h3" variant="subtitle2">音乐音频缓存</Typography>
                            <Typography component="p" variant="body2">{cacheStats.audioCount} 首</Typography>
                        </Box>
                        <Typography component="span" variant="body2" color="text.secondary" className="settings-item-end">
                            {formatBytes(cacheStats.audioBytes)}
                        </Typography>
                    </ListItem>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <Box className="settings-item-label">
                            <Typography component="h3" variant="subtitle2">歌词缓存</Typography>
                            <Typography component="p" variant="body2">离线时可随缓存歌曲显示</Typography>
                        </Box>
                        <Typography component="span" variant="body2" color="text.secondary" className="settings-item-end">
                            {cacheStats.lyricCount} 份
                        </Typography>
                    </ListItem>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <Box className="settings-item-label">
                            <Typography component="h3" variant="subtitle2">全部可清理缓存</Typography>
                            <Typography component="p" variant="body2">
                                音乐 {formatBytes(appCache.musicBytes)} · 书籍 {formatBytes(appCache.booksBytes)} · 界面/更新包 {formatBytes(appCache.cacheBytes + appCache.updateBytes)}
                            </Typography>
                        </Box>
                        <Typography component="span" variant="body2" color="text.secondary" className="settings-item-end">
                            {formatBytes(appCache.totalBytes)}
                        </Typography>
                    </ListItem>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <div className="settings-actions settings-cache-actions">
                            <Button
                                variant="text"
                                color="error"
                                size="small"
                                onClick={() => setAllCacheClearOpen(true)}
                                disabled={allCacheClearing || cacheClearing || !hasAllCache}
                            >
                                {allCacheClearing ? '清理中…' : '清理全部缓存'}
                            </Button>
                            <Button
                                variant="text"
                                color="error"
                                size="small"
                                onClick={() => setCacheClearOpen(true)}
                                disabled={cacheClearing || allCacheClearing || !hasCache}
                            >
                                {cacheClearing ? '清理中…' : '清理音乐缓存'}
                            </Button>
                            {onNavigate ? (
                                <Button variant="outlined" size="small" onClick={() => onNavigate('books')}>
                                    管理书籍缓存
                                </Button>
                            ) : null}
                            {activeTrackId ? (
                                <span className="field-hint">清理缓存时会保留正在播放的曲目</span>
                            ) : null}
                        </div>
                    </ListItem>
                    <ListItem className="settings-item" alignItems="flex-start">
                        <Typography component="p" variant="body2" color="text.secondary" className="settings-inline-message">
                            「清理全部缓存」会删除音乐、书籍离线缓存、界面/列表缓存与更新包，保留百度授权、应用配置及播放/阅读偏好；清除本机授权不会删除已下载的缓存。
                        </Typography>
                    </ListItem>
                </List>
            </Paper>

            <div className="settings-footer">
                个人工作台客户端 v{currentVersion} · {platformLabel} · 数据保存在百度网盘与本机应用数据目录
            </div>

            <Modal
                open={serverOpen}
                title="服务端配置中心"
                onClose={serverBusy === 'sync' ? undefined : closeServerEditor}
                width={480}
                footer={(
                    <>
                        <Button color="inherit" onClick={closeServerEditor} disabled={serverBusy === 'sync'}>取消</Button>
                        <Button variant="contained" onClick={() => syncServerConfig(false)} disabled={serverBusy === 'sync'}>
                            {serverBusy === 'sync' ? '同步中…' : '同步并启用'}
                        </Button>
                    </>
                )}
            >
                {serverError ? <div className="banner error" role="alert">{serverError}</div> : null}
                <div className="settings-form">
                    <SettingsTextField
                        label="服务端地址"
                        value={serverForm.serverUrl}
                        onChange={(value) => {
                            if (serverError) setServerError('');
                            setServerForm((prev) => ({...prev, serverUrl: value}));
                        }}
                        placeholder={DEFAULT_SERVER_URL}
                        autoComplete="off"
                        disabled={serverBusy === 'sync'}
                    />
                    <PasswordField
                        label="访问密码"
                        value={serverForm.deviceToken}
                        onChange={(value) => {
                            if (serverError) setServerError('');
                            setServerForm((prev) => ({...prev, deviceToken: value}));
                        }}
                        placeholder={status?.hasDeviceToken ? '已保存，留空则不修改' : '服务端访问密码'}
                        autoComplete="new-password"
                        disabled={serverBusy === 'sync'}
                    />
                </div>
                <p className="field-hint" style={{marginTop: 10}}>
                    服务端仅下发百度应用配置（AppKey / SecretKey / 产品名称），不保存本机授权令牌；客户端仍需完成设备码授权。同步后配置会缓存到本机，服务端不可用时继续使用缓存。
                </p>
            </Modal>

            <ConfirmModal
                open={!!appNameConfirm}
                title="确认切换应用目录"
                message={appNameConfirm
                    ? `服务端产品名称由「${appNameConfirm.currentAppName}」变为「${appNameConfirm.nextAppName}」，切换后网盘根目录将从 /apps/${appNameConfirm.currentAppName} 变为 /apps/${appNameConfirm.nextAppName}。原目录数据不会被删除，但客户端会显示新目录内容；确认切换吗？`
                    : ''}
                confirmText="确认切换"
                busy={serverBusy === 'sync'}
                onCancel={() => {
                    if (serverBusy !== 'sync') setAppNameConfirm(null);
                }}
                onConfirm={confirmAppNameChange}
            />

            <Modal
                open={configOpen}
                title={isConfigured ? '修改应用配置' : '填写应用配置'}
                onClose={busy === 'save' ? undefined : closeConfigEditor}
                width={480}
                footer={(
                    <>
                        <Button color="inherit" onClick={closeConfigEditor} disabled={busy === 'save'}>取消</Button>
                        <Button variant="contained" onClick={saveConfig} disabled={busy === 'save'}>
                            {busy === 'save' ? '保存中…' : '保存配置'}
                        </Button>
                    </>
                )}
            >
                {configError ? <div className="banner error" role="alert">{configError}</div> : null}
                <div className="settings-form">
                    <SettingsTextField
                        label="AppKey"
                        value={form.appKey}
                        onChange={(value) => setFormField('appKey', value)}
                        placeholder="百度开放平台 AppKey"
                        autoComplete="off"
                        disabled={busy === 'save'}
                    />
                    <PasswordField
                        label="SecretKey"
                        value={form.secretKey}
                        onChange={(value) => setFormField('secretKey', value)}
                        placeholder={status?.hasSecretKey ? '已保存，留空则不修改' : '百度开放平台 SecretKey'}
                        autoComplete="new-password"
                        disabled={busy === 'save'}
                    />
                </div>
                {appKeyChanged ? (
                    <p className="field-hint warn" role="status" style={{marginTop: 10}}>
                        修改 AppKey 会清除本机授权，保存后需要重新授权。
                    </p>
                ) : null}
                <p className="field-hint" style={{marginTop: 10}}>
                    产品名称固定为「{readonlyAppName}」，对应网盘目录 <code>/apps/{readonlyAppName}</code>；授权采用设备码方式，无需回调地址。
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
                message={`将删除本机可重新获取的缓存（约 ${formatBytes(appCache.totalBytes)}：音乐 ${formatBytes(appCache.musicBytes)}、书籍离线缓存 ${formatBytes(appCache.booksBytes)}、界面/列表缓存 ${formatBytes(appCache.cacheBytes)}、更新包 ${formatBytes(appCache.updateBytes)}）${activeTrackId ? '，并保留正在播放的曲目缓存' : ''}。百度授权、应用配置与播放/阅读偏好会保留，网盘数据不受影响；清理后离线内容需要重新下载。`}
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
