import {invoke} from '@tauri-apps/api/core';

export const api = {
    appInfo: () => invoke('app_info'),
    status: () => invoke('baidu_status'),
    saveConfig: (payload) => invoke('save_config', {payload}),
    oauthStart: () => invoke('baidu_oauth_start'),
    oauthPoll: () => invoke('baidu_oauth_poll'),
    logout: () => invoke('baidu_logout'),
    openExternal: (url) => invoke('open_external', {url}),
    listDir: (dir) => invoke('baidu_list_dir', {dir}),
    readText: (path) => invoke('baidu_read_text', {path}),
    writeText: (path, content) => invoke('baidu_write_text', {path, content}),
    mkdir: (dir, name) => invoke('baidu_mkdir', {dir, name}),
    rename: (path, name) => invoke('baidu_rename', {path, name}),
    remove: (paths) => invoke('baidu_delete', {paths}),
    uploadLocalFile: (dir, localPath, overwrite = false) =>
        invoke('baidu_upload_local_file', {dir, localPath, overwrite}),
    downloadToFile: (path, targetPath) =>
        invoke('baidu_download_to_file', {path, targetPath}),
    cacheGet: (key) => invoke('cache_get', {key}),
    cacheSet: (key, value) => invoke('cache_set', {key, value}),
    encrypt: (plain, password) => invoke('crypto_encrypt', {plain, password}),
    decrypt: (stored, password) => invoke('crypto_decrypt', {stored, password}),
    checkUpdate: () => invoke('check_update'),
    restartApp: () => invoke('restart_app'),
};

export function errorText(err) {
    if (err == null) return '未知错误';
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message || String(err);
    if (typeof err === 'object' && err.message) return String(err.message);
    return String(err);
}
