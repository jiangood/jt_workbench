import React, {useEffect, useRef, useState} from 'react';
import {useAndroidBack} from '../useAndroidBack.js';

export function Modal({open, title, onClose, children, footer, width = 460, maskClassName = ''}) {
    const boxRef = useRef(null);
    useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
            if (event.key === 'Escape') onClose?.();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, onClose]);
    useAndroidBack(() => {
        onClose?.();
        return true;
    }, {enabled: open, priority: 100});
    if (!open) return null;
    return (
        <div className={`modal-mask${maskClassName ? ` ${maskClassName}` : ''}`} onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose?.();
        }}>
            <div className="modal-card" style={{maxWidth: width}} ref={boxRef}>
                <div className="modal-head">
                    <span>{title}</span>
                    <button className="icon-btn" onClick={onClose} aria-label="关闭">×</button>
                </div>
                <div className="modal-body">{children}</div>
                {footer ? <div className="modal-foot">{footer}</div> : null}
            </div>
        </div>
    );
}

export function PromptModal({open, title, label, initialValue = '', confirmText = '确定', busy = false, onCancel, onConfirm}) {
    const [value, setValue] = useState(initialValue || '');
    const [error, setError] = useState('');
    useEffect(() => {
        if (open) {
            setValue(initialValue || '');
            setError('');
        }
    }, [open, initialValue]);
    const submit = async () => {
        const trimmed = value.trim();
        if (!trimmed) {
            setError('请输入内容');
            return;
        }
        try {
            await onConfirm(trimmed);
        } catch (err) {
            setError(typeof err === 'string' ? err : err?.message || String(err));
        }
    };
    return (
        <Modal
            open={open}
            title={title}
            onClose={busy ? undefined : onCancel}
            footer={(
                <>
                    <button className="btn" onClick={onCancel} disabled={busy}>取消</button>
                    <button className="btn primary" onClick={submit} disabled={busy}>{busy ? '处理中…' : confirmText}</button>
                </>
            )}
        >
            {label ? <div className="field-hint" style={{marginBottom: 8}}>{label}</div> : null}
            <input
                className="input"
                autoFocus
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') submit();
                }}
                disabled={busy}
            />
            {error ? <div className="form-error">{error}</div> : null}
        </Modal>
    );
}

export function ConfirmModal({open, title, message, confirmText = '确定', danger = false, busy = false, onCancel, onConfirm}) {
    return (
        <Modal
            open={open}
            title={title}
            onClose={busy ? undefined : onCancel}
            footer={(
                <>
                    <button className="btn" onClick={onCancel} disabled={busy}>取消</button>
                    <button className={`btn ${danger ? 'danger' : 'primary'}`} onClick={onConfirm} disabled={busy}>
                        {busy ? '处理中…' : confirmText}
                    </button>
                </>
            )}
        >
            <div className="confirm-text">{message}</div>
        </Modal>
    );
}

export function PasswordModal({open, title, message, busy = false, onCancel, onConfirm}) {
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    useEffect(() => {
        if (open) {
            setPassword('');
            setError('');
        }
    }, [open]);
    const submit = async () => {
        if (!password) {
            setError('请输入密码');
            return;
        }
        try {
            await onConfirm(password);
        } catch (err) {
            setError(typeof err === 'string' ? err : err?.message || String(err));
        }
    };
    return (
        <Modal
            open={open}
            title={title}
            onClose={busy ? undefined : onCancel}
            footer={(
                <>
                    <button className="btn" onClick={onCancel} disabled={busy}>取消</button>
                    <button className="btn primary" onClick={submit} disabled={busy}>{busy ? '处理中…' : '解锁'}</button>
                </>
            )}
        >
            {message ? <div className="field-hint" style={{marginBottom: 8}}>{message}</div> : null}
            <input
                className="input"
                type="password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') submit();
                }}
                disabled={busy}
                placeholder="输入密码"
            />
            {error ? <div className="form-error">{error}</div> : null}
        </Modal>
    );
}
