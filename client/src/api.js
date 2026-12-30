import {invoke} from '@tauri-apps/api/core';

export const api = {
    appInfo: () => invoke('app_info'),
    desktopPrefsGet: () => invoke('desktop_prefs_get'),
    desktopPrefsSave: (patch = {}) => {
        const args = {};
        if ('trayEnabled' in patch) args.trayEnabled = !!patch.trayEnabled;
        if ('startMinimized' in patch) args.startMinimized = !!patch.startMinimized;
        if ('autostartEnabled' in patch) args.autostartEnabled = !!patch.autostartEnabled;
        return invoke('desktop_prefs_save', args);
    },
    status: () => invoke('baidu_status'),
    saveConfig: (payload) => invoke('save_config', {payload}),
    serverConfigSync: (payload) => invoke('server_config_sync', payload),
    setConfigSource: (mode) => invoke('set_config_source', {mode}),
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
    uploadFileBytes: async (dir, file, overwrite = false) => {
        const dataBase64 = await blobToBase64(file);
        return invoke('baidu_upload_bytes', {
            dir,
            name: file?.name || '未命名文件',
            dataBase64,
            overwrite,
        });
    },
    downloadToFile: (path, targetPath) =>
        invoke('baidu_download_to_file', {path, targetPath}),
    bookList: () => invoke('book_list'),
    bookGetFile: (id, path, version, format, cache) =>
        invoke('book_get_file', cache === undefined
            ? {id, path, version, format}
            : {id, path, version, format, cache}),
    bookGetCover: (id, version) => invoke('book_get_cover', {id, version}),
    bookSaveCover: (id, version, dataBase64) =>
        invoke('book_save_cover', {id, version, dataBase64}),
    bookCacheFile: (id, path, version, format) =>
        invoke('book_cache_file', {id, path, version, format}),
    bookCacheStatus: () => invoke('book_cache_status'),
    bookRemoveCache: (id, path) => invoke('book_remove_cache', {id, path: path || null}),
    bookDelete: (path, id, version) => invoke('book_delete', {path, id, version}),
    bookSetFinished: (path, finished) => invoke('book_set_finished', {path, finished}),
    taskManagerList: () => invoke('task_manager_list'),
    taskManagerCreate: (input) => invoke('task_manager_create', {input}),
    taskManagerContinue: (id) => invoke('task_manager_continue', {id}),
    taskManagerCancel: (id) => invoke('task_manager_cancel', {id}),
    taskManagerRemove: (id) => invoke('task_manager_remove', {id}),
    taskManagerClear: () => invoke('task_manager_clear'),
    musicList: () => invoke('music_list'),
    musicCacheFile: (id, path, version, format, keepIds = []) =>
        invoke('music_cache_file', {id, path, version, format, keepIds}),
    musicAutoCacheStart: (track) =>
        invoke('music_auto_cache_start', {track}),
    musicAutoCacheCancel: () => invoke('music_auto_cache_cancel'),
    backgroundTaskStart: (kind, title, message = '', percent = null, cancellable = true) =>
        invoke('background_task_start', {kind, title, message, percent, cancellable}),
    backgroundTaskProgress: (id, percent = null, message = '') =>
        invoke('background_task_progress', {id, percent, message}),
    backgroundTaskFinish: (id, success = true, message = '') =>
        invoke('background_task_finish', {id, success, message}),
    musicCacheStats: () => invoke('music_cache_stats'),
    musicCacheStatus: () => invoke('music_cache_status'),
    musicCacheClear: (keepId = null) =>
        invoke('music_cache_clear', {keepId: keepId || null}),
    musicRemoveCache: (id) => invoke('music_remove_cache', {id}),
    musicStreamOpen: (id, path, version, format) =>
        invoke('music_stream_open', {id, path, version, format}),
    musicStreamClose: (token) => invoke('music_stream_close', {token}),
    musicGetLrc: (id, path, version) =>
        invoke('music_get_lrc', {id, path, version}),
    musicCachedBytes: (id, filename) =>
        invoke('music_cached_bytes', {id, filename}),
    musicServiceSync: (payload) => invoke('music_service_sync', payload),
    musicServiceStop: () => invoke('music_service_stop'),
    musicServiceRequestBluetoothPermission: () => invoke('music_service_request_bluetooth_permission'),
    musicServiceBluetoothDevices: () => invoke('music_service_bluetooth_devices'),
    audioEngineStatus: () => invoke('audio_engine_status'),
    audioEnginePlayCached: (payload) => invoke('audio_engine_play_cached', payload),
    audioEngineQueueSync: (payload) => invoke('audio_engine_queue_sync', payload),
    audioEngineSetNext: (id, filename) =>
        invoke('audio_engine_set_next', {id: id || null, filename: filename || null}),
    audioEngineSetLoop: (loopFile) => invoke('audio_engine_set_loop', {loopFile}),
    audioEnginePause: () => invoke('audio_engine_pause'),
    audioEngineResume: () => invoke('audio_engine_resume'),
    audioEngineStop: () => invoke('audio_engine_stop'),
    audioEngineSeek: (positionMs) => invoke('audio_engine_seek', {positionMs}),
    audioEngineSetSpeed: (speed) => invoke('audio_engine_set_speed', {speed}),
    audioEngineSetVolume: (volume) => invoke('audio_engine_set_volume', {volume}),
    audioEngineSetOutput: (exclusive) => invoke('audio_engine_set_output', {exclusive}),
    audioEngineSetFx: (fx) => invoke('audio_engine_set_fx', {fx}),
    audioEngineSetReplayGain: (mode) => invoke('audio_engine_set_replaygain', {mode}),
    audioEngineState: () => invoke('audio_engine_state'),
    audioEngineShutdown: () => invoke('audio_engine_shutdown'),
    ttsStart: (chunks, title, bookTitle = '', voice = '') =>
        invoke('tts_start', {chunks, title, bookTitle, voice: String(voice || '')}),
    ttsAppend: (chunks, title, bookTitle = '') =>
        invoke('tts_append', {chunks, title, bookTitle}),
    ttsPause: () => invoke('tts_pause'),
    ttsResume: () => invoke('tts_resume'),
    ttsStop: () => invoke('tts_stop'),
    ttsPrev: () => invoke('tts_prev'),
    ttsNext: () => invoke('tts_next'),
    ttsSetVoice: (voice) => invoke('tts_set_voice', {voice: String(voice || '')}),
    ttsSetSleepTimer: (minutes) => invoke('tts_set_sleep_timer', {minutes}),
    ttsSetKeepAwake: (enabled) => invoke('tts_set_keep_awake', {enabled: !!enabled}),
    ttsListVoices: () => invoke('tts_list_voices'),
    musicAutoLyrics: (id, overwrite = false) =>
        invoke('music_auto_lyrics', {id: id || null, overwrite: !!overwrite}),
    musicAutoMetadata: (id, overwrite = false, writeLyrics = true) =>
        invoke('music_auto_metadata', {id: id || null, overwrite: !!overwrite, writeLyrics: !!writeLyrics}),
    musicOnlineSearch: (keyword, title = '', artist = '') =>
        invoke('music_online_search', {
            keyword,
            title: title || null,
            artist: artist || null,
        }),
    musicOnlineDiscover: (exclude = [], excludeIds = [], limit = 12) =>
        invoke('music_online_discover', {
            exclude,
            excludeIds,
            limit,
        }),
    musicOnlinePreparePreview: ({source, onlineId, ext, title, artist, album, quality, duration}) =>
        invoke('music_online_prepare_preview', {
            source,
            onlineId,
            ext: ext || null,
            title,
            artist: artist || null,
            album: album || null,
            quality: quality || null,
            duration: Number(duration) > 0 ? Number(duration) : null,
        }),
    musicOnlineDownloadLocal: ({
        source, onlineId, ext, title, artist, album, quality, duration, targetPath, previewId = '',
    }) =>
        invoke('music_online_download_local', {
            source,
            onlineId,
            ext: ext || null,
            title,
            artist: artist || null,
            album: album || null,
            quality: quality || null,
            duration: Number(duration) > 0 ? Number(duration) : null,
            targetPath,
            previewId: previewId || null,
        }),
    musicOnlineSavePrepared: (previewId, folder = '') =>
        invoke('music_online_save_prepared', {
            previewId,
            folder: folder || null,
        }),
    musicOnlineDownload: ({source, onlineId, ext, title, artist, album, quality, folder, duration}) =>
        invoke('music_online_download', {
            source,
            onlineId,
            ext: ext || null,
            title,
            artist: artist || null,
            album: album || null,
            quality: quality || null,
            folder: folder || null,
            duration: Number(duration) > 0 ? Number(duration) : null,
        }),
    musicOnlineReplace: ({
        trackId, path, version, format, source, onlineId, ext, title, artist, album, quality, duration,
    }) =>
        invoke('music_online_replace', {
            trackId,
            path,
            version,
            format: format || null,
            source,
            onlineId,
            ext: ext || null,
            title: title || null,
            artist: artist || null,
            album: album || null,
            quality: quality || null,
            duration: Number(duration) > 0 ? Number(duration) : null,
        }),
    musicGetTags: (id, path, version, format) =>
        invoke('music_get_tags', {id, path, version, format}),
    musicUpdateTags: (id, path, version, format, title, artist, album) =>
        invoke('music_update_tags', {id, path, version, format, title, artist, album}),
    zsxqStatus: () => invoke('zsxq_status'),
    zsxqCloudPull: () => invoke('zsxq_cloud_pull'),
    zsxqSaveConfig: (token) => invoke('zsxq_save_config', {token}),
    zsxqQrLogin: () => invoke('zsxq_qr_login'),
    zsxqClearConfig: () => invoke('zsxq_clear_config'),
    zsxqClearData: (groupId = null) => invoke('zsxq_clear_data', {groupId: groupId || null}),
    zsxqFeed: ({keyword = '', columnId = '', ownerOnly = false, sortAsc = false, page = 1, size = 20} = {}) =>
        invoke('zsxq_feed', {
            keyword: keyword || null,
            columnId: columnId || null,
            ownerOnly: !!ownerOnly,
            sortAsc: !!sortAsc,
            page,
            size,
        }),
    zsxqTopic: (topicId) => invoke('zsxq_topic', {topicId}),
    zsxqColumn: (columnId) => invoke('zsxq_column', {columnId}),
    zsxqColumnToc: (columnId) => invoke('zsxq_column_toc', {columnId}),
    zsxqDeleteTopic: (topicId) => invoke('zsxq_delete_topic', {topicId}),
    zsxqSync: (mode = 'incremental') => invoke('zsxq_sync', {mode}),
    zsxqSyncTopic: (topicId) => invoke('zsxq_sync_topic', {topicId}),
    zsxqCancelSync: () => invoke('zsxq_cancel_sync'),
    zsxqDownloadFile: (topicId, fileId, targetPath) =>
        invoke('zsxq_download_file', {topicId, fileId, targetPath}),
    cacheGet: (key) => invoke('cache_get', {key}),
    cacheSet: (key, value) => invoke('cache_set', {key, value}),
    syncDiskInfo: () => invoke('sync_disk_info'),
    syncReadText: (path) => invoke('sync_disk_read_text', {path}),
    syncWriteText: (path, content) => invoke('sync_disk_write_text', {path, content}),
    vfsStatus: () => invoke('vfs_status'),
    vfsSetFolder: (folder) => invoke('vfs_set_folder', {folder: folder || null}),
    vfsOpenFolder: () => invoke('vfs_open_folder'),
    vfsRefresh: (rel = null) => invoke('vfs_refresh', {rel}),
    vfsFreeSpace: (rel = null) => invoke('vfs_free_space', {rel}),
    appCacheStats: () => invoke('app_cache_stats'),
    appCacheClear: (keepMusicId = null) =>
        invoke('app_cache_clear', {keepMusicId: keepMusicId || null}),
    stockQuotes: (codes) => invoke('stock_quotes', {codes}),
    encrypt: (plain, password) => invoke('crypto_encrypt', {plain, password}),
    decrypt: (stored, password) => invoke('crypto_decrypt', {stored, password}),
    checkUpdate: () => invoke('check_update'),
    setUpdateSource: (source) => invoke('set_update_source', {source}),
    clearUpdateCache: () => invoke('clear_update_cache'),
    downloadAndroidUpdate: (url, expectedSize, version, sha256Url, sha256) =>
        invoke('download_android_update', {
            url,
            expectedSize: expectedSize || null,
            version: version || null,
            sha256Url: sha256Url || null,
            sha256: sha256 || null,
        }),
    downloadDesktopUpdate: () => invoke('download_desktop_update'),
    cancelUpdateDownload: () => invoke('cancel_update_download'),
    androidUpdateIsForeground: () => invoke('android_update_is_foreground'),
    dismissUpdateNotification: () => invoke('dismiss_update_notification'),
    restartApp: () => invoke('restart_app'),
};

export function errorText(err) {
    if (err == null) return '未知错误';
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message || String(err);
    if (typeof err === 'object' && err.message) return String(err.message);
    return String(err);
}

export function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || '');
            const comma = result.indexOf(',');
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
        reader.readAsDataURL(blob);
    });
}
