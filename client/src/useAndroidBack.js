import {useEffect, useRef} from 'react';

/** Android 硬件返回键监听：处理函数始终取最新闭包。 */
export function useAndroidBack(handler) {
    const handlerRef = useRef(handler);
    handlerRef.current = handler;
    useEffect(() => {
        let disposed = false;
        let listener = null;
        import('@tauri-apps/api/app')
            .then(({onBackButtonPress}) => onBackButtonPress(() => handlerRef.current?.()))
            .then((handle) => {
                if (disposed) handle?.unregister?.();
                else listener = handle;
            })
            .catch(() => {});
        return () => {
            disposed = true;
            try {
                const result = listener?.unregister?.();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch {
                /* ignore */
            }
        };
    }, []);
}
