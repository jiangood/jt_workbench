import React, {useState} from 'react';
import Select from '@mui/material/Select';
import TextField from '@mui/material/TextField';
import {useAndroidBack} from '../useAndroidBack.js';

/**
 * MUI Select / TextField select 的 Android 返回键适配：
 * 下拉菜单展开时，返回键只关闭菜单，不触发页面或弹窗的返回逻辑。
 */
export function BackSelect({onOpen, onClose, ...props}) {
    const [open, setOpen] = useState(false);
    useAndroidBack(() => {
        setOpen(false);
        onClose?.({}, 'backdropClick');
        return true;
    }, {enabled: open, priority: 150});
    return (
        <Select
            {...props}
            open={open}
            onOpen={(event) => {
                setOpen(true);
                onOpen?.(event);
            }}
            onClose={(event, reason) => {
                setOpen(false);
                onClose?.(event, reason);
            }}
        />
    );
}

export function BackSelectField({slotProps, onOpen, onClose, ...props}) {
    const [open, setOpen] = useState(false);
    useAndroidBack(() => {
        setOpen(false);
        onClose?.({}, 'backdropClick');
        return true;
    }, {enabled: open, priority: 150});
    const baseSelect = slotProps?.select && typeof slotProps.select === 'object' ? slotProps.select : {};
    return (
        <TextField
            {...props}
            select
            slotProps={{
                ...slotProps,
                select: {
                    ...baseSelect,
                    open,
                    onOpen: (event) => {
                        setOpen(true);
                        onOpen?.(event);
                        baseSelect.onOpen?.(event);
                    },
                    onClose: (event, reason) => {
                        setOpen(false);
                        onClose?.(event, reason);
                        baseSelect.onClose?.(event, reason);
                    },
                },
            }}
        />
    );
}
