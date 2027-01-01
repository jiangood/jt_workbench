import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import Link from '@mui/material/Link';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import MusicNoteOutlinedIcon from '@mui/icons-material/MusicNoteOutlined';
import SearchIcon from '@mui/icons-material/Search';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {
    MUSIC_DIR,
    MUSIC_LIST_CACHE,
    applyLocalCacheStatus,
    folderViewData,
    extensionOf,
    formatDurationSeconds,
    formatSupportInfo,
    normalizeFolderPath,
    orderedTracksForFolderView,
    qualitySummary,
    qualityTierLabel,
    sortTracksByName,
    trackAudioQuality,
    trackCacheInfo,
    trackSubtitle,
} from '../music.js';
import {
    PLAY_MODES,
    clearAutoCacheQueue,
    markCachesRemoved,
    playModeLabel,
    playShuffled,
    playTrack,
    removeTrackCache,
    resolvePlayMode,
    setPlayMode,
    togglePlayPause,
    updateTrackInfo,
    useMusicSelector,
} from '../musicPlayer.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';
import MusicArtwork from '../components/MusicArtwork.jsx';
import MusicIcon from '../components/MusicIcons.jsx';
import OnlineMusicModal from '../components/OnlineMusicModal.jsx';
import {
    addTracksToPlaylist,
    createPlaylist,
    deletePlaylist,
    loadMusicPlaylists,
    movePlaylistTrack,
    removeTrackFromAllPlaylists,
    removeTrackFromPlaylist,
    renamePlaylist,
    replaceTrackIdInPlaylists,
    setMusicPlaylistsAuthorized,
    useMusicPlaylistsFile,
    useMusicPlaylistsSyncError,
} from '../musicPlaylists.js';
import MusicHeartPanel from '../components/MusicHeartPanel.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {
    musicShortcutId,
    musicShortcutOf,
    toggleHomeShortcut,
    useHomeShortcutsFile,
} from '../homeShortcuts.js';

const MUSIC_TABS = [
    {key: 'songs', label: '歌曲', icon: 'songs'},
    {key: 'folders', label: '文件夹', icon: 'folder'},
    {key: 'playlists', label: '歌单', icon: 'queue'},
    {key: 'heart', label: '心动', icon: 'heart'},
];

function playModeIcon(mode) {
    if (mode === 'shuffle') return 'shuffle';
    if (mode === 'order') return 'order';
    return 'repeat';
}

function TagEditorModal({editor, onClose, onChange, onSave}) {
    const loading = !!editor?.loading;
    const saving = !!editor?.saving;
    const readError = editor?.readError || '';
    const canSave = !!editor && !loading && !saving && !readError;
    const track = editor?.track;
    const fileLabel = track ? `${MUSIC_DIR}/${track.folder ? `${track.folder}/` : ''}${track.filename || ''}` : '';
    return (
        <Modal
            open={!!editor}
            title="编辑音频标签"
            width={500}
            onClose={saving ? undefined : onClose}
            footer={(
                <>
                    <IconButton color="inherit" onClick={onClose} disabled={saving} aria-label="取消" title="取消">
                        <MusicIcon name="close" size={20}/>
                    </IconButton>
                    <IconButton
                        className="music-icon-action is-primary"
                        onClick={onSave}
                        disabled={!canSave}
                        aria-label={loading ? '读取中…' : saving ? '保存中…' : '保存'}
                        title={loading ? '读取中…' : saving ? '保存中…' : '保存'}
                    >
                        {loading || saving
                            ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                            : <MusicIcon name="check" size={20}/>}
                    </IconButton>
                </>
            )}
        >
            {editor ? (
                <div className="music-tag-form">
                    <p className="field-hint">
                        将直接修改百度网盘中的音频文件标签并覆盖原文件：<code>{fileLabel}</code>
                    </p>
                    {loading ? (
                        <div className="list-state">
                            <CircularProgress size={22} aria-hidden="true"/>
                            <span>正在读取文件标签…</span>
                        </div>
                    ) : null}
                    {readError ? <div className="banner error" role="alert">{readError}</div> : null}
                    {editor.error ? <div className="banner error" role="alert">{editor.error}</div> : null}
                    {!loading && !readError ? (
                        <div className="music-tag-form">
                            <TextField
                                className="jt-input"
                                label="歌名"
                                variant="outlined"
                                fullWidth
                                value={editor.title ?? ''}
                                onChange={(event) => onChange('title', event.target.value || '')}
                                placeholder="请输入歌名"
                                slotProps={{htmlInput: {maxLength: 256}}}
                                disabled={saving}
                            />
                            <div className="form-grid music-tag-grid">
                                <TextField
                                    className="jt-input"
                                    label="歌手"
                                    variant="outlined"
                                    fullWidth
                                    value={editor.artist ?? ''}
                                    onChange={(event) => onChange('artist', event.target.value || '')}
                                    placeholder="可留空"
                                    slotProps={{htmlInput: {maxLength: 256}}}
                                    disabled={saving}
                                />
                                <TextField
                                    className="jt-input"
                                    label="专辑"
                                    variant="outlined"
                                    fullWidth
                                    value={editor.album ?? ''}
                                    onChange={(event) => onChange('album', event.target.value || '')}
                                    placeholder="可留空"
                                    slotProps={{htmlInput: {maxLength: 256}}}
                                    disabled={saving}
                                />
                            </div>
                        </div>
                    ) : null}
                    {!readError ? (
                        <p className="field-hint music-tag-hint">
                            标签会写入音频文件本身，支持 MP3、FLAC、WAV、M4A、AAC、OGG、OPUS、AIFF、APE；留空歌手或专辑将清除对应标签。
                        </p>
                    ) : null}
                </div>
            ) : null}
        </Modal>
    );
}

function PlaylistPickerModal({track, playlists, trackById, onClose, onAdd, onCreate}) {
    const trackLabel = track ? `《${track.title || '未命名音乐'}》` : '';
    return (
        <Modal
            open={!!track}
            title={`${trackLabel}添加到歌单`}
            width={460}
            onClose={onClose}
            footer={(
                <>
                    <Button color="inherit" onClick={onClose}>取消</Button>
                    <Button variant="contained" onClick={onCreate}>新建歌单</Button>
                </>
            )}
        >
            {!playlists.length ? (
                <div className="music-playlist-picker-empty">
                    <MusicIcon name="queue" size={34}/>
                    <div className="list-state-title">还没有歌单</div>
                    <div className="muted small">新建一个歌单后即可把歌曲加入其中</div>
                </div>
            ) : (
                <List disablePadding className="music-playlist-picker">
                    {playlists.map((playlist) => {
                        const contains = !!track && playlist.trackIds.includes(track.id);
                        const count = playlist.trackIds.filter((id) => trackById.has(id)).length;
                        return (
                            <ListItemButton
                                key={playlist.id}
                                className="music-playlist-picker-item"
                                onClick={() => onAdd(playlist.id)}
                            >
                                <span className="music-folder-icon-wrap music-playlist-icon">
                                    <MusicIcon name="queue" size={20}/>
                                </span>
                                <ListItemText
                                    primary={<span className="music-folder-name">{playlist.name}</span>}
                                    secondary={<span className="music-folder-count">{count} 首{contains ? ' · 已在歌单中' : ''}</span>}
                                />
                                {contains ? <MusicIcon name="check" size={18} className="music-playlist-check"/> : null}
                            </ListItemButton>
                        );
                    })}
                </List>
            )}
        </Modal>
    );
}

