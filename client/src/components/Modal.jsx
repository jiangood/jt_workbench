import React, {useEffect, useRef, useState} from 'react';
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
    }, {enabled: open, priority: 100});
    return (
        <Dialog
            open={open}
            onClose={onClose ? () => onClose() : undefined}
            fullScreen={fullScreen}
            maxWidth={false}
            className={`jt-modal jt-modal-${width <= 380 ? 'sm' : 'md'} ${maskClassName}`.trim()}
            PaperProps={{
                sx: fullScreen ? {
                    width: '100%',
                    height: '100%',
                    maxWidth: 'none',
                    maxHeight: 'none',
                    m: 0,
                    borderRadius: 0,
                    display: 'flex',
                    flexDirection: 'column',
                } : {
                    width: `min(${width}px, 94vw)`,
                    maxWidth: 'none',
                    maxHeight: '86vh',
                    borderRadius: '18px',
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
                    pt: 'calc(10px + var(--jt-safe-top, 0px))',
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
            <DialogContent className="jt-modal-content" sx={{px: 0, py: 0, pb: footer ? 0 : 'var(--jt-safe-bottom)', overflowY: 'auto', flex: 1}}>
                <div className="jt-modal-body">{children}</div>
            </DialogContent>
            {footer ? (
                <DialogActions className="jt-modal-footer" sx={{px: 0, pt: 0, pb: 'calc(10px + var(--jt-safe-bottom, 0px))', borderTop: '1px solid', borderColor: 'divider'}}>
                    <div className="jt-modal-foot" style={{width: '100%', paddingBottom: 0}}>{footer}</div>
                </DialogActions>
            ) : null}
        </Dialog>
    );
}

export function PromptModal({open, title, label, initialValue = '', confirmText = '确定', busy = false, onCancel, onConfirm}) {
    const [value, setValue] = useState(initialValue || '');
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    useEffect(() => {
        if (open) {
            setValue(initialValue || '');
            setError('');
        } else {
            pendingRef.current = false;
            setPending(false);
        }
    }, [open, initialValue]);
    const processing = busy || pending;
    const submit = async () => {
        if (processing || pendingRef.current) return;
        const trimmed = value.trim();
        if (!trimmed) {
            setError('请输入内容');
            return;
        }
        pendingRef.current = true;
        setPending(true);
        try {
            await onConfirm(trimmed);
        } catch (err) {
            setError(typeof err === 'string' ? err : err?.message || String(err));
        } finally {
            pendingRef.current = false;
            setPending(false);
        }
    };
    return (
        <Modal
            open={open}
            title={title}
            onClose={processing ? undefined : onCancel}
            footer={(
                <>
                    <Button color="inherit" onClick={onCancel} disabled={processing}>取消</Button>
                    <Button variant="contained" onClick={submit} disabled={processing}>{processing ? '处理中…' : confirmText}</Button>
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
                disabled={processing}
                autoFocus
            />
            {error ? <div className="form-error" role="alert">{error}</div> : null}
        </Modal>
    );
}

export function ConfirmModal({open, title, message, confirmText = '确定', danger = false, busy = false, onCancel, onConfirm}) {
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    useEffect(() => {
        if (!open) {
            pendingRef.current = false;
            setPending(false);
        }
    }, [open]);
    const processing = busy || pending;
    const handleConfirm = async () => {
        if (busy || pendingRef.current) return;
        pendingRef.current = true;
        setPending(true);
        try {
            await onConfirm?.();
        } catch (err) {
            console.error('确认操作失败', err);
        } finally {
            pendingRef.current = false;
            setPending(false);
        }
    };
    return (
        <Modal
            open={open}
            title={title}
            onClose={processing ? undefined : onCancel}
            footer={(
                <>
                    <Button color="inherit" onClick={onCancel} disabled={processing}>取消</Button>
                    <Button color={danger ? 'error' : 'primary'} variant="contained" onClick={handleConfirm} disabled={processing}>
                        {processing ? '处理中…' : confirmText}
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
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    useEffect(() => {
        if (open) {
            setPassword('');
            setError('');
        } else {
            pendingRef.current = false;
            setPending(false);
        }
    }, [open]);
    const processing = busy || pending;
    const submit = async () => {
        if (processing || pendingRef.current) return;
        if (!password) {
            setError('请输入密码');
            return;
        }
        pendingRef.current = true;
        setPending(true);
        try {
            await onConfirm(password);
        } catch (err) {
            setError(typeof err === 'string' ? err : err?.message || String(err));
        } finally {
            pendingRef.current = false;
            setPending(false);
        }
    };
    return (
        <Modal
            open={open}
            title={title}
            onClose={processing ? undefined : onCancel}
            footer={(
                <>
                    <Button color="inherit" onClick={onCancel} disabled={processing}>取消</Button>
                    <Button variant="contained" onClick={submit} disabled={processing}>{processing ? '处理中…' : '解锁'}</Button>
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
                disabled={processing}
                placeholder="输入密码"
                autoFocus
            />
            {error ? <div className="form-error" role="alert">{error}</div> : null}
        </Modal>
    );
}
