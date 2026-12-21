import React, {useEffect, useRef, useState} from 'react';
import {check as checkDesktopUpdate} from '@tauri-apps/plugin-updater';
import {canInstall, install as installAndroidApk, requestInstallPermission} from 'tauri-plugin-android-installer-api';
import {api, errorText} from '../api.js';
import {ConfirmModal} from '../components/Modal.jsx';

const DEFAULT_APP_NAME = '个人工作台';
const RELEASES_URL = 'https://github.com/jiangood/jt_workbench/releases/latest';
let updateCheckCache = null;
let pendingUpdateHandle = null;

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

function formatBytes(value) {
    const size = Number(value) || 0;
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export default function SettingsPage({status, onStatus}) {
    const [form, setForm] = useState({
        appKey: '',
        secretKey: '',
    });
    const [busy, setBusy] = useState('');
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [device, setDevice] = useState(null);
    const [qrFailed, setQrFailed] = useState(false);
    const [logoutOpen, setLogoutOpen] = useState(false);
    const pollTimerRef = useRef(null);
    const pollActiveRef = useRef(false);
    const [appMeta, setAppMeta] = useState({version: '', platform: ''});
    const [updateInfo, setUpdateInfo] = useState(updateCheckCache);
    const [updateBusy, setUpdateBusy] = useState('');
    const [updateError, setUpdateError] = useState('');
    const [updateMessage, setUpdateMessage] = useState('');
    const [updateProgress, setUpdateProgress] = useState(null);
    const androidApkRef = useRef(null);

    const readonlyAppName = status?.appName || DEFAULT_APP_NAME;

    const stopPolling = () => {
        pollActiveRef.current = false;
        if (pollTimerRef.current) {
            window.clearTimeout(pollTimerRef.current);
            pollTimerRef.current = null;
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
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('update-download-progress', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (!payload || payload.done) return;
                const downloaded = Number(payload.downloaded) || 0;
                const total = Number(payload.total) || 0;
                const percent = payload.percent != null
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
            let meta = {version: '', platform: 'linux'};
            try {
                const info = await api.appInfo();
                meta = {
                    version: info?.version || '',
                    platform: info?.platform || 'linux',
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
                    const found = await checkDesktopUpdate();
                    pendingUpdateHandle = found || null;
                    result = normalizeDesktopUpdate(found, meta.platform, meta.version);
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
            const platform = appMeta.platform || 'linux';
            let result;
            if (platform === 'android') {
                result = await api.checkUpdate();
            } else {
                const found = await checkDesktopUpdate();
                pendingUpdateHandle = found || null;
                result = normalizeDesktopUpdate(found, platform, appMeta.version || '');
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
            let apkPath = androidApkRef.current?.key === cacheKey ? androidApkRef.current.path : '';
            if (!apkPath) {
                setUpdateBusy('downloading');
                const total = Number(asset.size) || 0;
                setUpdateProgress({downloaded: 0, total, percent: 0});
                const downloaded = await api.downloadAndroidUpdate(asset.downloadUrl, total || null);
                apkPath = downloaded?.path || '';
                if (!apkPath) throw new Error('下载结果无效');
                androidApkRef.current = {key: cacheKey, path: apkPath};
            }
            setUpdateBusy('installing');
            if (!(await canInstall())) {
                await requestInstallPermission();
                if (!(await canInstall())) {
                    setUpdateBusy('');
                    setUpdateProgress(null);
                    setUpdateMessage('未授予「安装未知应用」权限，授权后再次点击「下载并安装」继续。');
                    return;
                }
            }
            await installAndroidApk(apkPath);
            setUpdateBusy('');
            setUpdateProgress(null);
            setUpdateMessage('已下载完成并启动系统安装程序，请确认安装以完成升级。');
        } catch (err) {
            androidApkRef.current = null;
            setUpdateBusy('');
            setUpdateProgress(null);
            setUpdateError(`更新失败：${errorText(err)}`);
        }
    };

    const installUpdate = async () => {
        if (appMeta.platform === 'android') {
            await installAndroidUpdate();
            return;
        }
        const pending = pendingUpdateHandle;
        if (!pending) {
            setUpdateError('更新信息已失效，请重新检查更新');
            return;
        }
        setUpdateBusy('downloading');
        setUpdateError('');
        setUpdateMessage('');
        let total = Number(updateInfo?.asset?.size || 0);
        let downloaded = 0;
        setUpdateProgress({downloaded: 0, total, percent: 0});
        try {
            await pending.downloadAndInstall((event) => {
                if (!event) return;
                if (event.event === 'Started') {
                    total = Number(event.data?.contentLength || total || 0);
                    setUpdateProgress({downloaded: 0, total, percent: 0});
                } else if (event.event === 'Progress') {
                    downloaded += Number(event.data?.chunkLength || 0);
                    const percent = total > 0 ? Math.min(100, (downloaded / total) * 100) : 0;
                    setUpdateProgress({downloaded, total, percent});
                } else if (event.event === 'Finished') {
                    setUpdateBusy('installing');
                    setUpdateProgress({
                        downloaded: total || downloaded,
                        total: total || downloaded,
                        percent: 100,
                    });
                }
            });
            if (appMeta.platform === 'linux') {
                updateCheckCache = null;
                setUpdateMessage('更新已安装，正在重启应用…');
                window.setTimeout(() => {
                    api.restartApp().catch(() => {});
                }, 600);
            } else {
                updateCheckCache = null;
                setUpdateMessage('更新已安装，应用即将重启');
            }
            setUpdateBusy('');
        } catch (err) {
            setUpdateError(`更新失败：${errorText(err)}`);
            setUpdateBusy('');
            setUpdateProgress(null);
        }
    };

    const currentVersion = updateInfo?.currentVersion || appMeta.version || '—';

    const update = (key) => (event) => {
        setForm((prev) => ({...prev, [key]: event.target.value}));
    };

    const saveConfig = async () => {
        setBusy('save');
        setError('');
        setMessage('');
        try {
            const next = await api.saveConfig({
                appKey: form.appKey,
                secretKey: form.secretKey,
            });
            onStatus(next);
            setForm((prev) => ({...prev, secretKey: ''}));
            setMessage('配置已保存到本机');
        } catch (err) {
            setError(errorText(err));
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

    const expiresText = () => {
        if (!status?.authorized || !status?.expiresAt) return '';
        try {
            return new Date(status.expiresAt).toLocaleString();
        } catch {
            return '';
        }
    };

    return (
        <div className="page-pad">
            <div className="page-header">
                <div>
                    <h2>设置</h2>
                    <p className="muted">个人使用，无服务端、无账号体系；数据以百度网盘为中心。</p>
                </div>
                <span className={`pill ${status?.authorized ? 'ok' : 'warn'}`}>
                    {status?.authorized ? '百度网盘已授权' : '尚未授权'}
                </span>
            </div>

            {error ? <div className="banner error">{error}</div> : null}
            {message ? <div className="banner info">{message}</div> : null}

            <section className="card">
                <h3>百度网盘应用配置</h3>
                <p className="muted small">
                    在百度网盘开放平台创建应用后填写。凭据与授权令牌保存在本机应用数据目录，不经过任何工作台服务端。
                </p>
                <div className="form-grid">
                    <label>
                        <span>AppKey</span>
                        <input className="input" value={form.appKey} onChange={update('appKey')} placeholder="百度开放平台 AppKey"/>
                    </label>
                    <label>
                        <span>SecretKey</span>
                        <input
                            className="input"
                            type="password"
                            value={form.secretKey}
                            onChange={update('secretKey')}
                            placeholder={status?.hasSecretKey ? '已保存，留空则不修改' : '百度开放平台 SecretKey'}
                        />
                    </label>
                </div>
                <div className="actions">
                    <button className="btn" onClick={saveConfig} disabled={!!busy}>
                        {busy === 'save' ? '保存中…' : '保存配置'}
                    </button>
                    <button className="btn primary" onClick={startOAuth} disabled={!!busy || !status?.configured}>
                        {busy === 'oauth' ? '获取设备码…' : busy === 'waiting' ? '等待授权…' : '开始百度授权'}
                    </button>
                    {!status?.configured ? (
                        <span className="field-hint">
                            还缺少：{(status?.missing || []).join('、') || '配置项'}
                        </span>
                    ) : null}
                </div>

                <div className="scope-info">
                    <span>产品：{readonlyAppName}</span>
                    <span>目录：/apps/{readonlyAppName}</span>
                    <span>授权方式：设备码（免回调）</span>
                </div>

                {device ? (
                    <div className="sub-card device-auth">
                        <div className="sub-title">等待百度网盘授权</div>
                        <div className="field-hint" style={{marginBottom: 8}}>
                            使用手机百度 App 或百度网盘扫描二维码，或在浏览器页面输入下面的用户码。
                        </div>
                        <div className="device-code">{device.userCode}</div>
                        <div className="actions">
                            <button className="btn" onClick={() => api.openExternal(device.authUrl)}>打开授权页</button>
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
                    </div>
                ) : null}
            </section>

            <section className="card">
                <h3>授权状态</h3>
                {status?.authorized ? (
                    <>
                        <div className="kv">
                            <span>应用目录</span>
                            <code>{status.rootPath}</code>
                        </div>
                        <div className="kv">
                            <span>令牌有效期至</span>
                            <code>{expiresText() || '—'}</code>
                        </div>
                        <div className="actions">
                            <button className="btn danger-ghost" onClick={() => setLogoutOpen(true)} disabled={!!busy}>
                                清除本机授权
                            </button>
                        </div>
                    </>
                ) : (
                    <p className="muted">
                        尚未完成授权。点击上方「开始百度授权」，用手机百度/网盘扫码，或在打开的授权页输入用户码即可完成授权。
                    </p>
                )}
            </section>

            <section className="card">
                <div className="section-head">
                    <div>
                        <h3>版本更新</h3>
                        <p className="muted small">当前版本 v{currentVersion}</p>
                    </div>
                    <button className="btn" onClick={checkUpdate} disabled={!!updateBusy}>
                        {updateBusy === 'checking' ? '检查中…' : '检查更新'}
                    </button>
                </div>
                {updateError ? <div className="banner error">{updateError}</div> : null}
                {updateMessage ? <div className="banner info">{updateMessage}</div> : null}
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
                        {updateInfo.notes ? <pre className="release-notes">{updateInfo.notes}</pre> : null}
                        {updateBusy === 'downloading' || updateBusy === 'installing' ? (
                            <div className="update-progress">
                                <div className="progress-track">
                                    <div
                                        className="progress-fill"
                                        style={{width: `${Math.max(0, Math.min(100, Number(updateProgress?.percent || 0)))}%`}}
                                    />
                                </div>
                                <div className="field-hint">
                                    {updateBusy === 'installing'
                                        ? '下载完成，正在启动安装程序…'
                                        : updateProgress
                                            ? `正在下载 ${formatBytes(updateProgress.downloaded)} / ${formatBytes(updateProgress.total)}（${Number(updateProgress.percent || 0).toFixed(0)}%）`
                                            : '正在连接下载服务器…'}
                                </div>
                            </div>
                        ) : null}
                        <div className="actions">
                            {updateInfo.asset ? (
                                <button className="btn primary" onClick={installUpdate} disabled={!!updateBusy}>
                                    {updateBusy === 'downloading'
                                        ? '下载中…'
                                        : updateBusy === 'installing'
                                            ? '启动安装中…'
                                            : '下载并安装'}
                                </button>
                            ) : (
                                <span className="field-hint">当前平台暂无自动安装包</span>
                            )}
                            {updateInfo.htmlUrl ? (
                                <button className="btn" onClick={() => api.openExternal(updateInfo.htmlUrl)}>
                                    打开发布页
                                </button>
                            ) : null}
                        </div>
                        {updateInfo.platform === 'android' ? (
                            <p className="field-hint" style={{marginTop: 8}}>
                                将在应用内下载 APK 并调起系统安装程序；首次安装需允许「安装未知应用」，确认后即可覆盖升级。
                            </p>
                        ) : null}
                    </div>
                ) : (
                    <p className="muted small">当前已是最新版本（v{updateInfo.currentVersion}）。</p>
                )}
            </section>

            <section className="card">
                <h3>本机数据</h3>
                <p className="muted small">
                    网盘目录 <code>/apps/{readonlyAppName}/</code> 是数据真源：笔记索引、正文、图片和附件都保存在百度网盘。
                    本机仅保存百度令牌、少量离线缓存和界面缓存，可随时删除后从网盘重新同步。
                </p>
            </section>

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
        </div>
    );
}