export default function MusicPage({status, openTarget, onOpenTargetConsumed}) {
    const [tracks, setTracks] = useState([]);
    const shortcutsFile = useHomeShortcutsFile();
    const handledOpenNonceRef = useRef(0);
    const [loading, setLoading] = useState(false);
    const [loadedOnce, setLoadedOnce] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [messageKind, setMessageKind] = useState('info');
    const [keyword, setKeyword] = useState('');
    const [viewTab, setViewTab] = useState('songs');
    const [onlineSearch, setOnlineSearch] = useState({query: '', nonce: 0});
    const onlineTimerRef = useRef(null);
    const searchInputRef = useRef(null);
    const headerMenuBtnRef = useRef(null);
    const modeBtnRef = useRef(null);
    const rowMenuAnchorRef = useRef(null);
    const [folderPath, setFolderPath] = useState('');
    const [menuTrackId, setMenuTrackId] = useState('');
    const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
    const [modeMenuOpen, setModeMenuOpen] = useState(false);
    const [cacheStats, setCacheStats] = useState({audioBytes: 0, audioCount: 0, lyricCount: 0});
    const [confirm, setConfirm] = useState(null);
    const [tagEditor, setTagEditor] = useState(null);
    const [renameTrack, setRenameTrack] = useState(null);
    const [renaming, setRenaming] = useState(false);
    const [selectedPlaylistId, setSelectedPlaylistId] = useState('');
    const [playlistPrompt, setPlaylistPrompt] = useState(null);
    const [playlistPickerTrack, setPlaylistPickerTrack] = useState(null);
    const messageTimerRef = useRef(null);
    const playlistsFile = useMusicPlaylistsFile();
    const playlists = playlistsFile.playlists || [];
    const playlistSyncError = useMusicPlaylistsSyncError();

    const currentTrack = useMusicSelector((value) => value.currentTrack);
    const playMode = useMusicSelector((value) => resolvePlayMode(value));
    const isPlaying = useMusicSelector((value) => value.isPlaying);
    const isPreparing = useMusicSelector((value) => value.isPreparing);
    const isBuffering = useMusicSelector((value) => value.isBuffering);
    const playerError = useMusicSelector((value) => value.playerError);
    const downloadProgress = useMusicSelector((value) => value.downloadProgress);
    const cacheInfo = useMusicSelector((value) => value.cacheInfo);

    useEffect(() => () => {
        if (messageTimerRef.current) window.clearTimeout(messageTimerRef.current);
        if (onlineTimerRef.current) window.clearTimeout(onlineTimerRef.current);
    }, []);

    const showMessage = useCallback((text, kind = 'info') => {
        if (messageTimerRef.current) {
            window.clearTimeout(messageTimerRef.current);
            messageTimerRef.current = null;
        }
        setMessage(text);
        setMessageKind(kind);
        if (text) {
            messageTimerRef.current = window.setTimeout(() => {
                setMessage('');
                messageTimerRef.current = null;
            }, 7000);
        }
    }, []);

    const refreshCacheStats = useCallback(async () => {
        if (!status?.authorized) return;
        try {
            const stats = await api.musicCacheStats();
            setCacheStats({
                audioBytes: Number(stats?.audioBytes) || 0,
                audioCount: Number(stats?.audioCount) || 0,
                lyricCount: Number(stats?.lyricCount) || 0,
            });
        } catch {
            /* 统计失败不影响曲库浏览 */
        }
    }, [status?.authorized]);

    const load = useCallback(async (forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        void refreshCacheStats();
        let cachedTracks = null;
        let hasCachedList = false;
        const cachedList = await api.cacheGet(MUSIC_LIST_CACHE).catch(() => null);
        if (cachedList) {
            try {
                const parsed = JSON.parse(cachedList);
                if (Array.isArray(parsed)) {
                    const statusMap = await api.musicCacheStatus().catch(() => null);
                    const synced = statusMap ? applyLocalCacheStatus(parsed, statusMap) : parsed;
                    cachedTracks = synced;
                    hasCachedList = true;
                    setTracks(synced);
                    if (statusMap) {
                        api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(synced)).catch(() => {});
                    }
                }
            } catch {
                /* 忽略损坏的曲库缓存 */
            }
        }
        if (!forceRemote && hasCachedList) {
            setOffline(false);
            setLoadedOnce(true);
            return cachedTracks;
        }
        if (forceRemote) void loadMusicPlaylists(true);
        setLoading(true);
        try {
            const listed = await api.musicList();
            const raw = Array.isArray(listed) ? listed : [];
            setTracks(raw);
            await api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(raw)).catch(() => {});
            setOffline(false);
            setError('');
            return raw;
        } catch (err) {
            if (hasCachedList) {
                setTracks(cachedTracks);
                setOffline(true);
                setError(`无法访问百度网盘，已加载本地同步盘曲库：${errorText(err)}`);
                return cachedTracks;
            }
            setTracks([]);
            setError(errorText(err));
            return null;
        } finally {
            setLoading(false);
            setLoadedOnce(true);
        }
    }, [status?.authorized, refreshCacheStats]);

    useEffect(() => {
        setMusicPlaylistsAuthorized(!!status?.authorized);
        if (status?.authorized) {
            load();
        } else {
            setTracks([]);
            setLoadedOnce(false);
            setError('');
            setOffline(false);
            setFolderPath('');
            setViewTab('songs');
            setKeyword('');
            setOnlineSearch({query: '', nonce: 0});
            setMenuTrackId('');
            setHeaderMenuOpen(false);
            setModeMenuOpen(false);
            setSelectedPlaylistId('');
            setPlaylistPrompt(null);
            setPlaylistPickerTrack(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const mergedTracks = useMemo(
        () => (tracks || []).map((track) => {
            const override = cacheInfo?.[track.id];
            return override ? {...track, ...override} : track;
        }),
        [tracks, cacheInfo],
    );

    // 响应首页快捷方式：播放指定歌曲
    useEffect(() => {
        if (!openTarget || openTarget.kind !== 'music' || !status?.authorized) return;
        if (openTarget.nonce === handledOpenNonceRef.current) return;
        const targetId = openTarget.trackId;
        const found = mergedTracks.find((track) => track.id === targetId);
        if (!found && !loadedOnce) return;
        handledOpenNonceRef.current = openTarget.nonce;
        onOpenTargetConsumed?.(openTarget.nonce);
        const track = found || openTarget.track;
        if (!track?.id) {
            showMessage('未找到快捷方式对应的歌曲', 'error');
            return;
        }
        if (currentTrack?.id === track.id && !playerError) {
            togglePlayPause();
            return;
        }
        playTrack(track, found ? mergedTracks : [track]);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [openTarget?.nonce, mergedTracks, loadedOnce, status?.authorized]);

    const searching = !!keyword.trim();
    const clearSearch = useCallback(() => {
        setKeyword('');
        searchInputRef.current?.focus?.();
    }, []);

    const triggerOnlineSearch = useCallback(() => {
        const query = keyword.trim();
        if (!query) return;
        if (onlineTimerRef.current) {
            window.clearTimeout(onlineTimerRef.current);
            onlineTimerRef.current = null;
        }
        setMenuTrackId('');
        if (viewTab !== 'songs') setViewTab('songs');
        setOnlineSearch((previous) => ({query, nonce: previous.nonce + 1}));
    }, [keyword, viewTab]);

    useEffect(() => {
        if (onlineTimerRef.current) {
            window.clearTimeout(onlineTimerRef.current);
            onlineTimerRef.current = null;
        }
        const query = keyword.trim();
        if (viewTab !== 'songs' || !query) {
            setOnlineSearch((previous) => (previous.query ? {query: '', nonce: previous.nonce} : previous));
            return undefined;
        }
        const isLink = /^https?:\/\/|music\.163\.com|163cn\.tv|y\.qq\.com/i.test(query);
        const delay = isLink ? 0 : 550;
        onlineTimerRef.current = window.setTimeout(() => {
            onlineTimerRef.current = null;
            setOnlineSearch((previous) => (
                previous.query === query
                    ? previous
                    : {query, nonce: previous.nonce + 1}
            ));
        }, delay);
        return () => {
            if (onlineTimerRef.current) {
                window.clearTimeout(onlineTimerRef.current);
                onlineTimerRef.current = null;
            }
        };
    }, [keyword, viewTab]);

    const sortedAllTracks = useMemo(() => sortTracksByName(mergedTracks), [mergedTracks]);

    const trackById = useMemo(
        () => new Map(mergedTracks.map((track) => [track.id, track])),
        [mergedTracks],
    );

    const selectedPlaylist = useMemo(
        () => (viewTab === 'playlists' && selectedPlaylistId
            ? playlists.find((playlist) => playlist.id === selectedPlaylistId) || null
            : null),
        [viewTab, selectedPlaylistId, playlists],
    );

    const playlistTracks = useMemo(() => {
        if (!selectedPlaylist) return [];
        return selectedPlaylist.trackIds
            .map((trackId) => trackById.get(trackId))
            .filter(Boolean);
    }, [selectedPlaylist, trackById]);

    const playlistKeyword = keyword.trim().toLowerCase();
    const visiblePlaylists = useMemo(() => {
        if (viewTab !== 'playlists' || selectedPlaylist) return playlists;
        if (!playlistKeyword) return playlists;
        return playlists.filter((playlist) => playlist.name.toLowerCase().includes(playlistKeyword));
    }, [viewTab, selectedPlaylist, playlists, playlistKeyword]);

    const playlistSearchTracks = useMemo(() => {
        if (viewTab !== 'playlists' || !selectedPlaylist || !playlistKeyword) return null;
        return playlistTracks.filter((track) => {
            const haystack = `${track.title || ''} ${track.artist || ''} ${track.album || ''} ${track.filename || ''} ${track.folder || ''}`.toLowerCase();
            return haystack.includes(playlistKeyword);
        });
    }, [viewTab, selectedPlaylist, playlistKeyword, playlistTracks]);

    const searchTracks = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        if (!kw || viewTab === 'playlists' || viewTab === 'heart') return null;
        return sortTracksByName(mergedTracks.filter((track) => {
            const haystack = `${track.title || ''} ${track.artist || ''} ${track.album || ''} ${track.filename || ''} ${track.folder || ''}`.toLowerCase();
            return haystack.includes(kw);
        }));
    }, [mergedTracks, keyword, viewTab]);

    const folderView = useMemo(
        () => folderViewData(mergedTracks, folderPath),
        [mergedTracks, folderPath],
    );

    const playableTracks = useMemo(() => {
        if (viewTab === 'playlists') {
            if (!selectedPlaylist) return [];
            return playlistSearchTracks || playlistTracks;
        }
        if (searchTracks) return searchTracks;
        if (viewTab === 'heart') return [];
        if (viewTab === 'folders') return folderView.songs;
        return sortedAllTracks;
    }, [searchTracks, viewTab, folderView, sortedAllTracks, selectedPlaylist, playlistSearchTracks, playlistTracks]);

    useEffect(() => {
        if (!folderPath) return;
        const current = normalizeFolderPath(folderPath);
        const prefix = `${current}/`;
        const exists = mergedTracks.some((track) => {
            const folder = normalizeFolderPath(track.folder);
            return folder === current || folder.startsWith(prefix);
        });
        if (!exists && mergedTracks.length > 0) {
            const slash = current.lastIndexOf('/');
            setFolderPath(slash > 0 ? current.slice(0, slash) : '');
        }
    }, [mergedTracks, folderPath]);

    const listEntries = useMemo(() => {
        if (searchTracks) return searchTracks.map((track) => ({type: 'track', track}));
        const entries = folderView.folders.map((folder) => ({type: 'folder', folder}));
        for (const track of folderView.songs) entries.push({type: 'track', track});
        return entries;
    }, [searchTracks, folderView]);

    const handleRowClick = (track) => {
        setMenuTrackId('');
        if (currentTrack?.id === track.id && !playerError) {
            togglePlayPause();
            return;
        }
        playTrack(track, playableTracks);
    };

    const currentInView = !!currentTrack && playableTracks.some((track) => track.id === currentTrack.id);
    const playAllLabel = currentInView
        ? (isPlaying ? '暂停播放' : '继续播放')
        : '播放全部';

    const handlePlayAll = () => {
        setMenuTrackId('');
        if (!playableTracks.length) return;
        if (currentInView) {
            togglePlayPause();
            return;
        }
        if (playMode === 'shuffle') {
            playShuffled(playableTracks);
            return;
        }
        playTrack(playableTracks[0], playableTracks);
    };

    const handleSelectPlayMode = (mode) => {
        setModeMenuOpen(false);
        setMenuTrackId('');
        setPlayMode(mode);
    };

    const switchTab = (nextTab) => {
        setMenuTrackId('');
        setKeyword('');
        setOnlineSearch((previous) => ({query: '', nonce: previous.nonce}));
        setViewTab(nextTab);
        if (nextTab === 'folders') setFolderPath('');
        if (nextTab !== 'playlists') setSelectedPlaylistId('');
    };

    const openPlaylist = (playlistId) => {
        setMenuTrackId('');
        setKeyword('');
        setSelectedPlaylistId(playlistId);
    };

    const askDeletePlaylist = (playlist) => {
        setMenuTrackId('');
        setConfirm({
            title: '删除歌单',
            message: `确定删除歌单「${playlist.name}」吗？只会删除歌单，不会删除网盘中的音乐文件。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                deletePlaylist(playlist.id);
                if (selectedPlaylistId === playlist.id) setSelectedPlaylistId('');
                setConfirm(null);
                showMessage(`已删除歌单「${playlist.name}」`);
            },
        });
    };

    const handleAddTrackToPlaylist = (track, playlistId) => {
        const playlist = playlists.find((item) => item.id === playlistId);
        setPlaylistPickerTrack(null);
        if (!playlist || !track) return;
        try {
            const added = addTracksToPlaylist(playlistId, [track.id]);
            showMessage(
                added
                    ? `已将《${track.title || '未命名音乐'}》添加到「${playlist.name}」`
                    : `《${track.title || '未命名音乐'}》已在「${playlist.name}」中`,
            );
        } catch (err) {
            showMessage(`添加失败：${errorText(err)}`, 'error');
        }
    };

    const openFolder = (path) => {
        setMenuTrackId('');
        setFolderPath(path);
    };

    const handleTabKeyDown = (event) => {
        const index = MUSIC_TABS.findIndex((tab) => tab.key === viewTab);
        if (index < 0) return;
        let next = null;
        if (event.key === 'ArrowRight') next = (index + 1) % MUSIC_TABS.length;
        else if (event.key === 'ArrowLeft') next = (index - 1 + MUSIC_TABS.length) % MUSIC_TABS.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = MUSIC_TABS.length - 1;
        else return;
        event.preventDefault();
        const nextKey = MUSIC_TABS[next].key;
        switchTab(nextKey);
        const buttons = event.currentTarget.parentElement?.querySelectorAll('[role="tab"]');
        buttons?.[next]?.focus();
    };

    const goParentFolder = () => {
        const current = normalizeFolderPath(folderPath);
        const slash = current.lastIndexOf('/');
        setFolderPath(slash > 0 ? current.slice(0, slash) : '');
    };

    const openTagEditor = async (track) => {
        setMenuTrackId('');
        setTagEditor({
            track,
            title: track.title || '',
            artist: track.artist || '',
            album: track.album || '',
            loading: true,
            saving: false,
            readError: '',
            error: '',
        });
        try {
            const result = await api.musicGetTags(
                track.id,
                track.path || track.remotePath,
                track.version,
                track.format,
            );
            setTagEditor((previous) => {
                if (!previous || previous.track.id !== track.id) return previous;
                return {
                    ...previous,
                    title: result?.title || track.title || '',
                    artist: result?.artist || '',
                    album: result?.album || '',
                    loading: false,
                    readError: '',
                };
            });
        } catch (err) {
            setTagEditor((previous) => {
                if (!previous || previous.track.id !== track.id) return previous;
                return {
                    ...previous,
                    loading: false,
                    readError: `读取音频标签失败：${errorText(err)}`,
                };
            });
        }
    };

    const changeTagEditor = (field, value) => {
        setTagEditor((previous) => (previous ? {...previous, [field]: value, error: ''} : previous));
    };

    const saveTagEditor = async () => {
        if (!tagEditor || tagEditor.loading || tagEditor.saving || tagEditor.readError) return;
        const title = String(tagEditor.title || '').trim();
        if (!title) {
            setTagEditor((previous) => (previous ? {...previous, error: '请填写歌名'} : previous));
            return;
        }
        const track = tagEditor.track;
        const artist = String(tagEditor.artist || '').trim();
        const album = String(tagEditor.album || '').trim();
        setTagEditor((previous) => (previous ? {...previous, saving: true, error: ''} : previous));
        try {
            const result = await api.musicUpdateTags(
                track.id,
                track.path || track.remotePath,
                track.version,
                track.format,
                title,
                artist,
                album,
            );
            const updatedTrack = {
                ...track,
                title: result?.title || title,
                artist: result?.artist || null,
                album: result?.album || null,
                duration: result?.duration ?? track.duration,
                version: result?.version || track.version,
                hasTags: result?.hasTags ?? true,
                cachedSize: result?.cachedSize ?? track.cachedSize,
                cachedVersion: result?.cachedVersion ?? null,
                cachedAt: result?.cachedAt ?? null,
                cacheStale: !!result?.cacheStale,
                cachedFilename: result?.cachedFilename ?? null,
                cachedFormat: result?.cachedFormat ?? track.cachedFormat,
                lyricCached: result?.lyricCached ?? track.lyricCached,
                lyricCachedVersion: result?.lyricCachedVersion ?? track.lyricCachedVersion,
            };
            updateTrackInfo(updatedTrack);
            setTagEditor(null);
            const nextTracks = tracks.map((item) => (
                item.id === updatedTrack.id ? {...item, ...updatedTrack} : item
            ));
            setTracks(nextTracks);
            api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(nextTracks)).catch(() => {});
            void refreshCacheStats();
            showMessage(`已更新《${updatedTrack.title || '未命名音乐'}》的音频标签`);
            await load(true);
        } catch (err) {
            setTagEditor((previous) => (
                previous ? {...previous, saving: false, error: errorText(err)} : previous
            ));
        }
    };

    const openRenameTrack = (track) => {
        setMenuTrackId('');
        setRenameTrack(track);
    };

    const renameRemoteTrackFiles = async (track, name) => {
        const oldName = String(track.filename || '').trim();
        const dot = name.lastIndexOf('.');
        const audioPath = track.path || track.remotePath;
        if (!audioPath) throw new Error('音频路径无效');
        await api.rename(audioPath, name);
        let lrcWarning = '';
        if (track.lrcPath && track.lrcFilename) {
            const oldLrcName = String(track.lrcFilename || '').trim();
            const lrcDot = oldLrcName.lastIndexOf('.');
            const lrcExt = lrcDot > 0 ? oldLrcName.slice(lrcDot) : '.lrc';
            const oldStem = oldName.slice(0, oldName.lastIndexOf('.'));
            const newStem = name.slice(0, dot);
            const newLrcName = `${newStem}${lrcExt}`;
            if (oldLrcName && oldStem && newLrcName !== oldLrcName) {
                try {
                    await api.rename(track.lrcPath, newLrcName);
                } catch (err) {
                    lrcWarning = `，歌词重命名失败：${errorText(err)}`;
                }
            }
        }
        if (currentTrack?.id === track.id) {
            try {
                await removeTrackCache(track);
            } catch {
                /* 旧本地文件清理失败不影响云端重命名 */
            }
        } else {
            try {
                await api.musicRemoveCache(track.id);
            } catch {
                /* 旧本地文件清理失败不影响云端重命名 */
            }
        }
        return lrcWarning;
    };

    const saveRenameTrack = async (rawName) => {
        const track = renameTrack;
        if (!track) return;
        const name = String(rawName || '').trim();
        const oldName = String(track.filename || '').trim();
        if (!name) throw new Error('请输入文件名');
        if (name === oldName) {
            setRenameTrack(null);
            return;
        }
        const oldExt = extensionOf(oldName || track.format);
        const dot = name.lastIndexOf('.');
        if (dot <= 0 || dot >= name.length - 1) {
            throw new Error(`请保留 .${oldExt} 扩展名`);
        }
        const newExt = name.slice(dot + 1).toLowerCase();
        if (newExt !== oldExt) {
            throw new Error(`不能修改扩展名，请保留 .${oldExt}`);
        }
        setRenaming(true);
        try {
            const oldId = track.id;
            const oldFolder = track.folder || '';
            const lrcWarning = await renameRemoteTrackFiles(track, name);
            setRenameTrack(null);
            showMessage(`已重命名为 ${name}${lrcWarning}`, lrcWarning ? 'warn' : 'info');
            const listed = await load(true);
            if (Array.isArray(listed)) {
                const renamed = listed.find((item) => (item.folder || '') === oldFolder && item.filename === name);
                if (renamed?.id && renamed.id !== oldId) {
                    replaceTrackIdInPlaylists(oldId, renamed.id);
                }
            }
        } finally {
            setRenaming(false);
        }
    };

    const handleOnlineDownloaded = async (result, song) => {
        const label = result?.title || song?.title || '未命名音乐';
        const detail = result?.quality ? `（${result.quality}）` : '';
        showMessage(`已下载《${label}》到 ${result?.path || MUSIC_DIR}${detail}`);
        await load(true);
        void refreshCacheStats();
    };

    const askRemoveCache = (track) => {
        setMenuTrackId('');
        setConfirm({
            title: '删除本地文件',
            message: `确定删除《${track.title || '未命名音乐'}》的本地同步文件吗？删除后仍可在线播放。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await removeTrackCache(track);
                void refreshCacheStats();
                setConfirm(null);
                showMessage(`已删除《${track.title || '未命名音乐'}》的本地文件`);
            },
        });
    };

    const askDeleteTrack = (track) => {
        setMenuTrackId('');
        const paths = [track.path || track.remotePath, track.lrcPath]
            .filter(Boolean);
        setConfirm({
            title: '删除音乐',
            message: `确定删除《${track.title || '未命名音乐'}》吗？将同时删除百度网盘中的音频文件${track.hasLrc ? '、歌词' : ''}以及本地同步文件，删除后不可恢复。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await api.remove(paths);
                try {
                    await removeTrackCache(track);
                } catch {
                    /* 本地文件清理失败不影响云端删除 */
                }
                const remaining = tracks.filter((item) => item.id !== track.id);
                setTracks(remaining);
                api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(remaining)).catch(() => {});
                removeTrackFromAllPlaylists(track.id);
                clearAutoCacheQueue();
                setConfirm(null);
                void refreshCacheStats();
                showMessage(`已删除《${track.title || '未命名音乐'}》`);
            },
        });
    };

    const askClearCache = () => {
        setHeaderMenuOpen(false);
        const keepId = currentTrack?.id || null;
        const keepLabel = currentTrack?.title ? `《${currentTrack.title}》` : '';
        setConfirm({
            title: '清理本地音乐文件',
            message: `将删除本地同步盘中的音乐与歌词${formatBytes(cacheStats.audioBytes) !== '0 B' ? `（约 ${formatBytes(cacheStats.audioBytes)}）` : ''}${keepId ? `，保留正在播放的${keepLabel || '曲目'}` : ''}。删除后仍可在线播放。`,
            confirmText: '清理',
            danger: true,
            action: async () => {
                const result = await api.musicCacheClear(keepId);
                clearAutoCacheQueue();
                const clearedIds = mergedTracks
                    .filter((track) => track.id !== keepId)
                    .map((track) => track.id);
                markCachesRemoved(clearedIds);
                setTracks((previous) => previous.map((track) => (
                    track.id === keepId
                        ? track
                        : {
                            ...track,
                            cachedSize: 0,
                            cachedVersion: null,
                            cachedAt: null,
                            cacheStale: false,
                            cachedFilename: null,
                            cachedFormat: track.format || null,
                            lyricCached: false,
                            lyricCachedVersion: null,
                        }
                )));
                setConfirm(null);
                await refreshCacheStats();
                showMessage(`已清理本地音乐文件，释放 ${formatBytes(Number(result?.removedBytes) || 0)}`);
            },
        });
    };

    useAndroidBack(() => {
        if (modeMenuOpen) {
            setModeMenuOpen(false);
            return true;
        }
        if (headerMenuOpen) {
            setHeaderMenuOpen(false);
            return true;
        }
        if (menuTrackId) {
            setMenuTrackId('');
            return true;
        }
        if (keyword) {
            clearSearch();
            return true;
        }
        if (viewTab === 'playlists' && selectedPlaylistId) {
            setKeyword('');
            setSelectedPlaylistId('');
            return true;
        }
        if (folderPath) {
            goParentFolder();
            return true;
        }
        return false;
    }, {enabled: modeMenuOpen || headerMenuOpen || !!menuTrackId || !!keyword || (viewTab === 'playlists' && !!selectedPlaylistId) || !!folderPath});

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>音乐</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                </div>
            </div>
        );
    }

    const menuTrack = menuTrackId ? (mergedTracks.find((track) => track.id === menuTrackId) || null) : null;
    const menuPlaylistIndex = selectedPlaylist && menuTrack
        ? selectedPlaylist.trackIds.indexOf(menuTrack.id)
        : -1;
    const menuTrackInfo = menuTrack ? trackCacheInfo(menuTrack, cacheInfo) : null;
    const menuCached = Number(menuTrackInfo?.cachedSize || 0) > 0;
    const menuStale = menuCached && !!menuTrackInfo?.cacheStale;
    const menuQualityTitle = menuTrack ? qualitySummary(menuTrack, menuTrackInfo) : '';
    const menuSubHeader = menuTrack ? [
        menuCached
            ? `${menuStale ? '本地已有新版本' : '已保存到本地同步盘'} ${formatBytes(menuTrackInfo.cachedSize)}`
            : '',
        menuQualityTitle,
        menuTrack.hasLrc ? (menuTrackInfo?.lyricCached ? '歌词已在本地' : '歌词未保存') : '',
    ].filter(Boolean).join(' · ') : '';

    let summaryText = '';
    if (viewTab === 'playlists') {
        if (selectedPlaylist) {
            const missing = Math.max(0, selectedPlaylist.trackIds.length - playlistTracks.length);
            if (playlistSearchTracks) summaryText = `找到 ${playlistSearchTracks.length} 首`;
            else summaryText = `${playlistTracks.length} 首${missing ? ` · ${missing} 首已不在曲库` : ''}`;
        } else if (searching) {
            summaryText = `找到 ${visiblePlaylists.length} 个歌单`;
        } else {
            summaryText = `${playlists.length} 个歌单`;
        }
    } else if (searching) {
        summaryText = `找到 ${searchTracks?.length || 0} 首`;
    } else if (viewTab === 'folders' && folderPath) {
        summaryText = `${folderView.folders.length} 个文件夹 · ${folderView.songs.length} 首`;
    }

    const renderTrackRow = (track) => {
        const info = trackCacheInfo(track, cacheInfo);
        const cached = Number(info.cachedSize || 0) > 0;
        const stale = cached && !!info.cacheStale;
        const current = currentTrack?.id === track.id;
        const preparing = current && isPreparing;
        const playing = current && isPlaying && !isPreparing;
        const formatInfo = formatSupportInfo(track.format || track.filename);
        const quality = trackAudioQuality(track, info);
        const qualityTitle = qualitySummary(track, info);
        const qualityTier = String(quality.tier || '').toLowerCase();
        const showQuality = ['hires', 'lossless', 'low'].includes(qualityTier);
        const subtitle = trackSubtitle(track);
        const showSubtitle = subtitle && subtitle !== '未知歌手';
        const menuOpen = menuTrackId === track.id;
        const progressPercent = current && isPreparing
            ? (downloadProgress?.percent ?? 0)
            : null;
        const statusText = preparing
            ? `保存中${progressPercent != null ? ` ${progressPercent}%` : ''}`
            : current && playerError
                ? '无法播放'
                : current && isBuffering
                    ? '缓冲中'
                    : '';
        return (
            <div
                key={track.id}
                className={`music-row${current ? ' is-current' : ''}`}
            >
                <button
                    type="button"
                    className="music-row-trigger"
                    onClick={() => handleRowClick(track)}
                >
                    <div className="music-row-art">
                        <MusicArtwork track={track} size="row"/>
                        {current ? (
                            <span className={`music-row-playing${playing ? ' is-playing' : ''}`} aria-hidden="true">
                                <i/><i/><i/>
                            </span>
                        ) : null}
                    </div>
                    <div className="music-row-main">
                        <div className="music-row-title-line">
                            <span className="music-row-title" title={track.title || '未命名音乐'}>
                                {track.title || '未命名音乐'}
                            </span>
                            {statusText ? (
                                <span
                                    className={`music-row-state${playerError ? ' is-error' : ''}`}
                                    title={playerError || statusText}
                                >
                                    {statusText}
                                </span>
                            ) : null}
                            {formatInfo.supported === false ? (
                                <Chip
                                    component="span"
                                    size="small"
                                    className="music-pill"
                                    color="warning"
                                    label={`${String(track.format || 'audio').toUpperCase()} !`}
                                    title={formatInfo.hint || undefined}
                                />
                            ) : null}
                        </div>
                        <div className="music-row-sub">
                            {showSubtitle ? (
                                <span className="music-row-sub-text">{subtitle}</span>
                            ) : null}
                            {showQuality ? (
                                <span
                                    className={`music-quality-tag is-${qualityTier}`}
                                    title={`音质：${qualityTitle || qualityTierLabel(quality.tier)}`}
                                    aria-label={`音质：${qualityTierLabel(quality.tier)}`}
                                    role="img"
                                >
                                    <MusicIcon name="quality" size={13}/>
                                </span>
                            ) : null}
                            <span
                                className={`music-row-cache${cached ? (stale ? ' is-stale' : '') : ' is-remote'}`}
                                title={cached
                                    ? (stale ? '本地文件有新版本' : '已保存到本地同步盘，可离线播放')
                                    : '仅云端保存，尚未下载到本地'}
                                aria-label={cached ? (stale ? '本地文件有新版本' : '已下载到本地') : '尚未下载到本地'}
                                role="img"
                            >
                                <MusicIcon name={cached ? 'cache' : 'remote'} size={14}/>
                            </span>
                            {searching && track.folder ? (
                                <span className="music-row-folder" title={`${MUSIC_DIR}/${track.folder}`}>
                                    {track.folder}
                                </span>
                            ) : null}
                        </div>
                    </div>
                    {Number(track.duration) > 0 ? (
                        <span className="music-duration">{formatDurationSeconds(track.duration)}</span>
                    ) : null}
                </button>
                <IconButton
                    size="small"
                    className="jt-more-btn"
                    onClick={(event) => {
                        event.stopPropagation();
                        rowMenuAnchorRef.current = event.currentTarget;
                        setMenuTrackId(menuOpen ? '' : track.id);
                    }}
                    aria-label="歌曲操作"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                >
                    <MoreHorizIcon/>
                </IconButton>
            </div>
        );
    };

    const renderTrackList = (items) => (
        <List disablePadding className="music-list">
            {(items || []).map((track) => renderTrackRow(track))}
        </List>
    );

    const trimmedKeyword = keyword.trim();
    const onlineSection = viewTab === 'songs' && trimmedKeyword ? (
        <section className="music-online-inline" aria-label="在线音乐">
            {onlineSearch.query === trimmedKeyword ? (
                <OnlineMusicModal
                    open
                    embedded
                    hideSearch
                    defaultFolder={folderPath || ''}
                    initialKeyword={onlineSearch.query}
                    searchNonce={onlineSearch.nonce}
                    onDownloaded={handleOnlineDownloaded}
                />
            ) : (
                <div className="online-empty music-online-pending" role="status">
                    <CircularProgress size={15} aria-hidden="true"/>
                    <span>正在搜索在线音乐…</span>
                </div>
            )}
        </section>
    ) : null;

    const renderCurrentTab = () => {
        if (searchTracks) {
            if (viewTab === 'songs') {
                return (
                    <>
                        {searchTracks.length ? (
                            <>
                                <div className="music-search-section-head">
                                    <span className="music-search-section-title">本地曲库</span>
                                    <span className="muted small">{searchTracks.length} 首</span>
                                </div>
                                {renderTrackList(searchTracks)}
                            </>
                        ) : (
                            <div className="list-state list-state-card music-search-local-empty">
                                <SearchIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                                <div className="list-state-title">本地曲库没有匹配的音乐</div>
                                <div className="muted small">正在为你搜索在线音乐</div>
                                <div className="music-empty-actions">
                                    <IconButton
                                        className="music-icon-action is-primary"
                                        onClick={clearSearch}
                                        aria-label="清空搜索"
                                        title="清空搜索"
                                    >
                                        <MusicIcon name="close" size={18}/>
                                    </IconButton>
                                </div>
                            </div>
                        )}
                        {onlineSection}
                    </>
                );
            }
            if (!searchTracks.length) {
                return (
                    <div className="list-state list-state-card">
                        <SearchIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                        <div className="list-state-title">没有找到匹配的音乐</div>
                        <div className="muted small">本地曲库没有匹配结果，是否进行在线搜索？</div>
                        <div className="music-empty-actions">
                            <Button
                                variant="contained"
                                size="small"
                                className="music-online-search-btn"
                                onClick={triggerOnlineSearch}
                            >
                                在线搜索
                            </Button>
                            <IconButton
                                className="music-icon-action is-primary"
                                onClick={clearSearch}
                                aria-label="清空搜索"
                                title="清空搜索"
                            >
                                <MusicIcon name="close" size={18}/>
                            </IconButton>
                        </div>
                    </div>
                );
            }
            return renderTrackList(searchTracks);
        }

        if (viewTab === 'playlists') {
            if (!selectedPlaylist) {
                if (!playlists.length) {
                    return (
                        <div className="list-state list-state-card">
                            <MusicIcon name="queue" size={32}/>
                            <div className="list-state-title">还没有歌单</div>
                            <div className="muted small">创建歌单整理喜欢的歌曲，歌单会同步到网盘</div>
                            <div className="music-empty-actions">
                                <Button
                                    variant="contained"
                                    size="small"
                                    startIcon={<MusicIcon name="add" size={18}/>}
                                    onClick={() => setPlaylistPrompt({mode: 'create'})}
                                >
                                    新建歌单
                                </Button>
                            </div>
                        </div>
                    );
                }
                if (!visiblePlaylists.length) {
                    return (
                        <div className="list-state list-state-card">
                            <SearchIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                            <div className="list-state-title">没有找到匹配的歌单</div>
                            <div className="muted small">换个关键词试试</div>
                            <IconButton
                                className="music-icon-action is-primary"
                                onClick={clearSearch}
                                aria-label="清空搜索"
                                title="清空搜索"
                            >
                                <MusicIcon name="close" size={18}/>
                            </IconButton>
                        </div>
                    );
                }
                return (
                    <List disablePadding className="music-list music-playlist-list">
                        {visiblePlaylists.map((playlist) => {
                            const missing = Math.max(0, playlist.trackIds.length - playlist.trackIds.filter((id) => trackById.has(id)).length);
                            const count = Math.max(0, playlist.trackIds.length - missing);
                            return (
                                <ListItemButton
                                    key={playlist.id}
                                    className="music-folder-row music-playlist-row"
                                    onClick={() => openPlaylist(playlist.id)}
                                >
                                    <span className="music-folder-icon-wrap music-playlist-icon">
                                        <MusicIcon name="queue" size={22}/>
                                    </span>
                                    <ListItemText
                                        primary={<span className="music-folder-name">{playlist.name}</span>}
                                        secondary={(
                                            <span className="music-folder-count">
                                                {count} 首{missing ? ` · ${missing} 首已不在曲库` : ''}
                                            </span>
                                        )}
                                    />
                                    <ChevronLeftIcon className="music-folder-arrow" aria-hidden="true"/>
                                </ListItemButton>
                            );
                        })}
                    </List>
                );
            }
            return (
                <>
                    <div className="music-folder-nav music-playlist-nav">
                        <IconButton
                            size="small"
                            className="music-folder-back"
                            onClick={() => {
                                setKeyword('');
                                setSelectedPlaylistId('');
                            }}
                            aria-label="返回歌单列表"
                            title="返回歌单列表"
                        >
                            <ChevronLeftIcon/>
                        </IconButton>
                        <div className="music-playlist-heading">
                            <div className="music-playlist-title" title={selectedPlaylist.name}>{selectedPlaylist.name}</div>
                            <div className="music-playlist-sub">
                                {playlistTracks.length} 首{selectedPlaylist.trackIds.length > playlistTracks.length
                                    ? ` · ${selectedPlaylist.trackIds.length - playlistTracks.length} 首已不在曲库`
                                    : ''}
                            </div>
                        </div>
                        <div className="music-playlist-actions">
                            <IconButton
                                size="small"
                                className="music-folder-back"
                                onClick={() => setPlaylistPrompt({mode: 'rename', playlistId: selectedPlaylist.id})}
                                aria-label="重命名歌单"
                                title="重命名歌单"
                            >
                                <MusicIcon name="edit" size={18}/>
                            </IconButton>
                            <IconButton
                                size="small"
                                className="music-folder-back music-playlist-delete"
                                onClick={() => askDeletePlaylist(selectedPlaylist)}
                                aria-label="删除歌单"
                                title="删除歌单"
                            >
                                <MusicIcon name="delete" size={18}/>
                            </IconButton>
                        </div>
                    </div>
                    {playlistSearchTracks && !playlistSearchTracks.length ? (
                        <div className="list-state list-state-card">
                            <SearchIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                            <div className="list-state-title">歌单中没有匹配的音乐</div>
                            <div className="muted small">换个关键词试试</div>
                            <IconButton
                                className="music-icon-action is-primary"
                                onClick={clearSearch}
                                aria-label="清空搜索"
                                title="清空搜索"
                            >
                                <MusicIcon name="close" size={18}/>
                            </IconButton>
                        </div>
                    ) : !playlistTracks.length ? (
                        <div className="list-state list-state-card">
                            <MusicIcon name="queue" size={32}/>
                            <div className="list-state-title">歌单还是空的</div>
                            <div className="muted small">在「歌曲」列表中打开歌曲菜单，选择「添加到歌单」</div>
                            <div className="music-empty-actions">
                                <Button
                                    variant="contained"
                                    size="small"
                                    startIcon={<MusicIcon name="songs" size={18}/>}
                                    onClick={() => switchTab('songs')}
                                >
                                    去选歌曲
                                </Button>
                            </div>
                        </div>
                    ) : renderTrackList(playlistSearchTracks || playlistTracks)}
                </>
            );
        }

        if (viewTab === 'heart') {
            return (
                <MusicHeartPanel
                    tracks={mergedTracks}
                    defaultFolder={folderPath || ''}
                    onSaved={handleOnlineDownloaded}
                />
            );
        }

        if (viewTab === 'folders') {
            return (
                <>
                    {folderPath ? (
                        <div className="music-folder-nav">
                            <IconButton
                                size="small"
                                className="music-folder-back"
                                onClick={goParentFolder}
                                aria-label="返回上级文件夹"
                                title="返回上级文件夹"
                            >
                                <ChevronLeftIcon/>
                            </IconButton>
                            <Breadcrumbs className="music-breadcrumb" aria-label="当前文件夹">
                                <Link
                                    component="button"
                                    type="button"
                                    underline="hover"
                                    color="inherit"
                                    onClick={(event) => {
                                        event.preventDefault();
                                        setFolderPath('');
                                    }}
                                >
                                    音乐
                                </Link>
                                {normalizeFolderPath(folderPath).split('/').filter(Boolean).map((part, index, parts) => {
                                    const path = parts.slice(0, index + 1).join('/');
                                    const last = index === parts.length - 1;
                                    return last ? (
                                        <Typography key={path} variant="body2" color="text.primary" className="music-breadcrumb-current">
                                            {part}
                                        </Typography>
                                    ) : (
                                        <Link
                                            key={path}
                                            component="button"
                                            type="button"
                                            underline="hover"
                                            color="inherit"
                                            onClick={(event) => {
                                                event.preventDefault();
                                                setFolderPath(path);
                                            }}
                                        >
                                            {part}
                                        </Link>
                                    );
                                })}
                            </Breadcrumbs>
                        </div>
                    ) : null}
                    {listEntries.length === 0 ? (
                        <div className="list-state list-state-card">
                            <FolderOpenIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                            <div className="list-state-title">当前文件夹为空</div>
                            <div className="muted small">返回上一级或刷新重试</div>
                            <IconButton
                                className="music-icon-action is-primary"
                                onClick={() => load(true)}
                                disabled={loading}
                                aria-label="刷新"
                                title="刷新"
                            >
                                {loading ? <CircularProgress size={18} color="inherit" aria-hidden="true"/> : <MusicIcon name="refresh" size={18}/>}
                            </IconButton>
                        </div>
                    ) : (
                        <List disablePadding className="music-list">
                            {listEntries.map((entry) => {
                                if (entry.type === 'folder') {
                                    const folder = entry.folder;
                                    return (
                                        <ListItemButton
                                            key={`folder:${folder.path}`}
                                            className="music-folder-row"
                                            onClick={() => openFolder(folder.path)}
                                        >
                                            <span className="music-folder-icon-wrap">
                                                <FolderOpenIcon className="music-folder-icon" aria-hidden="true"/>
                                            </span>
                                            <ListItemText
                                                primary={<span className="music-folder-name">{folder.name}</span>}
                                                secondary={<span className="music-folder-count">{folder.count} 首</span>}
                                            />
                                            <ChevronLeftIcon className="music-folder-arrow" aria-hidden="true"/>
                                        </ListItemButton>
                                    );
                                }
                                return renderTrackRow(entry.track);
                            })}
                        </List>
                    )}
                </>
            );
        }

        if (!sortedAllTracks.length) return null;
        return renderTrackList(sortedAllTracks);
    };

    return (
        <div className="page-pad music-page">
            <header className="page-header music-header" aria-labelledby="music-title">
                <h2 id="music-title">音乐</h2>
                {viewTab !== 'heart' ? (
                    <div className="music-search-row">
                        <TextField
                            inputRef={searchInputRef}
                            className="jt-searchbar music-search-input"
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value || '')}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' && viewTab === 'songs') {
                                    event.preventDefault();
                                    triggerOnlineSearch();
                                    return;
                                }
                                if (event.key !== 'Escape') return;
                                if (keyword) setKeyword('');
                            }}
                            placeholder={viewTab === 'playlists'
                                ? (selectedPlaylist ? '搜索歌单中的歌曲' : '搜索歌单')
                                : viewTab === 'songs'
                                    ? '搜索歌曲，或在线搜索 / 粘贴网易云链接'
                                    : '搜索歌曲或文件夹'}
                            slotProps={{
                                htmlInput: {
                                    'aria-label': viewTab === 'playlists'
                                        ? (selectedPlaylist ? '搜索歌单中的歌曲' : '搜索歌单')
                                        : viewTab === 'songs'
                                            ? '搜索歌曲，或在线搜索 / 粘贴网易云链接'
                                            : '搜索歌曲或文件夹',
                                },
                                input: {
                                    startAdornment: (
                                        <InputAdornment position="start">
                                            <SearchIcon fontSize="small" aria-hidden="true"/>
                                        </InputAdornment>
                                    ),
                                    endAdornment: keyword ? (
                                        <InputAdornment position="end">
                                            <IconButton
                                                size="small"
                                                className="music-search-clear"
                                                onClick={clearSearch}
                                                aria-label="清空搜索"
                                                title="清空搜索"
                                            >
                                                <MusicIcon name="close" size={16}/>
                                            </IconButton>
                                            {viewTab === 'songs' ? (
                                                <IconButton
                                                    size="small"
                                                    className="music-search-submit"
                                                    onClick={triggerOnlineSearch}
                                                    aria-label="搜索在线音乐"
                                                    title="搜索在线音乐"
                                                >
                                                    <MusicIcon name="search" size={16}/>
                                                </IconButton>
                                            ) : null}
                                        </InputAdornment>
                                    ) : null,
                                },
                            }}
                        />
                    </div>
                ) : null}
                <div className="music-header-actions">
                    <IconButton
                        className="music-header-icon-btn"
                        onClick={() => load(true)}
                        disabled={loading}
                        aria-label="刷新曲库"
                        title="刷新曲库"
                    >
                        {loading
                            ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                            : <MusicIcon name="refresh" size={20}/>}
                    </IconButton>
                    <IconButton
                        ref={headerMenuBtnRef}
                        className="music-header-icon-btn"
                        onClick={() => setHeaderMenuOpen((value) => !value)}
                        aria-label="更多操作"
                        title="更多操作"
                        aria-haspopup="menu"
                        aria-expanded={headerMenuOpen}
                    >
                        <MoreHorizIcon/>
                    </IconButton>
                </div>
            </header>

            <div className="music-toolbar">
                <div className="music-tabs" role="tablist" aria-label="音乐库分类">
                    {MUSIC_TABS.map((tab) => (
                        <button
                            key={tab.key}
                            type="button"
                            role="tab"
                            aria-selected={viewTab === tab.key}
                            tabIndex={viewTab === tab.key ? 0 : -1}
                            className={`music-tab-btn${viewTab === tab.key ? ' is-active' : ''}`}
                            onClick={() => switchTab(tab.key)}
                            onKeyDown={handleTabKeyDown}
                        >
                            <MusicIcon name={tab.icon} size={17}/>
                            <span>{tab.label}</span>
                        </button>
                    ))}
                </div>

                {viewTab === 'playlists' && !selectedPlaylist ? (
                    <div className="music-toolbar-extra">
                        {summaryText ? <div className="music-summary">{summaryText}</div> : null}
                        <Button
                            variant="contained"
                            size="small"
                            className="music-playlist-create"
                            startIcon={<MusicIcon name="add" size={18}/>}
                            onClick={() => setPlaylistPrompt({mode: 'create'})}
                        >
                            新建歌单
                        </Button>
                    </div>
                ) : viewTab !== 'heart' ? (
                    <div className="music-toolbar-extra">
                        {summaryText ? <div className="music-summary">{summaryText}</div> : null}
                        <IconButton
                            className="music-play-all"
                            onClick={handlePlayAll}
                            disabled={!playableTracks.length || (currentInView && isPreparing)}
                            title={playAllLabel}
                            aria-label={playAllLabel}
                        >
                            {currentInView && isPreparing
                                ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                                : <MusicIcon
                                    name={currentInView ? (isPlaying ? 'pause' : 'play') : 'play'}
                                    size={22}
                                />}
                        </IconButton>
                        <IconButton
                            ref={modeBtnRef}
                            className={`music-play-mode${playMode !== 'order' ? ' is-active' : ''}`}
                            onClick={() => setModeMenuOpen((open) => !open)}
                            aria-haspopup="menu"
                            aria-expanded={modeMenuOpen}
                            aria-label={`播放模式：${playModeLabel(playMode)}`}
                            title={`播放模式：${playModeLabel(playMode)}，点击切换`}
                        >
                            <MusicIcon name={playModeIcon(playMode)} size={20}/>
                        </IconButton>
                    </div>
                ) : null}
            </div>

            {offline ? (
                <div className="banner warn" role="status">{error || '离线模式：曲库列表与本地音乐文件来自本地同步盘，联网后可刷新同步网盘。'}</div>
            ) : error ? <div className="banner error" role="alert">{error}</div> : null}
            {playlistSyncError ? <div className="banner warn" role="status">{playlistSyncError}</div> : null}
            {message ? <div className={`banner ${messageKind}`} role={messageKind === 'error' ? 'alert' : 'status'}>{message}</div> : null}
            {loading && mergedTracks.length === 0 && viewTab !== 'heart' && viewTab !== 'playlists' && !searching ? (
                <div className="list-state list-state-card" role="status">
                    <CircularProgress size={22} aria-hidden="true"/>
                    <span>正在加载音乐…</span>
                </div>
            ) : mergedTracks.length === 0 && viewTab !== 'heart' && viewTab !== 'playlists' && !searching ? (
                <div className="list-state list-state-card">
                    <MusicNoteOutlinedIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                    <div className="list-state-title">暂无音乐</div>
                    <div className="muted small">在「网盘」的「音乐」目录上传，或直接在线搜索下载</div>
                    <div className="music-empty-actions">
                        <IconButton
                            className="music-icon-action is-primary"
                            onClick={() => load(true)}
                            disabled={loading}
                            aria-label="刷新"
                            title="刷新"
                        >
                            {loading ? <CircularProgress size={18} color="inherit" aria-hidden="true"/> : <MusicIcon name="refresh" size={18}/>}
                        </IconButton>
                        <IconButton
                            className="music-icon-action"
                            onClick={() => searchInputRef.current?.focus?.()}
                            aria-label="在线搜索音乐"
                            title="在线搜索音乐"
                        >
                            <MusicIcon name="online" size={18}/>
                        </IconButton>
                    </div>
                </div>
            ) : renderCurrentTab()}

            <Menu
                open={modeMenuOpen}
                anchorEl={modeBtnRef.current}
                onClose={() => setModeMenuOpen(false)}
                className="music-more-menu music-mode-menu"
                anchorOrigin={{vertical: 'bottom', horizontal: 'left'}}
                transformOrigin={{vertical: 'top', horizontal: 'left'}}
            >
                <Typography className="music-menu-header" variant="subtitle2" component="div">
                    播放模式
                </Typography>
                {PLAY_MODES.map((mode) => (
                    <MenuItem
                        key={mode}
                        selected={mode === playMode}
                        onClick={() => handleSelectPlayMode(mode)}
                        className="music-mode-menu-item"
                    >
                        <MusicIcon name={playModeIcon(mode)} size={18}/>
                        <span>{playModeLabel(mode)}</span>
                        {mode === playMode ? <MusicIcon name="check" size={16} className="music-mode-check"/> : null}
                    </MenuItem>
                ))}
            </Menu>

            <Menu
                open={headerMenuOpen}
                anchorEl={headerMenuBtnRef.current}
                onClose={() => setHeaderMenuOpen(false)}
                className="music-more-menu"
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
            >
                <Typography className="music-menu-header" variant="subtitle2" component="div">
                    更多操作
                </Typography>
                <MenuItem
                    onClick={askClearCache}
                    disabled={!cacheStats.audioCount && !cacheStats.lyricCount}
                    sx={{color: 'error.main'}}
                >
                    {`清理本地音乐文件${cacheStats.audioBytes > 0 ? `（${formatBytes(cacheStats.audioBytes)}）` : ''}`}
                </MenuItem>
            </Menu>

            <Menu
                open={!!menuTrack}
                anchorEl={rowMenuAnchorRef.current}
                onClose={() => setMenuTrackId('')}
                className="music-more-menu"
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
            >
                {menuTrack ? (
                    <>
                        <Typography className="music-menu-header" variant="subtitle2" component="div">
                            {menuTrack.title || '未命名音乐'}
                        </Typography>
                        {menuSubHeader ? (
                            <Typography className="music-menu-subheader" variant="caption" component="div">
                                {menuSubHeader}
                            </Typography>
                        ) : null}
                        <MenuItem
                            onClick={() => {
                                setMenuTrackId('');
                                setPlaylistPickerTrack(menuTrack);
                            }}
                        >
                            添加到歌单
                        </MenuItem>
                        {(() => {
                            const pinned = (shortcutsFile.shortcuts || []).some((item) => item.id === musicShortcutId(menuTrack.id));
                            return (
                                <MenuItem
                                    onClick={() => {
                                        setMenuTrackId('');
                                        const shortcut = musicShortcutOf(menuTrack);
                                        if (!shortcut) return;
                                        const added = toggleHomeShortcut(shortcut);
                                        showMessage(added
                                            ? `已将《${shortcut.title}》添加到首页`
                                            : `已将《${shortcut.title}》从首页移除`);
                                    }}
                                >
                                    {pinned ? '从首页移除' : '添加到首页'}
                                </MenuItem>
                            );
                        })()}
                        {selectedPlaylist && menuPlaylistIndex >= 0 ? (
                            <>
                                <MenuItem
                                    disabled={menuPlaylistIndex <= 0}
                                    onClick={() => {
                                        setMenuTrackId('');
                                        movePlaylistTrack(selectedPlaylist.id, menuTrack.id, -1);
                                    }}
                                >
                                    上移
                                </MenuItem>
                                <MenuItem
                                    disabled={menuPlaylistIndex >= selectedPlaylist.trackIds.length - 1}
                                    onClick={() => {
                                        setMenuTrackId('');
                                        movePlaylistTrack(selectedPlaylist.id, menuTrack.id, 1);
                                    }}
                                >
                                    下移
                                </MenuItem>
                                <MenuItem
                                    sx={{color: 'error.main'}}
                                    onClick={() => {
                                        setMenuTrackId('');
                                        removeTrackFromPlaylist(selectedPlaylist.id, menuTrack.id);
                                        showMessage(`已将《${menuTrack.title || '未命名音乐'}》移出「${selectedPlaylist.name}」`);
                                    }}
                                >
                                    移出歌单
                                </MenuItem>
                            </>
                        ) : null}
                        <Divider/>
                        <MenuItem
                            disabled={renaming}
                            onClick={() => openRenameTrack(menuTrack)}
                        >
                            重命名文件
                        </MenuItem>
                        <MenuItem
                            disabled={!!tagEditor?.saving}
                            onClick={() => openTagEditor(menuTrack)}
                        >
                            编辑音频标签
                        </MenuItem>
                        <Divider/>
                        {menuCached ? (
                            <MenuItem
                                sx={{color: 'error.main'}}
                                onClick={() => askRemoveCache(menuTrack)}
                            >
                                删除本地文件
                            </MenuItem>
                        ) : null}
                        <MenuItem
                            sx={{color: 'error.main'}}
                            onClick={() => askDeleteTrack(menuTrack)}
                        >
                            删除音乐
                        </MenuItem>
                    </>
                ) : null}
            </Menu>

            <TagEditorModal
                editor={tagEditor}
                onClose={() => setTagEditor(null)}
                onChange={changeTagEditor}
                onSave={saveTagEditor}
            />

            <PlaylistPickerModal
                track={playlistPickerTrack}
                playlists={playlists}
                trackById={trackById}
                onClose={() => setPlaylistPickerTrack(null)}
                onAdd={(playlistId) => handleAddTrackToPlaylist(playlistPickerTrack, playlistId)}
                onCreate={() => {
                    const trackId = playlistPickerTrack?.id || '';
                    setPlaylistPickerTrack(null);
                    setPlaylistPrompt({mode: 'create', trackId});
                }}
            />

            <PromptModal
                open={!!playlistPrompt}
                title={playlistPrompt?.mode === 'rename' ? '重命名歌单' : '新建歌单'}
                label={playlistPrompt?.mode === 'rename' ? '请输入新的歌单名称' : '请输入歌单名称，歌单会同步到网盘'}
                initialValue={playlistPrompt?.mode === 'rename'
                    ? (playlists.find((item) => item.id === playlistPrompt.playlistId)?.name || '')
                    : ''}
                confirmText={playlistPrompt?.mode === 'rename' ? '保存' : '创建'}
                onCancel={() => setPlaylistPrompt(null)}
                onConfirm={async (rawName) => {
                    const prompt = playlistPrompt;
                    if (!prompt) return;
                    if (prompt.mode === 'rename') {
                        renamePlaylist(prompt.playlistId, rawName);
                        setPlaylistPrompt(null);
                        showMessage(`歌单已重命名为「${rawName.trim()}」`);
                        return;
                    }
                    const playlist = createPlaylist(rawName, prompt.trackId ? [prompt.trackId] : []);
                    setPlaylistPrompt(null);
                    showMessage(prompt.trackId
                        ? `已创建歌单「${playlist.name}」并添加歌曲`
                        : `已创建歌单「${playlist.name}」`);
                }}
            />

            <PromptModal
                open={!!renameTrack}
                title="重命名音频文件"
                label={renameTrack ? `当前文件：${MUSIC_DIR}/${renameTrack.folder ? `${renameTrack.folder}/` : ''}${renameTrack.filename || ''}（请保留 .${extensionOf(renameTrack.filename || renameTrack.format)} 扩展名，歌词文件会同步重命名）` : ''}
                initialValue={renameTrack?.filename || ''}
                confirmText="保存"
                busy={renaming}
                onCancel={() => setRenameTrack(null)}
                onConfirm={saveRenameTrack}
            />

            <ConfirmModal
                open={!!confirm}
                title={confirm?.title}
                message={confirm?.message}
                confirmText={confirm?.confirmText}
                danger={!!confirm?.danger}
                busy={renaming}
                onCancel={() => setConfirm(null)}
                onConfirm={async () => {
                    try {
                        await confirm.action();
                    } catch (err) {
                        setConfirm(null);
                        showMessage(`操作失败：${errorText(err)}`, 'error');
                    }
                }}
            />
        </div>
    );
}
