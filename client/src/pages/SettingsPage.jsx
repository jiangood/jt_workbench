import React, {useEffect, useState} from 'react';
import {api, errorText} from '../api.js';
import {ConfirmModal} from '../components/Modal.jsx';

const DEFAULT_APP_NAME = '个人工作台';

export default function SettingsPage({status, onStatus}) {
    const [form, setForm] = useState({
        appKey: '',
        secretKey: '',
        appName: DEFAULT_APP_NAME,
        redirectUri: 'http://127.0.0.1:17890/callback',
    });
    const [busy, setBusy] = useState('');
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [manual, setManual] = useState(null);
    const [manualInput, setManualInput] = useState('');
    const [logoutOpen, setLogoutOpen] = useState(false);

    useEffect(() => {
        setForm({
            appKey: status?.appKey || '',
            secretKey: '',
            appName: status?.appName || DEFAULT_APP_NAME,
            redirectUri: status?.redirectUri || 'http://127.0.0.1:17890/callback',
        });
    }, [status?.appKey, status?.appName, status?.redirectUri]);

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
                appName: form.appName,
                redirectUri: form.redirectUri,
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
        setBusy('oauth');
        setError('');
        setMessage('');
        setManual(null);
        try {
            const result = await api.oauthLogin();
            if (result?.needsManual) {
                setManual({authUrl: result.authUrl, state: result.state});
                setMessage('回调地址不是本机地址，请手动打开授权页并粘贴回调地址或授权码');
            } else {
                onStatus(result);
                setMessage('百度网盘授权成功');
            }
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy('');
        }
    };

    const exchangeManualCode = async () => {
        if (!manualInput.trim()) {
            setError('请粘贴百度回调地址或授权码');
            return;
        }
        setBusy('exchange');
        setError('');
        try {
            const result = await api.exchangeCode(manualInput.trim());
            onStatus(result);
            setManual(null);
            setManualInput('');
            setMessage('百度网盘授权成功');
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
                    <label>
                        <span>产品名称 / 应用目录</span>
                        <input className="input" value={form.appName} onChange={update('appName')} placeholder={DEFAULT_APP_NAME}/>
                        <span className="field-hint">对应网盘目录 /apps/&lt;产品名称&gt;</span>
                    </label>
                    <label>
                        <span>授权回调地址</span>
                        <input
                            className="input"
                            value={form.redirectUri}
                            onChange={update('redirectUri')}
                            placeholder="http://127.0.0.1:17890/callback"
                        />
                        <span className="field-hint">
                            本机回调需在百度开放平台登记同一地址；若使用外网回调，可手动粘贴回调 URL 完成授权。
                        </span>
                    </label>
                </div>
                <div className="actions">
                    <button className="btn" onClick={saveConfig} disabled={!!busy}>
                        {busy === 'save' ? '保存中…' : '保存配置'}
                    </button>
                    <button className="btn primary" onClick={startOAuth} disabled={!!busy || !status?.configured}>
                        {busy === 'oauth' ? '等待授权…' : '开始百度授权'}
                    </button>
                    {!status?.configured ? (
                        <span className="field-hint">
                            还缺少：{(status?.missing || []).join('、') || '配置项'}
                        </span>
                    ) : null}
                </div>

                {manual ? (
                    <div className="sub-card">
                        <div className="sub-title">手动授权</div>
                        <div className="field-hint" style={{marginBottom: 8}}>
                            在浏览器打开下面的地址完成授权，然后把浏览器跳转后的完整回调地址粘贴到下方。
                        </div>
                        <div className="url-box">{manual.authUrl}</div>
                        <div className="actions">
                            <button className="btn" onClick={() => api.openExternal(manual.authUrl)}>打开授权页</button>
                        </div>
                        <div className="inline-form" style={{marginTop: 10}}>
                            <input
                                className="input"
                                value={manualInput}
                                onChange={(e) => setManualInput(e.target.value)}
                                placeholder="粘贴 http://.../callback?code=... 或直接填写 code"
                            />
                            <button className="btn primary" onClick={exchangeManualCode} disabled={!!busy}>
                                {busy === 'exchange' ? '处理中…' : '完成授权'}
                            </button>
                        </div>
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
                        尚未完成授权。点击上方「开始百度授权」，在浏览器中登录百度账号并同意网盘授权即可。
                    </p>
                )}
            </section>

            <section className="card">
                <h3>本机数据</h3>
                <p className="muted small">
                    网盘目录 <code>/apps/{status?.appName || '<产品名称>'}/</code> 是数据真源：笔记索引、正文、图片和附件都保存在百度网盘。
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
