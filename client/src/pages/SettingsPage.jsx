import React, {useCallback, useEffect, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import LinearProgress from '@mui/material/LinearProgress';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import BluetoothAudioOutlinedIcon from '@mui/icons-material/BluetoothAudioOutlined';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import CloudDoneOutlinedIcon from '@mui/icons-material/CloudDoneOutlined';
import CloudOffOutlinedIcon from '@mui/icons-material/CloudOffOutlined';
import DesktopWindowsOutlinedIcon from '@mui/icons-material/DesktopWindowsOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import LogoutOutlinedIcon from '@mui/icons-material/LogoutOutlined';
import MinimizeOutlinedIcon from '@mui/icons-material/MinimizeOutlined';
import MusicNoteOutlinedIcon from '@mui/icons-material/MusicNoteOutlined';
import PowerSettingsNewOutlinedIcon from '@mui/icons-material/PowerSettingsNewOutlined';
import ScheduleOutlinedIcon from '@mui/icons-material/ScheduleOutlined';
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined';
import SubtitlesOutlinedIcon from '@mui/icons-material/SubtitlesOutlined';
import SwapHorizOutlinedIcon from '@mui/icons-material/SwapHorizOutlined';
import SystemUpdateAltOutlinedIcon from '@mui/icons-material/SystemUpdateAltOutlined';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import {open as openDialog} from '@tauri-apps/plugin-dialog';
import {check as checkDesktopUpdate} from '@tauri-apps/plugin-updater';
import {canInstall, install as installAndroidApk, requestInstallPermission} from 'tauri-plugin-android-installer-api';
import {api, errorText} from '../api.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';
import {formatBytes} from '../notes.js';
import {
    clearAutoCacheQueue,
    setAutoPlayBluetooth,
    setBluetoothAutoPlayDevices,
    useMusicSelector,
} from '../musicPlayer.js';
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
let androidDownloadTask = null;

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

function SettingRow({icon: Icon, tone = 'accent', title, description, children, className = ''}) {
    return (
        <div className={`settings-row ${className}`.trim()}>
            {Icon ? (
                <span className={`settings-icon tone-${tone}`} aria-hidden="true">
                    <Icon fontSize="small"/>
                </span>
            ) : null}
            <div className="settings-row-main">
                {title ? <div className="settings-row-title">{title}</div> : null}
                {description ? <div className="settings-row-desc">{description}</div> : null}
            </div>
            {children ? <div className="settings-row-end">{children}</div> : null}
        </div>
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
    const [logoutOpen, setLogoutOpen] = useState(false);
    const [cacheStats, setCacheStats] = useState({audioBytes: 0, audioCount: 0, lyricCount: 0});
    const [appCache, setAppCache] = useState({
        totalBytes: 0,
        musicBytes: 0,
        booksBytes: 0,
        cacheBytes: 0,
        updateBytes: 0,
    });
    const [syncInfo, setSyncInfo] = useState({rootPath: '', appName: '', folderPath: '', state: 'starting', message: ''});
    const [vfsBusy, setVfsBusy] = useState('');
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
    const autoPlayBluetooth = useMusicSelector((value) => value.autoPlayBluetooth !== false);
    const autoPlayBluetoothDevices = useMusicSelector((value) => value.bluetoothAutoPlayDevices);
    const bluetoothTargets = Array.isArray(autoPlayBluetoothDevices) ? autoPlayBluetoothDevices : [];
    const [btDevicesOpen, setBtDevicesOpen] = useState(false);
    const [btDevices, setBtDevices] = useState([]);
    const [btDevicesLoading, setBtDevicesLoading] = useState(false);
    const [btDevicesError, setBtDevicesError] = useState('');

    const readonlyAppName = status?.appName || DEFAULT_APP_NAME;
    const configSource = status?.configSource === 'server' ? 'server' : 'local';
    const updateSource = status?.updateSource === 'netdisk'
        ? 'netdisk'
        : status?.updateSource === 'server'
            ? 'server'
            : 'github';
    const updateSourceLabels = {
        github: 'GitHub Releases',
        server: '国内服务器',
        netdisk: '百度网盘',
    };
    const updateServerUrl = status?.serverUrl || DEFAULT_SERVER_URL;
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
        const [musicResult, appResult, syncResult, vfsResult] = await Promise.allSettled([
            api.musicCacheStats(),
            api.appCacheStats(),
            api.syncDiskInfo(),
            api.vfsStatus(),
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
        if (syncResult.status === 'fulfilled') {
            setSyncInfo((previous) => ({
                ...previous,
                rootPath: String(syncResult.value?.rootPath || ''),
                appName: String(syncResult.value?.appName || ''),
            }));
        }
        if (vfsResult.status === 'fulfilled') {
            const info = vfsResult.value || {};
            setSyncInfo((previous) => ({
                ...previous,
                rootPath: String(info.rootPath || previous.rootPath || ''),
                appName: String(info.appName || previous.appName || ''),
                folderPath: String(info.folderPath || ''),
                supported: !!info.supported,
                state: String(info.state || 'starting'),
                message: String(info.message || ''),
            }));
        }
    }, []);

    const chooseSyncFolder = async () => {
        if (vfsBusy) return;
        try {
            const selected = await openDialog({
                directory: true,
                multiple: false,
                defaultPath: syncInfo.folderPath || undefined,
            });
            if (!selected || Array.isArray(selected)) return;
            setVfsBusy('folder');
            await api.vfsSetFolder(selected);
            await refreshCacheStats();
            setMessage(`同步文件夹已切换到 ${selected}`);
        } catch (err) {
            setMessage(`切换同步文件夹失败：${errorText(err)}`);
        } finally {
            setVfsBusy('');
        }
    };

    const resetSyncFolder = async () => {
        if (vfsBusy) return;
        setVfsBusy('reset');
        try {
            await api.vfsSetFolder(null);
            await refreshCacheStats();
            setMessage('同步文件夹已恢复默认位置');
        } catch (err) {
            setMessage(`恢复默认同步文件夹失败：${errorText(err)}`);
        } finally {
            setVfsBusy('');
        }
    };

    const openSyncFolder = async () => {
        try {
            await api.vfsOpenFolder();
        } catch (err) {
            setMessage(`打开同步文件夹失败：${errorText(err)}`);
        }
    };

    const refreshSyncFolder = async () => {
        if (vfsBusy) return;
        setVfsBusy('refresh');
        try {
            await api.vfsRefresh();
            await refreshCacheStats();
            setMessage('已刷新同步文件夹元数据');
        } catch (err) {
            setMessage(`刷新同步文件夹失败：${errorText(err)}`);
        } finally {
            setVfsBusy('');
        }
    };

    const freeSyncSpace = async () => {
        if (vfsBusy) return;
        setVfsBusy('free');
        try {
            const result = await api.vfsFreeSpace();
            await refreshCacheStats();
            setMessage(`已释放同步文件夹空间 ${formatBytes(Number(result?.bytes) || 0)}`);
        } catch (err) {
            setMessage(`释放同步文件夹空间失败：${errorText(err)}`);
        } finally {
            setVfsBusy('');
        }
    };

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
                const useRustCheck = meta.platform === 'android'
                    || (meta.platform !== 'android' && updateSource !== 'github');
                if (useRustCheck) {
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
            const useRustCheck = platform === 'android'
                || (platform !== 'android' && updateSource !== 'github');
            if (useRustCheck) {
                result = await api.checkUpdate();
            } else {
                const found = await checkDesktopUpdate({ timeout: 12000 });
                result = normalizeDesktopUpdate(found, platform, appMeta.version || '');
                if (found?.close) await found.close().catch(() => {});
            }
            updateCheckCache = result;
            setUpdateInfo(result);
        } catch (err) {
            const text = errorText(err);
            setUpdateError(text.startsWith('检查更新失败') ? text : `检查更新失败：${text}`);
        } finally {
            setUpdateBusy('');
        }
    };

    const changeUpdateSource = async (source) => {
        if (updateBusy) return;
        const nextSource = source === 'server' ? 'server' : source === 'netdisk' ? 'netdisk' : 'github';
        if (nextSource === updateSource) return;
        setUpdateBusy('source');
        setUpdateError('');
        setUpdateMessage('');
        try {
            const next = await api.setUpdateSource(nextSource);
            onStatus(next);
            updateCheckCache = null;
            androidApkCache = null;
            setUpdateInfo(null);
            setAndroidApk(null);
            setUpdateProgress(null);
            setUpdateBusy('');
            await checkUpdate();
        } catch (err) {
            setUpdateBusy('');
            setUpdateError(`切换更新来源失败：${errorText(err)}`);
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
                let task = androidDownloadTask;
                if (!task || task.key !== cacheKey) {
                    let promise;
                    promise = api.downloadAndroidUpdate(
                        asset.downloadUrl,
                        total || null,
                        updateInfo.latestVersion,
                        asset.sha256Url || null,
                        asset.sha256 || null,
                    ).finally(() => {
                        if (androidDownloadTask?.promise === promise) androidDownloadTask = null;
                    });
                    task = {key: cacheKey, promise};
                    androidDownloadTask = task;
                }
                const downloaded = await task.promise;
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

    const loadBluetoothDevices = async () => {
        setBtDevicesLoading(true);
        setBtDevicesError('');
        try {
            const permission = await api.musicServiceRequestBluetoothPermission();
            if (!permission?.granted) {
                setBtDevices([]);
                setBtDevicesError('未授予“附近设备”权限，无法读取蓝牙设备。请在系统设置中允许后重试。');
                return;
            }
            const result = await api.musicServiceBluetoothDevices();
            if (result?.granted === false) {
                setBtDevices([]);
                setBtDevicesError('未授予“附近设备”权限，无法读取蓝牙设备。');
                return;
            }
            setBtDevices(Array.isArray(result?.devices) ? result.devices : []);
            if (result?.enabled === false) {
                setBtDevicesError('系统蓝牙未开启，请先开启系统蓝牙并配对设备后再试。');
            }
        } catch (err) {
            setBtDevices([]);
            setBtDevicesError(`读取蓝牙设备失败：${errorText(err)}`);
        } finally {
            setBtDevicesLoading(false);
        }
    };

    const openBluetoothDevicePicker = () => {
        setBtDevicesOpen(true);
        void loadBluetoothDevices();
    };

    const toggleBluetoothTarget = (device) => {
        const address = String(device?.address || '').trim().toUpperCase();
        if (!address) return;
        const exists = bluetoothTargets.some(
            (item) => String(item?.address || '').trim().toUpperCase() === address,
        );
        const next = exists
            ? bluetoothTargets.filter((item) => String(item?.address || '').trim().toUpperCase() !== address)
            : [...bluetoothTargets, {
                address,
                name: String(device?.name || address).trim() || address,
            }];
        setBluetoothAutoPlayDevices(next);
    };

    const changeAutoPlayBluetooth = (enabled) => {
        setAutoPlayBluetooth(enabled);
        if (enabled && appMeta.platform === 'android') {
            api.musicServiceRequestBluetoothPermission().catch(() => {});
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
            setMessage(`已清理本地音乐文件，释放 ${formatBytes(Number(result?.removedBytes) || 0)}`);
            await refreshCacheStats();
        } catch (err) {
            setCacheClearOpen(false);
            setError(`清理失败：${errorText(err)}`);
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
            setMessage(`已清理界面/更新缓存，释放 ${formatBytes(Number(result?.freedBytes) || 0)}`);
            await refreshCacheStats();
        } catch (err) {
            setAllCacheClearOpen(false);
            setError(`清理失败：${errorText(err)}`);
        } finally {
            setAllCacheClearing(false);
        }
    };

    const expiresText = () => {
        if (!isAuthorized || !status?.expiresAt) return '';
        try {
            const formatted = new Date(status.expiresAt).toLocaleString();
            return status?.expired ? `${formatted} 已到期（访问时自动刷新）` : `${formatted} 到期（自动刷新）`;
        } catch {
            return '';
        }
    };

    const appKeyChanged = !!status?.appKey && form.appKey.trim() !== status.appKey;
    const statusText = isAuthorized ? '已连接' : (isConfigured ? '待授权' : '未配置');
    const hasCache = cacheStats.audioCount > 0 || cacheStats.lyricCount > 0 || cacheStats.audioBytes > 0;
    const hasAllCache = appCache.totalBytes > 0;

    const authButtonLabel = busy === 'oauth'
        ? '获取设备码…'
        : busy === 'waiting'
            ? '等待授权…'
            : '';
    const heroDescription = isAuthorized
        ? `已连接，数据保存在 /apps/${readonlyAppName}`
        : isConfigured
            ? '待完成设备码授权'
            : '尚未配置应用密钥';
    const updatePlatformDescription = appMeta.platform === 'android'
        ? '应用内下载并安装 APK'
        : '通过 GitHub Releases 检查并安装更新';

    return (
        <div className="page-pad settings-page">
            <div className="page-header settings-header">
                <div>
                    <h2>设置</h2>
                    <p className="muted">管理网盘授权、应用配置、本地同步盘、缓存与版本更新。</p>
                </div>
            </div>

            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}

            <div className="settings-hero">
                <span
                    className={`settings-hero-icon ${isAuthorized ? 'is-ok' : isConfigured ? 'is-warn' : ''}`.trim()}
                    aria-hidden="true"
                >
                    {isAuthorized ? <CloudDoneOutlinedIcon/> : <CloudOffOutlinedIcon/>}
                </span>
                <div className="settings-hero-main">
                    <div className="settings-hero-title">百度网盘</div>
                    <div className="settings-hero-desc">{heroDescription}</div>
                </div>
                <Chip
                    label={statusText}
                    color={isAuthorized ? 'success' : (isConfigured ? 'warning' : 'default')}
                    size="small"
                    className="settings-status-chip"
                />
            </div>

            <section className="settings-group" aria-labelledby="settings-baidu-title">
                <h3 className="settings-group-title" id="settings-baidu-title">网盘授权</h3>
                <div className="settings-card">
                    <SettingRow
                        icon={isAuthorized ? CloudDoneOutlinedIcon : CloudOffOutlinedIcon}
                        tone={isAuthorized ? 'accent' : isConfigured ? 'warn' : 'muted'}
                        title="授权状态"
                        description={isAuthorized
                            ? '本机已完成授权，访问时自动刷新令牌。'
                            : isConfigured
                                ? '使用手机百度 App 或百度网盘扫码完成设备码授权。'
                                : '请先填写开放平台 AppKey 与 SecretKey。'}
                    >
                        {isAuthorized ? (
                            <Button variant="outlined" size="small" onClick={startOAuth} disabled={!!busy}>
                                {authButtonLabel || '重新授权'}
                            </Button>
                        ) : isConfigured ? (
                            <Button variant="contained" size="small" onClick={startOAuth} disabled={!!busy}>
                                {authButtonLabel || '开始授权'}
                            </Button>
                        ) : (
                            <Button variant="contained" size="small" onClick={openConfigEditor} disabled={!!busy}>
                                填写配置
                            </Button>
                        )}
                    </SettingRow>

                    {isAuthorized ? (
                        <>
                            <SettingRow icon={FolderOutlinedIcon} title="应用目录">
                                <code className="settings-value">{status.rootPath || `/apps/${readonlyAppName}`}</code>
                            </SettingRow>
                            <SettingRow
                                icon={ScheduleOutlinedIcon}
                                title="访问令牌（自动续期）"
                                description="访问令牌到期前会用 refresh_token 自动刷新，无需重新扫码；仅在百度端撤销授权或 refresh_token 失效时才需重新授权。"
                            >
                                <span className="settings-value">{expiresText() || '长期有效'}</span>
                            </SettingRow>
                            <SettingRow
                                icon={LogoutOutlinedIcon}
                                tone="danger"
                                title="清除本机授权"
                                description="仅移除本机保存的授权令牌，不会删除网盘数据。"
                            >
                                <Button
                                    variant="text"
                                    color="error"
                                    size="small"
                                    onClick={() => setLogoutOpen(true)}
                                    disabled={!!busy}
                                >
                                    清除授权
                                </Button>
                            </SettingRow>
                        </>
                    ) : null}

                    {device ? (
                        <div className="device-auth">
                            <div className="sub-title">等待百度网盘授权</div>
                            <div className="field-hint" style={{marginBottom: 8}}>
                                使用手机百度 App 或百度网盘扫描二维码，或在浏览器页面输入下面的用户码。
                            </div>
                            <div className="device-code">{device.userCode}</div>
                            <div className="device-auth-actions">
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
                </div>
            </section>

            <section className="settings-group" aria-labelledby="settings-config-title">
                <h3 className="settings-group-title" id="settings-config-title">应用配置</h3>
                <div className="settings-card">
                    <SettingRow
                        icon={SwapHorizOutlinedIcon}
                        tone={configSource === 'server' ? 'info' : 'accent'}
                        title="配置来源"
                        description={configSource === 'server'
                            ? `服务端配置中心 ${status.serverUrl || DEFAULT_SERVER_URL}${status.serverSyncedAt ? ` · 同步于 ${new Date(status.serverSyncedAt).toLocaleString()}` : ''}，离线时使用本机缓存。`
                            : '使用本机配置，不依赖服务端即可运行。'}
                    >
                        <Chip
                            label={configSource === 'server' ? '服务端' : '本机'}
                            color={configSource === 'server' ? 'info' : 'default'}
                            size="small"
                            className="settings-status-chip"
                        />
                    </SettingRow>

                    {isConfigured ? (
                        <>
                            <SettingRow icon={KeyOutlinedIcon} title="AppKey">
                                <code className="settings-value">{status.appKey || '—'}</code>
                            </SettingRow>
                            <SettingRow icon={LockOutlinedIcon} title="SecretKey">
                                <span className="settings-value">
                                    {status.hasSecretKey
                                        ? (configSource === 'server' ? '已缓存（来自服务端）' : '已保存（仅本机）')
                                        : '未保存'}
                                </span>
                            </SettingRow>
                            <SettingRow icon={FolderOutlinedIcon} title="产品名称与目录">
                                <span className="settings-value">
                                    {readonlyAppName} · <code>/apps/{readonlyAppName}</code>
                                </span>
                            </SettingRow>
                            <SettingRow icon={LinkOutlinedIcon} title="授权方式">
                                <span className="settings-value">设备码（免回调）</span>
                            </SettingRow>
                        </>
                    ) : null}

                    <div className="settings-card-actions">
                        {configSource === 'server' ? (
                            <>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={openServerEditor}
                                    disabled={!!busy || serverBusy === 'sync'}
                                >
                                    {serverBusy === 'sync' ? '同步中…' : '更新服务端配置'}
                                </Button>
                                <Button
                                    variant="text"
                                    size="small"
                                    onClick={() => switchConfigSource('local')}
                                    disabled={!!busy || serverBusy === 'sync'}
                                >
                                    切换到本机配置
                                </Button>
                            </>
                        ) : (
                            <>
                                <Button
                                    variant={isConfigured ? 'outlined' : 'contained'}
                                    size="small"
                                    onClick={openConfigEditor}
                                    disabled={!!busy}
                                >
                                    {isConfigured ? '修改配置' : '填写应用配置'}
                                </Button>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={openServerEditor}
                                    disabled={!!busy || serverBusy === 'sync'}
                                >
                                    使用服务端配置
                                </Button>
                                {status?.serverCacheAvailable ? (
                                    <Button
                                        variant="text"
                                        size="small"
                                        onClick={() => switchConfigSource('server')}
                                        disabled={!!busy || serverBusy === 'sync'}
                                    >
                                        切回服务端缓存
                                    </Button>
                                ) : null}
                            </>
                        )}
                    </div>
                </div>
                {!status?.hasSecretKey ? (
                    <p className="settings-footnote is-warn">
                        {configSource === 'server' ? '服务端配置缺少 SecretKey，请重新同步。' : '缺少 SecretKey，请补全后再授权。'}
                    </p>
                ) : (
                    <p className="settings-footnote">
                        {configSource === 'server'
                            ? '应用配置来自服务端配置中心并缓存到本机；授权令牌仍仅保存在本机应用数据目录。'
                            : '在百度网盘开放平台创建应用后填写；凭据与授权令牌仅保存在本机应用数据目录。'}
                    </p>
                )}
            </section>

            {desktopPrefs?.supported ? (
                <section className="settings-group" aria-labelledby="settings-desktop-title">
                    <h3 className="settings-group-title" id="settings-desktop-title">桌面集成</h3>
                    <div className="settings-card">
                        <SettingRow
                            icon={DesktopWindowsOutlinedIcon}
                            title="托盘模式"
                            description="显示系统托盘图标；关闭主窗口时最小化到托盘而不退出。"
                        >
                            <Switch
                                checked={!!desktopPrefs.trayEnabled}
                                onChange={(event) => updateDesktopPrefs({trayEnabled: event.target.checked}, 'tray')}
                                disabled={!!desktopBusy}
                                edge="end"
                                slotProps={{input: {'aria-label': '托盘模式'}}}
                            />
                        </SettingRow>
                        <SettingRow
                            icon={PowerSettingsNewOutlinedIcon}
                            title="开机自动启动"
                            description="登录 Windows 后自动启动个人工作台。"
                        >
                            <Switch
                                checked={!!desktopPrefs.autostartEnabled}
                                onChange={(event) => updateDesktopPrefs({autostartEnabled: event.target.checked}, 'autostart')}
                                disabled={!!desktopBusy}
                                edge="end"
                                slotProps={{input: {'aria-label': '开机自动启动'}}}
                            />
                        </SettingRow>
                        <SettingRow
                            icon={MinimizeOutlinedIcon}
                            title="启动时最小化到托盘"
                            description="开机自启动时不弹出主窗口，仅在托盘后台运行；需同时开启托盘模式。"
                        >
                            <Switch
                                checked={!!desktopPrefs.startMinimized}
                                onChange={(event) => updateDesktopPrefs({startMinimized: event.target.checked}, 'minimized')}
                                disabled={!!desktopBusy}
                                edge="end"
                                slotProps={{input: {'aria-label': '启动时最小化到托盘'}}}
                            />
                        </SettingRow>
                        {desktopError ? (
                            <div className="settings-inline-note error" role="alert">{desktopError}</div>
                        ) : null}
                    </div>
                    <p className="settings-footnote">
                        设置仅保存在本机，修改后立即生效。重复启动客户端会唤回已运行的主窗口；彻底退出请使用托盘右键菜单。
                    </p>
                </section>
            ) : null}

            {appMeta.platform === 'android' ? (
                <section className="settings-group" aria-labelledby="settings-music-title">
                    <h3 className="settings-group-title" id="settings-music-title">音乐播放</h3>
                    <div className="settings-card">
                        <SettingRow
                            icon={BluetoothAudioOutlinedIcon}
                            tone="info"
                            title="连接蓝牙自动播放"
                            description="连接下方配置的蓝牙设备时自动继续播放音乐；没有正在播放的歌曲时从曲库上次播放的曲目开始，需保持应用在后台运行。"
                        >
                            <Switch
                                checked={autoPlayBluetooth}
                                onChange={(event) => changeAutoPlayBluetooth(event.target.checked)}
                                edge="end"
                                slotProps={{input: {'aria-label': '连接蓝牙自动播放'}}}
                            />
                        </SettingRow>
                        <SettingRow
                            icon={BluetoothAudioOutlinedIcon}
                            title="自动播放蓝牙设备"
                            description={bluetoothTargets.length
                                ? `已配置：${bluetoothTargets.map((item) => item.name || item.address).join('、')}`
                                : '未配置设备；可添加多个已配对的蓝牙设备（车机、耳机、音箱等）。'}
                        >
                            <Button variant="outlined" size="small" onClick={openBluetoothDevicePicker}>
                                配置设备
                            </Button>
                        </SettingRow>
                    </div>
                    <p className="settings-footnote">
                        仅连接已配置的蓝牙设备（可配置多个）时会触发自动播放。读取设备列表需要授予“附近设备”权限。
                    </p>
                </section>
            ) : null}

            <section className="settings-group" aria-labelledby="settings-storage-title">
                <h3 className="settings-group-title" id="settings-storage-title">同步文件夹与缓存</h3>
                <div className="settings-card">
                    <SettingRow
                        icon={FolderOutlinedIcon}
                        tone="info"
                        title="同步文件夹（只读）"
                        description={syncInfo.folderPath || syncInfo.rootPath || '文档/<产品名称>'}
                    >
                        <span className="settings-value">
                            {syncInfo.supported
                                ? (syncInfo.state === 'connected'
                                    ? '已连接'
                                    : syncInfo.state === 'error' ? '异常' : '启动中…')
                                : '仅 Windows 启用'}
                        </span>
                    </SettingRow>
                    {syncInfo.supported && syncInfo.message ? (
                        <div className={`settings-inline-note${syncInfo.state === 'error' ? ' error' : ''}`} role="status">
                            {syncInfo.message}
                        </div>
                    ) : null}
                    <SettingRow
                        icon={CloudDoneOutlinedIcon}
                        title="网盘根目录"
                        description="同步文件夹始终开启，只读；写入请通过百度网盘或应用内操作"
                    >
                        <span className="settings-value">/apps/{readonlyAppName}</span>
                    </SettingRow>
                    {syncInfo.supported ? (
                        <div className="settings-card-actions">
                            <Button variant="outlined" size="small" onClick={chooseSyncFolder} disabled={!!vfsBusy}>
                                {vfsBusy === 'folder' ? '切换中…' : '选择文件夹'}
                            </Button>
                            <Button variant="text" size="small" onClick={resetSyncFolder} disabled={!!vfsBusy}>
                                恢复默认位置
                            </Button>
                            <Button variant="outlined" size="small" onClick={openSyncFolder}>
                                打开文件夹
                            </Button>
                            <Button variant="outlined" size="small" onClick={refreshSyncFolder} disabled={!!vfsBusy}>
                                {vfsBusy === 'refresh' ? '刷新中…' : '刷新'}
                            </Button>
                            <Button variant="outlined" size="small" onClick={freeSyncSpace} disabled={!!vfsBusy}>
                                {vfsBusy === 'free' ? '释放中…' : '释放空间'}
                            </Button>
                        </div>
                    ) : null}
                    <SettingRow
                        icon={MusicNoteOutlinedIcon}
                        title="同步文件夹音乐占用"
                        description={`${cacheStats.audioCount} 首 · 已下载到本机的文件占用`}
                    >
                        <span className="settings-value">{formatBytes(cacheStats.audioBytes)}</span>
                    </SettingRow>
                    <SettingRow
                        icon={SubtitlesOutlinedIcon}
                        title="已下载歌词"
                        description="随音乐保存在同步文件夹"
                    >
                        <span className="settings-value">{cacheStats.lyricCount} 份</span>
                    </SettingRow>
                    <SettingRow
                        icon={StorageOutlinedIcon}
                        tone="info"
                        title="界面与更新缓存"
                        description={`界面/列表 ${formatBytes(appCache.cacheBytes)} · 更新包 ${formatBytes(appCache.updateBytes)}`}
                    >
                        <span className="settings-value">{formatBytes(appCache.totalBytes)}</span>
                    </SettingRow>
                    <div className="settings-card-actions">
                        <Button
                            variant="outlined"
                            color="error"
                            size="small"
                            onClick={() => setAllCacheClearOpen(true)}
                            disabled={allCacheClearing || cacheClearing || !hasAllCache}
                        >
                            {allCacheClearing ? '清理中…' : '清理界面/更新缓存'}
                        </Button>
                        <Button
                            variant="outlined"
                            size="small"
                            onClick={() => setCacheClearOpen(true)}
                            disabled={cacheClearing || allCacheClearing || !hasCache}
                        >
                            {cacheClearing ? '清理中…' : '释放音乐本地内容'}
                        </Button>
                        {onNavigate ? (
                            <Button variant="text" size="small" onClick={() => onNavigate('books')}>
                                管理本地书籍
                            </Button>
                        ) : null}
                        {activeTrackId ? (
                            <span className="field-hint">清理音乐时会保留正在播放的曲目</span>
                        ) : null}
                    </div>
                </div>
                <p className="settings-footnote">
                    网盘 <code>/apps/{readonlyAppName}/</code> 是唯一数据源；Windows 上同步文件夹（<code>{syncInfo.folderPath || syncInfo.rootPath || '文档/<产品名称>'}</code>）是唯一本机文件存储，应用播放/阅读和资源管理器打开都按需下载到该目录，写入只通过百度网盘或应用内操作；释放空间只会让本地文件恢复为云端占位符。
                </p>
            </section>

            <section className="settings-group" aria-labelledby="settings-about-title">
                <h3 className="settings-group-title" id="settings-about-title">关于与更新</h3>
                <div className="settings-card">
                    <SettingRow
                        icon={SystemUpdateAltOutlinedIcon}
                        title={`当前版本 v${currentVersion}`}
                        description={!updateInfo
                            ? (updateBusy === 'checking' ? '正在检查最新版本…' : `${platformLabel} · ${updatePlatformDescription}`)
                            : `${platformLabel} · ${updatePlatformDescription}`}
                    >
                        <Button variant="outlined" size="small" onClick={checkUpdate} disabled={!!updateBusy}>
                            {updateBusy === 'checking' ? '检查中…' : '检查更新'}
                        </Button>
                    </SettingRow>

                    <SettingRow
                        icon={SwapHorizOutlinedIcon}
                        tone="info"
                        title="更新来源"
                        description={updateSource === 'netdisk'
                            ? `百度网盘 /apps/${readonlyAppName}/应用/${appMeta.platform === 'android' ? 'android' : 'windows'}/ 检查并下载更新`
                            : updateSource === 'server'
                                ? `自建服务端（${updateServerUrl}）检查并下载更新`
                                : 'GitHub Releases 检查并下载更新（直连 GitHub）'}
                    >
                        <div className="settings-inline-actions">
                            {['github', 'server', 'netdisk'].map((source) => (
                                <Button
                                    key={source}
                                    size="small"
                                    variant={updateSource === source ? 'contained' : 'outlined'}
                                    onClick={() => changeUpdateSource(source)}
                                    disabled={!!updateBusy}
                                >
                                    {updateSourceLabels[source]}
                                </Button>
                            ))}
                        </div>
                    </SettingRow>

                    {updateError ? (
                        <div className="settings-inline-note error" role="alert">{updateError}</div>
                    ) : null}
                    {updateMessage ? (
                        <div className="settings-inline-note info" role="status">{updateMessage}</div>
                    ) : null}

                    {updateInfo && !updateInfo.hasUpdate ? (
                        <SettingRow
                            icon={CheckCircleIcon}
                            title="当前已是最新版本"
                            description={`v${updateInfo.currentVersion} · ${platformLabel}`}
                        />
                    ) : null}

                    {updateInfo && updateInfo.hasUpdate ? (
                        <>
                            <SettingRow
                                icon={SystemUpdateAltOutlinedIcon}
                                title={`发现新版本 v${updateInfo.latestVersion}`}
                                description={updateInfo.publishedAt
                                    ? `发布于 ${String(updateInfo.publishedAt).slice(0, 10)}`
                                    : '有新版本可用'}
                            >
                                {updateInfo.htmlUrl ? (
                                    <Button
                                        variant="text"
                                        size="small"
                                        className="link-btn release-link-btn"
                                        onClick={() => api.openExternal(updateInfo.htmlUrl)}
                                    >
                                        发布页
                                    </Button>
                                ) : null}
                            </SettingRow>
                            {updateInfo.notes ? (
                                <div className="settings-release">
                                    <div className="release-notes">{renderReleaseNotes(updateInfo.notes)}</div>
                                </div>
                            ) : null}
                            {updateBusy === 'downloading' || updateBusy === 'installing' ? (
                                <div className="settings-progress">
                                    <LinearProgress
                                        variant="determinate"
                                        value={Math.max(0, Math.min(100, Number(updateProgress?.percent || 0)))}
                                    />
                                    <div className="field-hint">
                                        {updateBusy === 'installing'
                                            ? '下载完成，正在启动安装程序…'
                                            : updateProgress
                                                ? `正在下载 ${formatBytes(updateProgress.downloaded)} / ${formatBytes(updateProgress.total)}（${Number(updateProgress.percent || 0).toFixed(0)}%）${updateInfo.platform === 'android' ? '，可最小化或锁屏，下载将在后台继续' : updateSource === 'github' ? '，直连 GitHub 分片并发下载' : '，正在下载更新包'}`
                                                : '正在连接下载服务器…'}
                                    </div>
                                </div>
                            ) : null}
                            {updateBusy !== 'downloading' && updateBusy !== 'installing' ? (
                                <div className="settings-card-actions">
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
                                </div>
                            ) : updateBusy === 'downloading' ? (
                                <div className="settings-card-actions">
                                    <Button variant="text" color="error" size="small" onClick={cancelDownload}>
                                        取消下载
                                    </Button>
                                </div>
                            ) : null}
                        </>
                    ) : null}
                </div>
                {updateInfo?.hasUpdate ? (
                    <p className="settings-footnote">
                        {updateInfo?.platform === 'android' ? (
                            updateSource === 'netdisk'
                                ? `将从百度网盘应用目录下载 APK（分片下载并校验 SHA256），下载在后台运行，通知栏显示进度并支持取消；首次安装需允许「安装未知应用」。`
                                : updateSource === 'server'
                                    ? `将从国内服务器（${updateServerUrl}）下载 APK（分片并发下载并校验 SHA256），下载在后台运行，通知栏显示进度并支持取消；首次安装需允许「安装未知应用」。`
                                    : '将在应用内下载 APK（直连 GitHub 分片并发下载），下载在后台运行，通知栏显示进度并支持取消；首次安装需允许「安装未知应用」。'
                        ) : updateSource === 'netdisk'
                            ? '将从百度网盘应用目录下载 Windows 安装包（校验 SHA256 与更新签名），下载完成后自动启动安装程序。'
                            : updateSource === 'server'
                                ? `将从国内服务器（${updateServerUrl}）下载 Windows 安装包（校验 SHA256 与更新签名），下载完成后自动启动安装程序。`
                                : '将从 GitHub Releases 下载 Windows 安装包（校验更新签名），下载完成后自动启动安装程序。'}
                    </p>
                ) : null}
            </section>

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
                open={btDevicesOpen}
                title="自动播放蓝牙设备"
                width={500}
                onClose={btDevicesLoading ? undefined : () => setBtDevicesOpen(false)}
                footer={(
                    <>
                        <Button variant="outlined" onClick={loadBluetoothDevices} disabled={btDevicesLoading}>
                            {btDevicesLoading ? '读取中…' : '刷新列表'}
                        </Button>
                        <Button variant="contained" onClick={() => setBtDevicesOpen(false)} disabled={btDevicesLoading}>
                            完成
                        </Button>
                    </>
                )}
            >
                <p className="field-hint" style={{marginBottom: 10}}>
                    勾选需要自动播放音乐的蓝牙设备（可多选）；未勾选的设备连接时不会触发。
                </p>
                {btDevicesError ? <div className="banner error" role="alert">{btDevicesError}</div> : null}
                {btDevicesLoading ? (
                    <div className="list-state">
                        <CircularProgress size={22} aria-hidden="true"/>
                        <span>正在读取蓝牙设备…</span>
                    </div>
                ) : btDevices.length ? (
                    <div className="bt-device-list">
                        {btDevices.map((device) => {
                            const address = String(device?.address || '').trim().toUpperCase();
                            const checked = bluetoothTargets.some(
                                (item) => String(item?.address || '').trim().toUpperCase() === address,
                            );
                            const meta = [
                                device?.address || '',
                                device?.connected ? '已连接' : '',
                            ].filter(Boolean).join(' · ');
                            return (
                                <label
                                    key={address}
                                    className={`bt-device-row${checked ? ' is-selected' : ''}`.trim()}
                                >
                                    <Checkbox
                                        checked={checked}
                                        onChange={() => toggleBluetoothTarget(device)}
                                        slotProps={{input: {'aria-label': `指定 ${device?.name || address}`}}}
                                    />
                                    <span className="bt-device-main">
                                        <span className="bt-device-name">{device?.name || address}</span>
                                        {meta ? <span className="bt-device-meta">{meta}</span> : null}
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                ) : (
                    <div className="list-state">
                        <span>未找到已配对的蓝牙设备，请先在系统蓝牙中配对设备后刷新。</span>
                    </div>
                )}
            </Modal>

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
                title="清理本地音乐文件"
                message={`将删除本地同步盘中的音乐与歌词${hasCache ? `（音频 ${cacheStats.audioCount} 首，约 ${formatBytes(cacheStats.audioBytes)}）` : ''}${activeTrackId ? '，并保留正在播放的曲目' : ''}。删除后仍可在线播放，需要时会重新下载到本地同步盘。`}
                confirmText="清理"
                danger
                busy={cacheClearing || allCacheClearing}
                onCancel={() => {
                    if (!cacheClearing && !allCacheClearing) setCacheClearOpen(false);
                }}
                onConfirm={clearMusicCache}
            />

            <ConfirmModal
                open={allCacheClearOpen}
                title="清理界面/更新缓存"
                message={`将删除本机界面/列表缓存与更新包（约 ${formatBytes(appCache.totalBytes)}：界面/列表缓存 ${formatBytes(appCache.cacheBytes)}、更新包 ${formatBytes(appCache.updateBytes)}）。本地同步盘中的音乐、书籍、笔记不会删除；百度授权、应用配置与播放/阅读偏好会保留，网盘数据不受影响。`}
                confirmText="清理"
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
