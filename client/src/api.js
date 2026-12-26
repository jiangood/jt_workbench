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
    bookRemoveCache: (id) => invoke('book_remove_cache', {id}),
    bookSetFinished: (path, finished) => invoke('book_set_finished', {path, finished}),
    bookAudioManifest: (path, version) => invoke('book_audio_manifest', {path, version: version || null}),
    bookAudioChapter: (filename, audio, sha256 = '') => invoke('book_audio_chapter', {filename, audio, sha256}),
    mossConfigGet: () => invoke('moss_config_get'),
    mossConfigSave: (payload) => invoke('moss_config_save', {payload}),
    mossStatus: () => invoke('moss_status'),
    mossTaskStatus: () => invoke('moss_task_status'),
    mossInstallRuntime: () => invoke('moss_install_runtime'),
    mossStartGenerate: (payload) => invoke('moss_start_generate', {payload}),
    mossCancel: () => invoke('moss_cancel'),
    taskManagerList: () => invoke('task_manager_list'),
    taskManagerCreate: (input) => invoke('task_manager_create', {input}),
    taskManagerContinue: (id) => invoke('task_manager_continue', {id}),
    taskManagerCancel: (id) => invoke('task_manager_cancel', {id}),
    taskManagerRemove: (id) => invoke('task_manager_remove', {id}),
    taskManagerClear: () => invoke('task_manager_clear'),
    musicList: () => invoke('music_list'),
    musicCacheFile: (id, path, version, format, keepIds = []) =>
        invoke('music_cache_file', {id, path, version, format, keepIds}),
    musicAutoCacheStart: (tracks, currentId = null) =>
        invoke('music_auto_cache_start', {tracks, currentId: currentId || null}),
    musicAutoCacheCancel: () => invoke('music_auto_cache_cancel'),
    backgroundTaskStart: (kind, title, message = '', percent = null, cancellable = true) =>
        invoke('background_task_start', {kind, title, message, percent, cancellable}),
    backgroundTaskProgress: (id, percent = null, message = '') =>
        invoke('background_task_progress', {id, percent, message}),
    backgroundTaskFinish: (id, success = true, message = '') =>
        invoke('background_task_finish', {id, success, message}),
    musicCacheStats: () => invoke('music_cache_stats'),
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
    ttsStart: (chunks, title, rate, volume, bookTitle = '', voice = '', paragraphEnds = []) =>
        invoke('tts_start', {chunks, title, rate, volume, bookTitle, voice, paragraphEnds}),
    ttsCloudStart: (payload) => invoke('tts_cloud_start', payload),
    ttsAppend: (chunks, title, bookTitle = '', paragraphEnds = []) =>
        invoke('tts_append', {chunks, title, bookTitle, paragraphEnds}),
    ttsCloudAppend: (payload) => invoke('tts_cloud_append', payload),
    ttsPause: () => invoke('tts_pause'),
    ttsResume: () => invoke('tts_resume'),
    ttsStop: () => invoke('tts_stop'),
    ttsPrev: () => invoke('tts_prev'),
    ttsNext: () => invoke('tts_next'),
    ttsSetRate: (rate) => invoke('tts_set_rate', {rate}),
    ttsSetVolume: (volume) => invoke('tts_set_volume', {volume}),
    ttsSetVoice: (voice) => invoke('tts_set_voice', {voice: String(voice ?? '')}),
    ttsSetSleepTimer: (minutes) => invoke('tts_set_sleep_timer', {minutes}),
    ttsListVoices: () => invoke('tts_list_voices'),
    musicAutoLyrics: (id, overwrite = false) =>
        invoke('music_auto_lyrics', {id: id || null, overwrite: !!overwrite}),
    musicAutoMetadata: (id, overwrite = false, writeLyrics = true) =>
        invoke('music_auto_metadata', {id: id || null, overwrite: !!overwrite, writeLyrics: !!writeLyrics}),
    musicPreviewFixName: (id, path, version, format) =>
        invoke('music_preview_fix_name', {id, path, version, format}),
    musicAiFixAll: () => invoke('music_ai_fix_all'),
    musicApplyFix: (id, path, version, format, title, artist, album) =>
        invoke('music_apply_fix', {id, path, version, format, title, artist, album}),
    aiConfigGet: () => invoke('ai_config_get'),
    aiConfigSave: (payload) => invoke('ai_config_save', {payload}),
    bookAiAsk: (payload) => invoke('book_ai_ask', {payload}),
    readerSelectionSuppressNativeMenu: (enabled) =>
        invoke('reader_selection_suppress_native_menu', {enabled: !!enabled}),
    musicOnlineSearch: (keyword, source = '', title = '', artist = '') =>
        invoke('music_online_search', {
            keyword,
            source: source || null,
            title: title || null,
            artist: artist || null,
        }),
    musicOnlineDownload: ({source, onlineId, title, artist, album, quality, folder, duration}) =>
        invoke('music_online_download', {
            source,
            onlineId,
            title,
            artist: artist || null,
            album: album || null,
            quality: quality || null,
            folder: folder || null,
            duration: Number(duration) > 0 ? Number(duration) : null,
        }),
    musicOnlineReplace: ({
        trackId, path, version, format, source, onlineId, title, artist, album, quality, duration,
    }) =>
        invoke('music_online_replace', {
            trackId,
            path,
            version,
            format: format || null,
            source,
            onlineId,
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
    zsxqSaveConfig: (cookie) => invoke('zsxq_save_config', {cookie}),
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
    appCacheStats: () => invoke('app_cache_stats'),
    appCacheClear: (keepMusicId = null) =>
        invoke('app_cache_clear', {keepMusicId: keepMusicId || null}),
    stockQuotes: (codes) => invoke('stock_quotes', {codes}),
    encrypt: (plain, password) => invoke('crypto_encrypt', {plain, password}),
    decrypt: (stored, password) => invoke('crypto_decrypt', {stored, password}),
    checkUpdate: () => invoke('check_update'),
    clearUpdateCache: () => invoke('clear_update_cache'),
    downloadAndroidUpdate: (url, expectedSize, version, sha256Url) =>
        invoke('download_android_update', {
            url,
            expectedSize: expectedSize || null,
            version: version || null,
            sha256Url: sha256Url || null,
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
