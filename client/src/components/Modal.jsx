import React, {useEffect, useState} from 'react';
import {
    IonButton,
    IonButtons,
    IonContent,
    IonFooter,
    IonHeader,
    IonIcon,
    IonInput,
    IonModal,
    IonTitle,
    IonToolbar,
} from '@ionic/react';
import {closeOutline} from 'ionicons/icons';
import {useAndroidBack} from '../useAndroidBack.js';

export function Modal({open, title, onClose, children, footer, width = 460, maskClassName = ''}) {
    useAndroidBack(() => {
        onClose?.();
        return true;
    }, {enabled: open && !!onClose, priority: 100});
    return (
        <IonModal
            isOpen={open}
            className={`jt-modal jt-modal-${width <= 380 ? 'sm' : 'md'} ${maskClassName}`.trim()}
            onDidDismiss={() => onClose?.()}
            canDismiss={!!onClose}
        >
            <IonHeader className="ion-no-border jt-modal-header">
                <IonToolbar>
                    <IonTitle>{title}</IonTitle>
                    <IonButtons slot="end">
                        <IonButton fill="clear" color="medium" onClick={onClose} aria-label="关闭" disabled={!onClose}>
                            <IonIcon slot="icon-only" icon={closeOutline}/>
                        </IonButton>
                    </IonButtons>
                </IonToolbar>
            </IonHeader>
            <IonContent className="jt-modal-content">
                <div className="jt-modal-body">{children}</div>
            </IonContent>
            {footer ? (
                <IonFooter className="ion-no-border jt-modal-footer">
                    <div className="jt-modal-foot">{footer}</div>
                </IonFooter>
            ) : null}
        </IonModal>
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
                    <IonButton fill="clear" color="medium" onClick={onCancel} disabled={busy}>取消</IonButton>
                    <IonButton onClick={submit} disabled={busy}>{busy ? '处理中…' : confirmText}</IonButton>
                </>
            )}
        >
            {label ? <div className="field-hint" style={{marginBottom: 8}}>{label}</div> : null}
            <IonInput
                className="jt-input"
                fill="outline"
                value={value}
                aria-label={label || title || '输入内容'}
                aria-invalid={error ? 'true' : undefined}
                onIonInput={(event) => setValue(event.detail.value || '')}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent?.isComposing) submit();
                }}
                disabled={busy}
            />
            {error ? <div className="form-error" role="alert">{error}</div> : null}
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
                    <IonButton fill="clear" color="medium" onClick={onCancel} disabled={busy}>取消</IonButton>
                    <IonButton color={danger ? 'danger' : 'primary'} onClick={onConfirm} disabled={busy}>
                        {busy ? '处理中…' : confirmText}
                    </IonButton>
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
                    <IonButton fill="clear" color="medium" onClick={onCancel} disabled={busy}>取消</IonButton>
                    <IonButton onClick={submit} disabled={busy}>{busy ? '处理中…' : '解锁'}</IonButton>
                </>
            )}
        >
            {message ? <div className="field-hint" style={{marginBottom: 8}}>{message}</div> : null}
            <IonInput
                className="jt-input"
                fill="outline"
                type="password"
                value={password}
                aria-label={title || '输入密码'}
                aria-invalid={error ? 'true' : undefined}
                onIonInput={(event) => setPassword(event.detail.value || '')}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent?.isComposing) submit();
                }}
                disabled={busy}
                placeholder="输入密码"
            />
            {error ? <div className="form-error" role="alert">{error}</div> : null}
        </Modal>
    );
}
