import React, {useEffect, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {ConfirmModal} from '../components/Modal.jsx';

const DEFAULT_APP_NAME = '个人工作台';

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
