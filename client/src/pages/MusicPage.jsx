import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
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
    artworkVariant,
    compareNames,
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
    clearAutoCacheQueue,
    markCachesRemoved,
    playShuffled,
    playTrack,
    removeTrackCache,
    togglePlayPause,
    updateTrackInfo,
    useMusicSelector,
} from '../musicPlayer.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';
import MusicArtwork from '../components/MusicArtwork.jsx';
import MusicIcon from '../components/MusicIcons.jsx';
import OnlineMusicModal from '../components/OnlineMusicModal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';

const MUSIC_TABS = [
    {key: 'songs', label: '歌曲', icon: 'songs'},
    {key: 'albums', label: '专辑', icon: 'album'},
    {key: 'artists', label: '艺术家', icon: 'artist'},
    {key: 'folders', label: '文件夹', icon: 'folder'},
];

function trackArtistName(track) {
    return String(track?.artist || '').trim() || '未知歌手';
}

function trackAlbumName(track) {
    return String(track?.album || '').trim() || '未知专辑';
}

function groupKey(value) {
    return String(value || '').trim().toLowerCase();
}

function groupInitial(name) {
    return Array.from(String(name || '').trim())[0]?.toUpperCase() || '乐';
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
                    <Button color="inherit" onClick={onClose} disabled={saving}>取消</Button>
                    <Button variant="contained" onClick={onSave} disabled={!canSave}>
                        {loading ? '读取中…' : saving ? '保存中…' : '保存'}
                    </Button>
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

export default function MusicPage({status}) {
    const [tracks, setTracks] = useState([]);
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [messageKind, setMessageKind] = useState('info');
    const [keyword, setKeyword] = useState('');
    const [viewTab, setViewTab] = useState('songs');
    const [collection, setCollection] = useState(null);
    const searchInputRef = useRef(null);
    const headerMenuBtnRef = useRef(null);
    const rowMenuAnchorRef = useRef(null);
    const [folderPath, setFolderPath] = useState('');
    const [menuTrackId, setMenuTrackId] = useState('');
    const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
    const [cacheStats, setCacheStats] = useState({audioBytes: 0, audioCount: 0, lyricCount: 0});
    const [confirm, setConfirm] = useState(null);
    const [tagEditor, setTagEditor] = useState(null);
    const [onlineModal, setOnlineModal] = useState(null);
    const [renameTrack, setRenameTrack] = useState(null);
    const [renaming, setRenaming] = useState(false);
    const messageTimerRef = useRef(null);

    const currentTrack = useMusicSelector((value) => value.currentTrack);
    const isPlaying = useMusicSelector((value) => value.isPlaying);
    const isPreparing = useMusicSelector((value) => value.isPreparing);
    const isStreaming = useMusicSelector((value) => value.isStreaming);
    const isBuffering = useMusicSelector((value) => value.isBuffering);
    const playerError = useMusicSelector((value) => value.playerError);
    const downloadProgress = useMusicSelector((value) => value.downloadProgress);
    const cacheInfo = useMusicSelector((value) => value.cacheInfo);

    useEffect(() => () => {
        if (messageTimerRef.current) window.clearTimeout(messageTimerRef.current);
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
            return;
        }
        setLoading(true);
        try {
            const listed = await api.musicList();
            const raw = Array.isArray(listed) ? listed : [];
            setTracks(raw);
            await api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(raw)).catch(() => {});
            setOffline(false);
            setError('');
        } catch (err) {
            if (hasCachedList) {
                setTracks(cachedTracks);
                setOffline(true);
                setError(`无法访问百度网盘，已加载本地同步盘曲库：${errorText(err)}`);
            } else {
                setTracks([]);
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
        }
    }, [status?.authorized, refreshCacheStats]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            setTracks([]);
            setError('');
            setOffline(false);
            setFolderPath('');
            setViewTab('songs');
            setCollection(null);
            setKeyword('');
            setMenuTrackId('');
            setHeaderMenuOpen(false);
            setOnlineModal(null);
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

    const searching = !!keyword.trim();
    const clearSearch = useCallback(() => {
        setKeyword('');
        searchInputRef.current?.focus?.();
    }, []);

    const sortedAllTracks = useMemo(() => sortTracksByName(mergedTracks), [mergedTracks]);

    const searchTracks = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        if (!kw) return null;
        return sortTracksByName(mergedTracks.filter((track) => {
            const haystack = `${track.title || ''} ${track.artist || ''} ${track.album || ''} ${track.filename || ''} ${track.folder || ''}`.toLowerCase();
            return haystack.includes(kw);
        }));
    }, [mergedTracks, keyword]);

    const albumGroups = useMemo(() => {
        const groups = new Map();
        for (const track of mergedTracks) {
            const name = trackAlbumName(track);
            const key = groupKey(name);
            let group = groups.get(key);
            if (!group) {
                group = {key, name, tracks: [], artists: new Map()};
                groups.set(key, group);
            }
            group.tracks.push(track);
            const artist = trackArtistName(track);
            group.artists.set(artist, (group.artists.get(artist) || 0) + 1);
        }
        return [...groups.values()].map((group) => {
            const tracks = sortTracksByName(group.tracks);
            const rankedArtists = [...group.artists.entries()].sort((a, b) => b[1] - a[1]);
            return {
                key: group.key,
                name: group.name,
                artist: rankedArtists[0]?.[0] || '未知歌手',
                tracks,
                count: tracks.length,
                artworkTrack: tracks[0],
            };
        }).sort((a, b) => compareNames(a.name, b.name));
    }, [mergedTracks]);

    const artistGroups = useMemo(() => {
        const groups = new Map();
        for (const track of mergedTracks) {
            const name = trackArtistName(track);
            const key = groupKey(name);
            let group = groups.get(key);
            if (!group) {
                group = {key, name, tracks: [], albums: new Set()};
                groups.set(key, group);
            }
            group.tracks.push(track);
            group.albums.add(groupKey(trackAlbumName(track)));
        }
        return [...groups.values()].map((group) => {
            const tracks = sortTracksByName(group.tracks);
            return {
                key: group.key,
                name: group.name,
                tracks,
                count: tracks.length,
                albumCount: group.albums.size,
                artworkTrack: tracks[0],
            };
        }).sort((a, b) => compareNames(a.name, b.name));
    }, [mergedTracks]);

    const collectionGroup = useMemo(() => {
        if (!collection) return null;
        if (collection.type === 'album') {
            return albumGroups.find((group) => group.key === collection.key) || null;
        }
        return artistGroups.find((group) => group.key === collection.key) || null;
    }, [collection, albumGroups, artistGroups]);

    const collectionTracks = collectionGroup?.tracks || null;

    useEffect(() => {
        if (collection && !collectionGroup && mergedTracks.length > 0) {
            setCollection(null);
        }
    }, [collection, collectionGroup, mergedTracks.length]);

    const folderView = useMemo(
        () => folderViewData(mergedTracks, folderPath),
        [mergedTracks, folderPath],
    );

    const rootFolderCount = useMemo(
        () => folderViewData(mergedTracks, '').folders.length,
        [mergedTracks],
    );

    const playableTracks = useMemo(() => {
        if (searchTracks) return searchTracks;
        if (collectionTracks) return collectionTracks;
        if (viewTab === 'folders') return folderView.songs;
        return sortedAllTracks;
    }, [searchTracks, collectionTracks, viewTab, folderView, sortedAllTracks]);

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

    const cachedCount = useMemo(
        () => mergedTracks.filter((track) => {
            const info = trackCacheInfo(track, cacheInfo);
            return Number(info.cachedSize || 0) > 0;
        }).length,
        [mergedTracks, cacheInfo],
    );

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
        playTrack(playableTracks[0], playableTracks);
    };

    const handleShufflePlay = () => {
        setMenuTrackId('');
        if (!playableTracks.length) return;
        playShuffled(playableTracks);
    };

    const switchTab = (nextTab) => {
        setMenuTrackId('');
        setKeyword('');
        setCollection(null);
        setViewTab(nextTab);
        if (nextTab === 'folders') setFolderPath('');
    };

    const openCollection = (type, key) => {
        setMenuTrackId('');
        setKeyword('');
        setCollection({type, key});
        setViewTab(type === 'album' ? 'albums' : 'artists');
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
            const lrcWarning = await renameRemoteTrackFiles(track, name);
            setRenameTrack(null);
            showMessage(`已重命名为 ${name}${lrcWarning}`, lrcWarning ? 'warn' : 'info');
            await load(true);
        } finally {
            setRenaming(false);
        }
    };

    const openOnlineSearch = (track = null) => {
        setMenuTrackId('');
        setHeaderMenuOpen(false);
        setOnlineModal({track: track || null});
    };

    const handleOnlineDownloaded = async (result, song) => {
        const label = result?.title || song?.title || '未命名音乐';
        const detail = result?.quality ? `（${result.quality}）` : '';
        showMessage(`已下载《${label}》到 ${result?.path || MUSIC_DIR}${detail}`);
        await load(true);
        void refreshCacheStats();
    };

    const handleOnlineReplaced = async (result, track) => {
        if (!result?.id || result.id !== track?.id) {
            try {
                await removeTrackCache(track);
            } catch {
                /* 旧本地文件清理失败不影响网盘替换结果 */
            }
        }
        const detail = [
            result?.format ? String(result.format).toUpperCase() : '',
            result?.quality || '',
        ].filter(Boolean).join(' · ');
        let text = `已替换《${result?.title || track?.title || '未命名音乐'}》为在线版本${detail ? `（${detail}）` : ''}`;
        if (result?.renamed && result?.filename) {
            text += `，文件已更新为 ${result.filename}`;
        }
        if (result?.warning) text += `（${result.warning}）`;
        showMessage(text, result?.warning ? 'warn' : 'info');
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
        if (collection) {
            setCollection(null);
            return true;
        }
        if (folderPath) {
            goParentFolder();
            return true;
        }
        return false;
    }, {enabled: headerMenuOpen || !!menuTrackId || !!keyword || !!collection || !!folderPath});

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

    const rootPath = status?.rootPath || '/apps/个人工作台';
    const menuTrack = menuTrackId ? (mergedTracks.find((track) => track.id === menuTrackId) || null) : null;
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

    const tabCounts = {
        songs: sortedAllTracks.length,
        albums: albumGroups.length,
        artists: artistGroups.length,
        folders: rootFolderCount,
    };
    let summaryText = '';
    if (searching) {
        summaryText = `找到 ${searchTracks?.length || 0} 首`;
    } else if (collection && collectionGroup) {
        summaryText = `${collectionGroup.name} · ${collectionTracks?.length || 0} 首`;
    } else if (viewTab === 'songs') {
        summaryText = `共 ${sortedAllTracks.length} 首歌曲`;
    } else if (viewTab === 'albums') {
        summaryText = `共 ${albumGroups.length} 张专辑`;
    } else if (viewTab === 'artists') {
        summaryText = `共 ${artistGroups.length} 位艺术家`;
    } else {
        summaryText = folderPath
            ? `${folderView.folders.length} 个文件夹 · ${folderView.songs.length} 首`
            : `${folderView.folders.length} 个文件夹 · ${mergedTracks.length} 首`;
    }

    const renderTrackRow = (track) => {
        const info = trackCacheInfo(track, cacheInfo);
        const cached = Number(info.cachedSize || 0) > 0;
        const stale = cached && !!info.cacheStale;
        const current = currentTrack?.id === track.id;
        const preparing = current && isPreparing;
        const streaming = current && isStreaming && !isPreparing;
        const playing = current && isPlaying && !isPreparing;
        const formatInfo = formatSupportInfo(track.format || track.filename);
        const quality = trackAudioQuality(track, info);
        const qualityTitle = qualitySummary(track, info);
        const qualityKnown = quality.tier !== 'unknown';
        const menuOpen = menuTrackId === track.id;
        const progressPercent = current && isPreparing
            ? (downloadProgress?.percent ?? 0)
            : null;
        const statusText = preparing
            ? `保存中${progressPercent != null ? ` ${progressPercent}%` : ''}`
            : current && playerError
                ? '无法播放'
                : isBuffering
                    ? (streaming ? '在线缓冲中' : '缓冲中')
                    : streaming
                        ? (playing ? '在线播放' : '在线播放已暂停')
                        : playing ? '播放中' : '已暂停';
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
                            {current ? (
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
                            <span className="music-row-sub-text">{trackSubtitle(track)}</span>
                            {qualityKnown ? (
                                <span
                                    className={`music-quality-tag is-${String(quality.tier || '').toLowerCase()}`}
                                    title={qualityTitle}
                                >
                                    {qualityTierLabel(quality.tier)}
                                </span>
                            ) : null}
                            {cached ? (
                                <span className="music-row-cache" title={stale ? '本地文件有新版本' : '已保存到本地同步盘，可离线播放'}>
                                    <MusicIcon name="cache" size={13}/>
                                    <span>{stale ? '待更新' : '本地'}</span>
                                </span>
                            ) : null}
                            {track.folder ? (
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

    const renderCurrentTab = () => {
        if (searchTracks) {
            if (!searchTracks.length) {
                return (
                    <div className="list-state list-state-card">
                        <SearchIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                        <div className="list-state-title">没有找到匹配的音乐</div>
                        <div className="muted small">换个关键词试试，或清空搜索条件</div>
                        <Button size="small" variant="contained" onClick={clearSearch}>清空搜索</Button>
                    </div>
                );
            }
            return renderTrackList(searchTracks);
        }

        if (viewTab === 'albums') {
            if (collection && collectionGroup) {
                return (
                    <>
                        <div className="music-collection-head">
                            <div className="music-collection-cover">
                                <MusicArtwork track={collectionGroup.artworkTrack} size="card"/>
                            </div>
                            <div className="music-collection-copy">
                                <span className="music-collection-kind">专辑</span>
                                <h3>{collectionGroup.name}</h3>
                                <p>{collectionGroup.artist} · {collectionGroup.count} 首歌曲</p>
                            </div>
                            <Button
                                size="small"
                                variant="outlined"
                                className="music-collection-back"
                                startIcon={<ChevronLeftIcon/>}
                                onClick={() => setCollection(null)}
                            >
                                返回专辑
                            </Button>
                        </div>
                        {renderTrackList(collectionTracks)}
                    </>
                );
            }
            if (!albumGroups.length) {
                return (
                    <div className="list-state list-state-card">
                        <MusicIcon name="album" size={30} className="list-state-icon"/>
                        <div className="list-state-title">暂无专辑信息</div>
                        <div className="muted small">为音频文件补充专辑标签后，会在这里自动归类</div>
                    </div>
                );
            }
            return (
                <div className="music-collection-grid music-album-grid">
                    {albumGroups.map((group) => (
                        <button
                            key={group.key}
                            type="button"
                            className="music-album-card"
                            onClick={() => openCollection('album', group.key)}
                        >
                            <div className="music-album-art">
                                <MusicArtwork track={group.artworkTrack} size="card"/>
                            </div>
                            <div className="music-album-name" title={group.name}>{group.name}</div>
                            <div className="music-album-sub">{group.artist} · {group.count} 首</div>
                        </button>
                    ))}
                </div>
            );
        }

        if (viewTab === 'artists') {
            if (collection && collectionGroup) {
                return (
                    <>
                        <div className="music-collection-head">
                            <div className="music-collection-cover">
                                <span className={`music-collection-avatar music-art-${artworkVariant(collectionGroup.artworkTrack)}`}>
                                    {groupInitial(collectionGroup.name)}
                                </span>
                            </div>
                            <div className="music-collection-copy">
                                <span className="music-collection-kind">艺术家</span>
                                <h3>{collectionGroup.name}</h3>
                                <p>{collectionGroup.count} 首歌曲 · {collectionGroup.albumCount} 张专辑</p>
                            </div>
                            <Button
                                size="small"
                                variant="outlined"
                                className="music-collection-back"
                                startIcon={<ChevronLeftIcon/>}
                                onClick={() => setCollection(null)}
                            >
                                返回艺术家
                            </Button>
                        </div>
                        {renderTrackList(collectionTracks)}
                    </>
                );
            }
            if (!artistGroups.length) {
                return (
                    <div className="list-state list-state-card">
                        <MusicIcon name="artist" size={30} className="list-state-icon"/>
                        <div className="list-state-title">暂无艺术家信息</div>
                        <div className="muted small">为音频文件补充歌手标签后，会在这里自动归类</div>
                    </div>
                );
            }
            return (
                <div className="music-artist-grid">
                    {artistGroups.map((group) => (
                        <button
                            key={group.key}
                            type="button"
                            className="music-artist-card"
                            onClick={() => openCollection('artist', group.key)}
                        >
                            <span className={`music-artist-avatar music-art-${artworkVariant(group.artworkTrack)}`}>
                                {groupInitial(group.name)}
                            </span>
                            <span className="music-artist-main">
                                <span className="music-artist-name" title={group.name}>{group.name}</span>
                                <span className="music-artist-sub">{group.count} 首 · {group.albumCount} 张专辑</span>
                            </span>
                        </button>
                    ))}
                </div>
            );
        }

        if (viewTab === 'folders') {
            return (
                <>
                    {folderPath ? (
                        <div className="music-folder-nav">
                            <Button
                                size="small"
                                className="music-folder-back"
                                onClick={goParentFolder}
                                aria-label="返回上级文件夹"
                                startIcon={<ChevronLeftIcon/>}
                            >
                                返回
                            </Button>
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
                            <div className="muted small">返回上级文件夹，或刷新曲库后重试</div>
                            <Button size="small" variant="contained" onClick={() => load(true)} disabled={loading}>刷新</Button>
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
            <section className="music-hero" aria-labelledby="music-hero-title">
                <div className="music-hero-top">
                    <div className="music-hero-copy">
                        <span className="music-hero-eyebrow">
                            <MusicIcon name="songs" size={14}/>
                            <span>音乐库</span>
                        </span>
                        <h2 id="music-hero-title">音乐</h2>
                        <p className="music-hero-desc">
                            读取百度网盘 <code>{rootPath}/{MUSIC_DIR}</code>，按需保存到本地同步盘，支持歌词同步与睡眠定时。
                        </p>
                    </div>
                    <div className="music-hero-actions">
                        <Button
                            className="music-online-btn"
                            variant="contained"
                            startIcon={<MusicIcon name="online" size={18}/>}
                            onClick={() => openOnlineSearch(null)}
                        >
                            在线下载
                        </Button>
                        <IconButton
                            className="music-hero-icon-btn"
                            onClick={() => load(true)}
                            disabled={loading}
                            aria-label="刷新曲库"
                            title="刷新曲库"
                        >
                            {loading
                                ? <CircularProgress size={18} color="inherit" aria-hidden="true"/>
                                : <MusicIcon name="refresh" size={20}/>}
                        </IconButton>
                        <Button
                            ref={headerMenuBtnRef}
                            className="music-hero-more"
                            variant="outlined"
                            onClick={() => setHeaderMenuOpen((value) => !value)}
                            aria-label="更多操作"
                            aria-haspopup="menu"
                            aria-expanded={headerMenuOpen}
                            endIcon={<MoreHorizIcon/>}
                        >
                            更多
                        </Button>
                    </div>
                </div>

                <div className="music-hero-stats">
                    <span><strong>{mergedTracks.length}</strong> 首歌曲</span>
                    <span><strong>{albumGroups.length}</strong> 张专辑</span>
                    <span><strong>{artistGroups.length}</strong> 位艺术家</span>
                    <span><strong>{cachedCount}</strong> 首在本地</span>
                </div>

                <div className="music-search-row">
                    <TextField
                        inputRef={searchInputRef}
                        className="jt-searchbar music-search-input"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value || '')}
                        onKeyDown={(event) => {
                            if (event.key !== 'Escape') return;
                            if (keyword) setKeyword('');
                        }}
                        placeholder="搜索歌名、歌手、专辑或文件夹"
                        slotProps={{
                            htmlInput: {'aria-label': '搜索歌名、歌手、专辑或文件夹'},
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
                                    </InputAdornment>
                                ) : null,
                            },
                        }}
                    />
                </div>
            </section>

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
                        <span className="music-tab-count">{tabCounts[tab.key]}</span>
                    </button>
                ))}
            </div>

            <div className="music-list-bar">
                <div className="music-list-actions">
                    <Button
                        className="music-play-all"
                        variant="contained"
                        onClick={handlePlayAll}
                        disabled={!playableTracks.length || (currentInView && isPreparing)}
                        title={playAllLabel}
                        aria-label={playAllLabel}
                        startIcon={currentInView && isPreparing
                            ? <CircularProgress size={16} color="inherit" aria-hidden="true"/>
                            : <MusicIcon name={currentInView && isPlaying ? 'pause' : 'play'} size={20}/>}
                    >
                        {playAllLabel}
                    </Button>
                    <IconButton
                        className="music-shuffle-play"
                        onClick={handleShufflePlay}
                        disabled={!playableTracks.length || (currentInView && isPreparing)}
                        title={`随机播放当前列表（${playableTracks.length} 首）`}
                        aria-label="随机播放当前列表"
                    >
                        <MusicIcon name="shuffle" size={20}/>
                    </IconButton>
                </div>
                <div className="music-summary">{summaryText}</div>
            </div>

            {offline ? (
                <div className="banner warn" role="status">{error || '离线模式：曲库列表与本地音乐文件来自本地同步盘，联网后可刷新同步网盘。'}</div>
            ) : error ? <div className="banner error" role="alert">{error}</div> : null}
            {message ? <div className={`banner ${messageKind}`} role={messageKind === 'error' ? 'alert' : 'status'}>{message}</div> : null}
            {loading && mergedTracks.length === 0 ? (
                <div className="list-state list-state-card" role="status">
                    <CircularProgress size={22} aria-hidden="true"/>
                    <span>正在加载音乐…</span>
                </div>
            ) : mergedTracks.length === 0 ? (
                <div className="list-state list-state-card">
                    <MusicNoteOutlinedIcon className="list-state-icon" style={{fontSize: 30}} aria-hidden="true"/>
                    <div className="list-state-title">音乐库为空</div>
                    <div className="muted small">请在「网盘」中上传音频文件到「音乐」目录，或使用在线下载添加歌曲</div>
                    <div className="music-empty-actions">
                        <Button size="small" variant="contained" onClick={() => load(true)} disabled={loading}>刷新</Button>
                        <Button size="small" variant="outlined" onClick={() => openOnlineSearch(null)}>在线下载</Button>
                    </div>
                </div>
            ) : renderCurrentTab()}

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
                    disabled={!cacheStats.audioCount && !cacheStats.lyricCount && !cachedCount}
                    sx={{color: 'error.main'}}
                >
                    {`清理本地音乐文件（${cachedCount} 首${cacheStats.audioBytes > 0 ? ` · ${formatBytes(cacheStats.audioBytes)}` : ''}）`}
                </MenuItem>
                <MenuItem onClick={() => setHeaderMenuOpen(false)}>取消</MenuItem>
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
                        <MenuItem
                            disabled={renaming}
                            onClick={() => openOnlineSearch(menuTrack)}
                        >
                            重新搜索
                        </MenuItem>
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
                        <MenuItem onClick={() => setMenuTrackId('')}>取消</MenuItem>
                    </>
                ) : null}
            </Menu>

            <TagEditorModal
                editor={tagEditor}
                onClose={() => setTagEditor(null)}
                onChange={changeTagEditor}
                onSave={saveTagEditor}
            />

            <OnlineMusicModal
                open={!!onlineModal}
                replaceTrack={onlineModal?.track || null}
                defaultFolder={folderPath}
                onClose={() => setOnlineModal(null)}
                onDownloaded={handleOnlineDownloaded}
                onReplaced={handleOnlineReplaced}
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
