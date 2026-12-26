import React, {useEffect, useState} from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import {useTheme} from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import {useAndroidBack} from '../useAndroidBack.js';

export function Modal({open, title, onClose, children, footer, width = 460, maskClassName = ''}) {
    const theme = useTheme();
    const fullScreen = useMediaQuery(theme.breakpoints.down(760));
    useAndroidBack(() => {
        onClose?.();
        return true;
    }, {enabled: open && !!onClose, priority: 100});
    return (
        <Dialog
            open={open}
            onClose={onClose ? () => onClose() : undefined}
            fullScreen={fullScreen}
            maxWidth={false}
            className={`jt-modal jt-modal-${width <= 380 ? 'sm' : 'md'} ${maskClassName}`.trim()}
            PaperProps={{
                sx: {
                    width: width <= 380 ? 'min(420px, 92vw)' : 'min(560px, 94vw)',
                    maxWidth: 'none',
                    maxHeight: '86vh',
                    borderRadius: fullScreen ? 0 : '18px',
                    display: 'flex',
                    flexDirection: 'column',
                },
            }}
        >
            <DialogTitle
                className="jt-modal-header"
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1,
                    pt: `calc(10px + env(safe-area-inset-top, 0px))`,
                    pr: 1,
                }}
            >
                <Typography component="span" sx={{fontSize: 17, fontWeight: 700, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
                    {title}
                </Typography>
                <IconButton onClick={onClose} aria-label="关闭" disabled={!onClose} size="small">
                    <CloseIcon/>
                </IconButton>
            </DialogTitle>
            <DialogContent className="jt-modal-content" sx={{px: 0, py: 0, overflowY: 'auto', flex: 1}}>
                <div className="jt-modal-body">{children}</div>
            </DialogContent>
            {footer ? (
                <DialogActions className="jt-modal-footer" sx={{px: 0, py: 0, borderTop: '1px solid', borderColor: 'divider'}}>
                    <div className="jt-modal-foot" style={{width: '100%'}}>{footer}</div>
                </DialogActions>
            ) : null}
        </Dialog>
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
                    <Button color="inherit" onClick={onCancel} disabled={busy}>取消</Button>
                    <Button variant="contained" onClick={submit} disabled={busy}>{busy ? '处理中…' : confirmText}</Button>
                </>
            )}
        >
            {label ? <div className="field-hint" style={{marginBottom: 8}}>{label}</div> : null}
            <TextField
                className="jt-input"
                fullWidth
                value={value}
                aria-label={label || title || '输入内容'}
                error={!!error}
                onChange={(event) => setValue(event.target.value || '')}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent?.isComposing) submit();
                }}
                disabled={busy}
                autoFocus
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
                    <Button color="inherit" onClick={onCancel} disabled={busy}>取消</Button>
                    <Button color={danger ? 'error' : 'primary'} variant="contained" onClick={onConfirm} disabled={busy}>
                        {busy ? '处理中…' : confirmText}
                    </Button>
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
                    <Button color="inherit" onClick={onCancel} disabled={busy}>取消</Button>
                    <Button variant="contained" onClick={submit} disabled={busy}>{busy ? '处理中…' : '解锁'}</Button>
                </>
            )}
        >
            {message ? <div className="field-hint" style={{marginBottom: 8}}>{message}</div> : null}
            <TextField
                className="jt-input"
                fullWidth
                type="password"
                value={password}
                aria-label={title || '输入密码'}
                error={!!error}
                onChange={(event) => setPassword(event.target.value || '')}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent?.isComposing) submit();
                }}
                disabled={busy}
                placeholder="输入密码"
                autoFocus
            />
            {error ? <div className="form-error" role="alert">{error}</div> : null}
        </Modal>
    );
}
