import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListSubheader from '@mui/material/ListSubheader';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import ArrowDownwardOutlinedIcon from '@mui/icons-material/ArrowDownwardOutlined';
import ArrowUpwardOutlinedIcon from '@mui/icons-material/ArrowUpwardOutlined';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CollectionsOutlinedIcon from '@mui/icons-material/CollectionsOutlined';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import QrCode2OutlinedIcon from '@mui/icons-material/QrCode2Outlined';
import SearchIcon from '@mui/icons-material/Search';
import {save} from '@tauri-apps/plugin-dialog';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {Modal, ConfirmModal} from '../components/Modal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {
    formatZsxqTime,
    mediaUrl,
    parseZsxqText,
    sanitizeArticleHtml,
    topicImages,
    topicSourceUrl,
    zsxqPlainText,
} from '../zsxq.js';

const PAGE_SIZE = 20;
const DEFAULT_OVERVIEW = {
    configured: false,
    groups: [],
    columns: [],
    topicCounts: {},
    totalTopics: 0,
    totalColumns: 0,
    lastSyncAt: 0,
    lastSyncMessage: '',
    riskUntil: 0,
    riskStrikes: 0,
    cooldownMinutes: 0,
    syncRunning: false,
};

function bookFormatOfFile(file) {
    const lower = String(file?.name || '').trim().toLowerCase();
    if (lower.endsWith('.pdf')) return 'pdf';
    if (lower.endsWith('.epub')) return 'epub';
    const base = lower.split('/').pop() || lower;
    if (base.includes('.')) return '';
    const contentType = String(file?.contentType || '').trim().toLowerCase();
    if (contentType.includes('pdf')) return 'pdf';
    if (contentType.includes('epub')) return 'epub';
    return '';
}

function formatLocalTime(ms) {
    const value = Number(ms || 0);
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function RichText({raw}) {
    const parts = useMemo(() => parseZsxqText(raw), [raw]);
    if (!parts.length) return null;
    return (
        <span className="zsxq-rich-text">
            {parts.map((part, index) => (
                part.href ? (
                    <a
                        key={index}
                        href={part.href}
                        onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            api.openExternal(part.href).catch(() => {});
                        }}
                    >
                        {part.value}
                    </a>
                ) : <React.Fragment key={index}>{part.value}</React.Fragment>
            ))}
        </span>
    );
}

function MediaImage({mediaKey, alt = '图片', className = '', onClick, previewLabel}) {
    const src = mediaUrl(mediaKey);
    if (!src) return null;
    const interactiveProps = onClick ? {
        role: 'button',
        tabIndex: 0,
        'aria-label': previewLabel || `预览${alt}`,
        onKeyDown: (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            event.stopPropagation();
            onClick(event);
        },
    } : {};
    return (
        <img
            className={className}
            src={src}
            alt={alt}
            loading="lazy"
            onClick={onClick}
            {...interactiveProps}
        />
    );
}

function ImageGrid({keys, onPreview, small = false}) {
    const list = (keys || []).filter(Boolean);
    if (!list.length) return null;
    return (
        <div className={`zsxq-image-grid${small ? ' is-small' : ''}`}>
            {list.map((key, index) => (
                <MediaImage
                    key={`${key}-${index}`}
                    mediaKey={key}
                    alt={`图片 ${index + 1}`}
                    previewLabel={`预览图片 ${index + 1}`}
                    className="zsxq-grid-image"
                    onClick={onPreview ? (event) => {
                        event.stopPropagation();
                        const src = event.currentTarget.currentSrc || event.currentTarget.src;
                        if (src) onPreview(src);
                    } : undefined}
                />
            ))}
        </div>
    );
}

const TAG_COLORS = {
    deleted: 'default',
    owner: 'error',
    qa: 'secondary',
    digest: 'warning',
    comment: 'success',
    answered: 'success',
    waiting: 'warning',
};

function TopicTag({kind, children}) {
    return (
        <Chip
            label={children}
            color={TAG_COLORS[kind] || 'default'}
            size="small"
            className="zsxq-tag"
        />
    );
}

function TopicTags({topic}) {
    const isQa = String(topic?.type || '').toLowerCase() === 'q&a';
    const isOwner = !!topic?.groupOwner && topic?.author === topic?.groupOwner;
    return (
        <>
            {topic?.deleted ? <TopicTag kind="deleted">已删除</TopicTag> : null}
            {isOwner ? <TopicTag kind="owner">星主</TopicTag> : null}
            {isQa ? <TopicTag kind="qa">问答</TopicTag> : null}
            {topic?.digested ? <TopicTag kind="digest">精华</TopicTag> : null}
            {topic?.hasOwnerComment ? <TopicTag kind="comment">星主评论过</TopicTag> : null}
        </>
    );
}

function TopicCard({item, onOpen}) {
    const title = String(item.articleTitle || '').trim();
    const isQa = String(item.type || '').toLowerCase() === 'q&a';
    const previewRaw = isQa ? (item.questionText || item.digest || '') : (item.digest || '');
    const preview = zsxqPlainText(previewRaw).trim();
    const images = topicImages(item);
    const isOwner = !!item.groupOwner && item.author === item.groupOwner;
    return (
        <Card
            variant="outlined"
            className={`zsxq-post-card${isOwner ? ' is-owner' : ''}`}
            onClick={() => onOpen(item)}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onOpen(item);
                }
            }}
        >
            <CardContent className="zsxq-card-content">
                <div className="zsxq-post-head">
                    <div className="zsxq-post-author">
                        <span className="zsxq-author-name">{item.author || '匿名'}</span>
                        <TopicTags topic={item}/>
                    </div>
                    <span className="zsxq-post-time">{formatZsxqTime(item.sourceCreateTime)}</span>
                </div>
                {title ? <div className="zsxq-post-title">{title}</div> : null}
                {preview ? <div className="zsxq-post-preview">{preview}</div> : null}
                {images.length ? (
                    <div className="zsxq-card-images">
                        {images.slice(0, 3).map((key, index) => (
                            <MediaImage
                                key={`${key}-${index}`}
                                mediaKey={key}
                                alt={`帖子图片 ${index + 1}`}
                                className="zsxq-card-image"
                            />
                        ))}
                    </div>
                ) : null}
                <div className="zsxq-post-foot">
                    <span className="zsxq-post-group">{item.groupName || ''}</span>
                    <span className="zsxq-post-stats">
                        {Number(item.likesCount) > 0 ? `赞 ${item.likesCount}` : ''}
                        {Number(item.likesCount) > 0 && Number(item.commentCount) > 0 ? ' · ' : ''}
                        {Number(item.commentCount) > 0 ? `评论 ${item.commentCount}` : ''}
                        {Number(item.fileCount) > 0
                            ? `${Number(item.likesCount) > 0 || Number(item.commentCount) > 0 ? ' · ' : ''}附件 ${item.fileCount}`
                            : ''}
                    </span>
                </div>
            </CardContent>
        </Card>
    );
}

export default function ZsxqPage({onNavigate}) {
    const [overview, setOverview] = useState(null);
    const [overviewLoading, setOverviewLoading] = useState(true);
    const [tab, setTab] = useState('feed');

    const [keyword, setKeyword] = useState('');
    const [ownerOnly, setOwnerOnly] = useState(false);
    const [sortAsc, setSortAsc] = useState(false);
    const [items, setItems] = useState([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [hasMore, setHasMore] = useState(false);
    const [listInitial, setListInitial] = useState(false);
    const [listLoading, setListLoading] = useState(false);
    const [listError, setListError] = useState('');
    const feedSeqRef = useRef(0);

    const [columnKeyword, setColumnKeyword] = useState('');
    const [openedColumn, setOpenedColumn] = useState(null);
    const [toc, setToc] = useState([]);
    const [tocLoading, setTocLoading] = useState(false);
    const [tocError, setTocError] = useState('');

    const [detail, setDetail] = useState(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailError, setDetailError] = useState('');
    const [detailMenuOpen, setDetailMenuOpen] = useState(false);
    const [detailOwnerOnly, setDetailOwnerOnly] = useState(false);
    const [commentsExpanded, setCommentsExpanded] = useState(false);
    const [syncTopicBusy, setSyncTopicBusy] = useState(false);
    const [downloadingFile, setDownloadingFile] = useState('');
    const [importingFile, setImportingFile] = useState('');
    const [imagePreview, setImagePreview] = useState(null);
    const [detailNavBusy, setDetailNavBusy] = useState(false);
    const detailSeqRef = useRef(0);
    const lastDetailIdRef = useRef('');
    const detailMenuButtonRef = useRef(null);

    const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
    const headerMenuButtonRef = useRef(null);
    const [cloudPullBusy, setCloudPullBusy] = useState(false);
    const [syncBusy, setSyncBusy] = useState(false);
    const [syncProgress, setSyncProgress] = useState('');
    const [message, setMessage] = useState('');
    const [messageKind, setMessageKind] = useState('info');
    const messageTimerRef = useRef(null);

    const [configOpen, setConfigOpen] = useState(false);
    const [cookieInput, setCookieInput] = useState('');
    const [configError, setConfigError] = useState('');
    const [configSaving, setConfigSaving] = useState(false);
    const [qrLoginBusy, setQrLoginBusy] = useState(false);
    const [appPlatform, setAppPlatform] = useState('');
    const [confirm, setConfirm] = useState(null);
    const [confirmBusy, setConfirmBusy] = useState(false);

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
            }, 8000);
        }
    }, []);

    useEffect(() => () => {
        if (messageTimerRef.current) window.clearTimeout(messageTimerRef.current);
    }, []);

    useEffect(() => {
        let disposed = false;
        api.appInfo()
            .then((info) => {
                if (!disposed) setAppPlatform(String(info?.platform || ''));
            })
            .catch(() => {});
        return () => {
            disposed = true;
        };
    }, []);

    const desktopQrLogin = ['windows', 'macos', 'linux'].includes(appPlatform);

    const refreshOverview = useCallback(async () => {
        try {
            const data = await api.zsxqStatus();
            const next = {...DEFAULT_OVERVIEW, ...(data || {})};
            setOverview(next);
            return next;
        } catch (err) {
            showMessage(`读取知识星球状态失败：${errorText(err)}`, 'error');
            setOverview((prev) => prev || DEFAULT_OVERVIEW);
            return null;
        } finally {
            setOverviewLoading(false);
        }
    }, [showMessage]);

    useEffect(() => {
        let disposed = false;
        (async () => {
            try {
                const result = await api.zsxqCloudPull();
                if (disposed) return;
                if (result?.available) {
                    if (result?.errors?.length) {
                        showMessage(result.message || '网盘数据同步部分失败', 'warn');
                    } else if (result?.updatedTopics > 0 || result?.configChanged) {
                        showMessage(result.message || '已从网盘同步最新数据');
                    }
                }
            } catch {
                /* 离线时回退本机缓存 */
            }
            if (!disposed) await refreshOverview();
        })();
        return () => {
            disposed = true;
        };
    }, [refreshOverview, showMessage]);

    useEffect(() => {
        let disposed = false;
        let unlisten = null;
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('zsxq-sync-progress', (event) => {
                if (disposed) return;
                const payload = event?.payload;
                if (!payload) return;
                if (payload.message) setSyncProgress(String(payload.message));
            }))
            .then((handle) => {
                if (disposed) handle?.();
                else unlisten = handle;
            })
            .catch(() => {});
        return () => {
            disposed = true;
            try {
                const result = unlisten?.();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch {
                /* ignore */
            }
        };
    }, []);

    useEffect(() => {
        if (!overview?.syncRunning || syncBusy) return undefined;
        const timer = window.setInterval(() => {
            refreshOverview();
        }, 3000);
        return () => window.clearInterval(timer);
    }, [overview?.syncRunning, syncBusy, refreshOverview]);

    const fetchFeed = useCallback(async ({pageNo = 1, reset = true} = {}) => {
        const seq = ++feedSeqRef.current;
        setListError('');
        if (reset) {
            setListInitial(true);
        } else {
            setListLoading(true);
        }
        try {
            const data = await api.zsxqFeed({
                keyword: keyword.trim(),
                ownerOnly,
                sortAsc,
                page: pageNo,
                size: PAGE_SIZE,
            });
            if (seq !== feedSeqRef.current) return [];
            const rows = Array.isArray(data?.content) ? data.content : [];
            setItems((prev) => (reset ? rows : [...prev, ...rows]));
            setTotal(Number(data?.totalElements ?? data?.total ?? rows.length) || 0);
            setPage(pageNo);
            setHasMore(!!data?.hasMore);
            return rows;
        } catch (err) {
            if (seq !== feedSeqRef.current) return [];
            setListError(errorText(err));
            if (reset) {
                setItems([]);
                setTotal(0);
                setHasMore(false);
            }
            return [];
        } finally {
            if (seq === feedSeqRef.current) {
                setListInitial(false);
                setListLoading(false);
            }
        }
    }, [keyword, ownerOnly, sortAsc]);

    useEffect(() => {
        if (!overview) return undefined;
        if (tab !== 'feed') return undefined;
        const timer = window.setTimeout(() => {
            fetchFeed({pageNo: 1, reset: true});
        }, 260);
        return () => window.clearTimeout(timer);
    }, [tab, keyword, ownerOnly, sortAsc, overview?.totalTopics, overview?.configured, fetchFeed]);

    const loadToc = useCallback(async (column) => {
        if (!column?.columnId) return;
        setTocLoading(true);
        setTocError('');
        try {
            const list = await api.zsxqColumnToc(column.columnId);
            setToc(Array.isArray(list) ? list : []);
        } catch (err) {
            setToc([]);
            setTocError(errorText(err));
        } finally {
            setTocLoading(false);
        }
    }, []);

    const closeDetail = useCallback(() => {
        detailSeqRef.current += 1;
        setDetail(null);
        setDetailLoading(false);
        setDetailError('');
        setDetailMenuOpen(false);
        setImagePreview(null);
        setCommentsExpanded(false);
        setDetailOwnerOnly(false);
        setDetailNavBusy(false);
    }, []);

    const closeColumn = useCallback(() => {
        closeDetail();
        setOpenedColumn(null);
        setToc([]);
        setTocError('');
        setTocLoading(false);
    }, [closeDetail]);

    const openColumn = (column) => {
        if (!column?.columnId) return;
        closeDetail();
        setOpenedColumn(column);
        setToc([]);
        loadToc(column);
    };

    const scrollDetailToTop = () => {
        window.requestAnimationFrame(() => {
            const content = document.querySelector('.jt-content');
            if (content) content.scrollTop = 0;
        });
    };

    const openTopic = async (topicOrId) => {
        const id = typeof topicOrId === 'string'
            ? topicOrId
            : String(topicOrId?.topicId || '');
        if (!id) return;
        const seq = ++detailSeqRef.current;
        lastDetailIdRef.current = id;
        scrollDetailToTop();
        setDetail(null);
        setDetailLoading(true);
        setDetailError('');
        setDetailMenuOpen(false);
        setDetailOwnerOnly(false);
        setCommentsExpanded(false);
        setImagePreview(null);
        try {
            const data = await api.zsxqTopic(id);
            if (seq !== detailSeqRef.current) return;
            if (data) {
                setDetail(data);
                if (openedColumn?.columnId) {
                    api.cacheSet(`zsxq_column_pos_${openedColumn.columnId}`, id).catch(() => {});
                }
            } else {
                setDetailError('帖子不存在或已删除');
            }
        } catch (err) {
            if (seq !== detailSeqRef.current) return;
            setDetailError(errorText(err));
        } finally {
            if (seq === detailSeqRef.current) setDetailLoading(false);
        }
    };

    const navigateDetail = useCallback(async (direction) => {
        if (detailNavBusy || !direction) return;
        const currentId = String(detail?.topicId || lastDetailIdRef.current || '');
        if (!currentId) return;
        if (openedColumn) {
            const index = toc.findIndex((entry) => entry.id === currentId);
            if (index < 0) return;
            const target = toc[index + direction];
            if (target?.id) openTopic(target.id);
            return;
        }
        const index = items.findIndex((item) => String(item.topicId || '') === currentId);
        if (index < 0) return;
        const targetIndex = index + direction;
        if (targetIndex >= 0 && targetIndex < items.length) {
            const target = items[targetIndex];
            if (target?.topicId) openTopic(target.topicId);
            return;
        }
        if (direction > 0 && targetIndex >= items.length && hasMore && !listLoading) {
            const seq = detailSeqRef.current;
            setDetailNavBusy(true);
            try {
                const rows = await fetchFeed({pageNo: page + 1, reset: false});
                if (detailSeqRef.current !== seq) return;
                const next = rows[0];
                if (next?.topicId) await openTopic(next.topicId);
            } finally {
                setDetailNavBusy(false);
            }
        }
    }, [detailNavBusy, detail?.topicId, openedColumn, toc, items, hasMore, listLoading, fetchFeed, page]);

    const openConfigModal = () => {
        setHeaderMenuOpen(false);
        setCookieInput('');
        setConfigError('');
        setConfigOpen(true);
    };

    const startQrLogin = async () => {
        if (qrLoginBusy || configSaving) return;
        setQrLoginBusy(true);
        setConfigError('');
        try {
            const data = await api.zsxqQrLogin();
            setOverview({...DEFAULT_OVERVIEW, ...(data || {})});
            setConfigOpen(false);
            setCookieInput('');
            const who = data?.loginUserName ? `（${data.loginUserName}）` : '';
            if (data?.cloudError) {
                showMessage(`知识星球扫码登录成功${who}；${data.cloudError}`, 'warn');
            } else {
                showMessage(`知识星球扫码登录成功${who}，Token 已保存并同步到百度网盘，点击「同步」开始拉取内容`);
            }
        } catch (err) {
            const text = errorText(err);
            if (!/取消|关闭/.test(text)) setConfigError(text);
        } finally {
            setQrLoginBusy(false);
        }
    };

    const saveConfig = async () => {
        if (configSaving || qrLoginBusy) return;
        const token = cookieInput.trim();
        if (!token) {
            setConfigError('请粘贴知识星球 Token');
            return;
        }
        setConfigSaving(true);
        setConfigError('');
        try {
            const data = await api.zsxqSaveConfig(token);
            setOverview({...DEFAULT_OVERVIEW, ...(data || {})});
            setConfigOpen(false);
            setCookieInput('');
            if (data?.cloudError) {
                showMessage(`知识星球 Token 已保存到本机；${data.cloudError}`, 'warn');
            } else {
                showMessage('知识星球 Token 已保存并同步到百度网盘，点击「同步」开始拉取内容');
            }
        } catch (err) {
            setConfigError(errorText(err));
        } finally {
            setConfigSaving(false);
        }
    };

    const askClearData = () => {
        setHeaderMenuOpen(false);
        setConfirm({
            title: '清空已同步数据',
            message: '将删除本机已同步的知识星球帖子、专栏、评论、图片缓存与附件缓存（保留 Token），之后需要重新同步。',
            confirmText: '清空',
            danger: true,
            action: async () => {
                await api.zsxqClearData();
                setConfirm(null);
                closeDetail();
                setOpenedColumn(null);
                setToc([]);
                setItems([]);
                setPage(1);
                setTotal(0);
                setHasMore(false);
                showMessage('已清空本机知识星球数据');
                await refreshOverview();
                await fetchFeed({pageNo: 1, reset: true});
            },
        });
    };

    const askClearConfig = () => {
        setHeaderMenuOpen(false);
        setConfigOpen(false);
        setConfirm({
            title: '清除知识星球 Token',
            message: '清除后将无法同步新内容，已同步到本机的帖子仍会保留，可随时重新配置 Token。',
            confirmText: '清除',
            danger: true,
            action: async () => {
                const data = await api.zsxqClearConfig();
                setOverview({...DEFAULT_OVERVIEW, ...(data || {})});
                setConfirm(null);
                showMessage('已清除知识星球 Token');
            },
        });
    };

    const runSync = async (mode = 'incremental') => {
        if (syncBusy || overview?.syncRunning) return;
        setHeaderMenuOpen(false);
        if (!overview?.configured) {
            openConfigModal();
            return;
        }
        if (mode === 'backfill') {
            setMessage('');
            try {
                await api.taskManagerCreate({
                    kind: 'zsxq_backfill',
                    title: '知识星球历史回填',
                    payload: {mode: 'backfill'},
                });
                showMessage('已添加知识星球历史回填任务，可在「任务」页查看进度与日志');
                onNavigate?.('tasks');
            } catch (err) {
                showMessage(`添加历史回填任务失败：${errorText(err)}`, 'error');
            }
            return;
        }
        setSyncBusy(true);
        setSyncProgress('正在准备同步…');
        setMessage('');
        try {
            const result = await api.zsxqSync('incremental');
            const status = result?.status;
            const text = result?.message || '同步完成';
            showMessage(text, status === 'FAILED' ? 'error' : (status === 'SKIPPED' || status === 'COOLDOWN' ? 'warn' : 'info'));
            await refreshOverview();
            if (tab === 'feed') {
                await fetchFeed({pageNo: 1, reset: true});
            }
        } catch (err) {
            showMessage(`同步失败：${errorText(err)}`, 'error');
        } finally {
            setSyncBusy(false);
            setSyncProgress('');
        }
    };

    const cancelSync = async () => {
        try {
            await api.zsxqCancelSync();
            setSyncProgress('正在取消，请稍候…');
        } catch {
            /* ignore */
        }
    };

    const refreshAll = async () => {
        if (cloudPullBusy) return;
        setCloudPullBusy(true);
        try {
            const result = await api.zsxqCloudPull();
            if (result?.available) {
                if (result?.errors?.length) {
                    showMessage(result.message || '网盘数据同步部分失败', 'warn');
                } else if (result?.updatedTopics > 0 || result?.configChanged) {
                    showMessage(result.message || '已从网盘同步最新数据');
                } else {
                    showMessage(result.message || '网盘数据已是最新');
                }
            } else {
                showMessage('百度网盘尚未授权，无法读取网盘数据', 'warn');
            }
        } catch (err) {
            showMessage(`读取网盘数据失败：${errorText(err)}`, 'warn');
        } finally {
            setCloudPullBusy(false);
        }
        await refreshOverview();
        if (tab === 'feed') {
            await fetchFeed({pageNo: 1, reset: true});
        } else if (openedColumn) {
            await loadToc(openedColumn);
        }
    };

    const syncCurrentTopic = async () => {
        const id = detail?.topicId;
        if (!id || syncTopicBusy) return;
        setDetailMenuOpen(false);
        setSyncTopicBusy(true);
        try {
            const result = await api.zsxqSyncTopic(id);
            const status = result?.status;
            showMessage(
                result?.message || '话题已同步',
                status === 'FAILED' ? 'error' : (status === 'SKIPPED' || status === 'COOLDOWN' ? 'warn' : 'info'),
            );
            if (status === 'SUCCESS') {
                await refreshOverview();
                const fresh = await api.zsxqTopic(id);
                if (fresh) setDetail(fresh);
            }
        } catch (err) {
            showMessage(`同步话题失败：${errorText(err)}`, 'error');
        } finally {
            setSyncTopicBusy(false);
        }
    };

    const askDeleteTopic = () => {
        const id = detail?.topicId;
        if (!id) return;
        setDetailMenuOpen(false);
        setConfirm({
            title: '删除这条帖子',
            message: '删除后不再在阅读页显示，后续同步也会跳过这条帖子。正文与评论仍保留在本机存储中。',
            confirmText: '删除',
            danger: true,
            action: async () => {
                await api.zsxqDeleteTopic(id);
                setConfirm(null);
                setItems((prev) => prev.filter((item) => item.topicId !== id));
                setToc((prev) => prev.filter((entry) => entry.id !== id));
                closeDetail();
                showMessage('已删除，不再显示');
                await refreshOverview();
                if (tab === 'feed') await fetchFeed({pageNo: 1, reset: true});
            },
        });
    };

    const downloadFile = async (file) => {
        const topicId = detail?.topicId;
        if (!topicId || !file?.fileId || downloadingFile) return;
        setDetailMenuOpen(false);
        try {
            const target = await save({defaultPath: file.name || '附件'});
            if (!target) return;
            setDownloadingFile(file.fileId);
            showMessage('');
            const result = await api.zsxqDownloadFile(topicId, file.fileId, target);
            showMessage(`已保存 ${result?.name || file.name || '附件'}（${formatBytes(result?.size)}）`);
        } catch (err) {
            showMessage(`下载附件失败：${errorText(err)}`, 'error');
        } finally {
            setDownloadingFile('');
        }
    };

    const importBook = async (file) => {
        const topicId = detail?.topicId;
        if (!topicId || !file?.fileId || importingFile) return;
        setDetailMenuOpen(false);
        setImportingFile(file.fileId);
        showMessage('');
        try {
            const result = await api.zsxqImportBook(topicId, file.fileId);
            showMessage(`已导入书籍《${result?.name || file.name || '未命名'}》，可在「书籍」中阅读`);
        } catch (err) {
            showMessage(`导入书籍失败：${errorText(err)}`, 'error');
        } finally {
            setImportingFile('');
        }
    };

    const handleArticleClick = (event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        if (target.tagName === 'IMG') {
            const src = target.currentSrc || target.src;
            if (src) setImagePreview(src);
            event.preventDefault();
            return;
        }
        const anchor = target.closest('a');
        if (anchor) {
            const href = anchor.getAttribute('href');
            if (href && /^https?:\/\//i.test(href)) {
                event.preventDefault();
                api.openExternal(href).catch(() => {});
            }
        }
    };

    useAndroidBack(() => {
        if (headerMenuOpen) {
            setHeaderMenuOpen(false);
            return true;
        }
        if (detailMenuOpen) {
            setDetailMenuOpen(false);
            return true;
        }
        if (detail || detailLoading || detailError) {
            closeDetail();
            return true;
        }
        if (openedColumn) {
            closeColumn();
            return true;
        }
        return false;
    }, {
        enabled: headerMenuOpen || detailMenuOpen || !!detail || detailLoading || !!detailError || !!openedColumn,
        priority: 50,
    });

    useEffect(() => {
        if (!detail || detailLoading || imagePreview || detailMenuOpen || configOpen || confirm) return undefined;
        const onKeyDown = (event) => {
            if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            const target = event.target;
            if (target instanceof HTMLElement) {
                if (target.isContentEditable) return;
                const tag = target.tagName;
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            }
            const currentId = String(detail.topicId || '');
            if (!currentId) return;
            const direction = event.key === 'ArrowLeft' ? -1 : 1;
            if (openedColumn) {
                const index = toc.findIndex((entry) => entry.id === currentId);
                if (index < 0 || !toc[index + direction]?.id) return;
            } else {
                const index = items.findIndex((item) => String(item.topicId || '') === currentId);
                if (index < 0) return;
                if (direction < 0 && index <= 0) return;
                if (direction > 0 && index >= items.length - 1 && !(hasMore && !listLoading)) return;
            }
            event.preventDefault();
            navigateDetail(direction);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [
        detail,
        detailLoading,
        imagePreview,
        detailMenuOpen,
        configOpen,
        confirm,
        openedColumn,
        toc,
        items,
        hasMore,
        listLoading,
        navigateDetail,
    ]);

    const articleHtml = useMemo(
        () => sanitizeArticleHtml(detail?.articleContent, detail?.articleTitle),
        [detail?.articleContent, detail?.articleTitle],
    );
    const articleHasImages = useMemo(
        () => /<img\b/i.test(articleHtml),
        [articleHtml],
    );
    const detailImages = useMemo(() => topicImages(detail), [detail]);
    const isQaDetail = String(detail?.type || '').toLowerCase() === 'q&a';
    const sourceUrl = useMemo(() => (detail ? topicSourceUrl(detail) : ''), [detail]);

    const commentsInfo = useMemo(() => {
        const all = Array.isArray(detail?.comments) ? detail.comments : [];
        const groupOwner = String(detail?.groupOwner || '');
        const isOwnerComment = (comment) => !!groupOwner && comment.author === groupOwner;
        const ownerCount = all.filter(isOwnerComment).length;
        const filtered = detailOwnerOnly ? all.filter(isOwnerComment) : all;
        const ids = new Set(all.map((comment) => String(comment.commentId || '')));
        const repliesByParent = new Map();
        for (const comment of filtered) {
            const parent = String(comment.parentCommentId || '');
            if (parent && ids.has(parent)) {
                const current = repliesByParent.get(parent) || [];
                current.push(comment);
                repliesByParent.set(parent, current);
            }
        }
        const top = filtered.filter((comment) => {
            const parent = String(comment.parentCommentId || '');
            return !parent || !ids.has(parent);
        });
        return {all, ownerCount, top, repliesByParent, isOwnerComment};
    }, [detail?.comments, detail?.groupOwner, detailOwnerOnly]);

    const visibleColumns = useMemo(() => {
        const columns = Array.isArray(overview?.columns) ? overview.columns : [];
        const kw = columnKeyword.trim().toLowerCase();
        const groupName = (groupId) => {
            const group = (overview?.groups || []).find((g) => g.id === groupId);
            return group?.name || '';
        };
        const decorated = columns.map((column) => ({
            ...column,
            groupName: groupName(column.groupId),
        }));
        if (!kw) return decorated;
        return decorated.filter((column) => (
            `${column.name || ''} ${column.description || ''} ${column.groupName || ''}`
                .toLowerCase()
                .includes(kw)
        ));
    }, [overview?.columns, overview?.groups, columnKeyword]);

    const totalTopics = Number(overview?.totalTopics || 0);
    const groups = overview?.groups || [];
    const columns = overview?.columns || [];
    const backendRunning = !!overview?.syncRunning;
    const effectivelyBusy = syncBusy || backendRunning;

    const renderComment = (comment, depth = 0) => {
        const key = comment.commentId || `${comment.author}-${comment.sourceCreateTime}`;
        const comments = Array.isArray(comment.images) ? comment.images : [];
        const owner = commentsInfo.isOwnerComment(comment);
        const replies = commentsInfo.repliesByParent.get(String(comment.commentId || '')) || [];
        return (
            <div key={key} className={`zsxq-comment${owner ? ' is-owner' : ''}${depth > 0 ? ' is-reply' : ''}`}>
                <div className="zsxq-comment-head">
                    <span className="zsxq-comment-author">{comment.author || '匿名'}</span>
                    {owner ? <TopicTag kind="owner">星主</TopicTag> : null}
                    {comment.replyTo ? <span className="muted small">回复 {comment.replyTo}</span> : null}
                    <span className="zsxq-comment-time">{formatZsxqTime(comment.sourceCreateTime)}</span>
                </div>
                {comment.text ? (
                    <div className="zsxq-comment-text"><RichText raw={comment.text}/></div>
                ) : null}
                {comments.length ? (
                    <ImageGrid keys={comments} small onPreview={setImagePreview}/>
                ) : null}
                {replies.map((reply) => renderComment(reply, depth + 1))}
            </div>
        );
    };

    if (overviewLoading && !overview) {
        return (
            <div className="page-pad zsxq-page">
                <div className="list-state">
                    <CircularProgress size={24} aria-hidden="true"/>
                    <span>正在读取知识星球数据…</span>
                </div>
            </div>
        );
    }

    if (overview && !overview.configured && totalTopics === 0) {
        return (
            <div className="page-pad zsxq-page">
                <div className="page-header">
                    <div>
                        <h2>知识星球</h2>
                        <p className="muted">在客户端直连知识星球接口，把话题、专栏与评论同步到本机阅读。</p>
                    </div>
                </div>
                {message ? <div className={`banner ${messageKind}`} role={messageKind === 'error' ? 'alert' : 'status'}>{message}</div> : null}
                <Card variant="outlined" className="zsxq-setup">
                    <h3>连接知识星球</h3>
                    {desktopQrLogin ? (
                        <>
                            <div className="zsxq-qr-login">
                                <Button
                                    variant="contained"
                                    startIcon={<QrCode2OutlinedIcon/>}
                                    onClick={startQrLogin}
                                    disabled={qrLoginBusy || configSaving}
                                >
                                    {qrLoginBusy ? '等待扫码确认…' : '微信扫码登录'}
                                </Button>
                                <span className="field-hint">
                                    点击后弹出内嵌扫码窗口，用微信扫码并在手机上确认，会自动保存 Token 并同步到百度网盘。
                                </span>
                            </div>
                            <div className="zsxq-login-divider">或手动粘贴 Token</div>
                        </>
                    ) : null}
                    <ol className="zsxq-setup-steps">
                        <li>{desktopQrLogin ? '也可以' : '请'}粘贴知识星球 Token（兼容 <code>Bearer</code> 前缀或含 <code>zsxq_access_token</code> 的 Cookie 文本）。</li>
                        <li>客户端以 Cookie + 网页端签名直连 <code>api.zsxq.com</code>；Token 会保存到百度网盘应用目录 <code>.db/知识星球/config.json</code>（本机保留一份缓存）。</li>
                    </ol>
                    <TextField
                        className="jt-input zsxq-cookie-input"
                        fullWidth
                        multiline
                        rows={4}
                        value={cookieInput}
                        onChange={(event) => setCookieInput(event.target.value || '')}
                        placeholder="粘贴知识星球 Token"
                        slotProps={{htmlInput: {spellCheck: false}}}
                    />
                    {configError ? <div className="form-error" role="alert">{configError}</div> : null}
                    <div className="actions">
                        <Button variant="contained" size="small" onClick={saveConfig} disabled={configSaving}>
                            {configSaving ? '保存中…' : '保存 Token'}
                        </Button>
                        <Button
                            variant="outlined"
                            size="small"
                            onClick={refreshAll}
                            disabled={cloudPullBusy || configSaving}
                        >
                            {cloudPullBusy ? '读取中…' : '从百度网盘恢复'}
                        </Button>
                    </div>
                    <div className="field-hint zsxq-setup-hint">
                        打开本页时会从百度网盘读取 <code>.db/知识星球/config.json</code> 与已同步内容，也可点击「从百度网盘恢复」重试。本页不会自动同步帖子，点击「同步」拉取最新内容，或点击「刷新」拉取网盘共享数据；同步结果会回写百度网盘。同步内置请求间隔与风控冷却保护：若接口返回 1059 会自动暂停进入冷却。
                    </div>
                </Card>
            </div>
        );
    }

    if (detail || detailLoading || detailError) {
        const topicId = detail?.topicId || lastDetailIdRef.current;
        const columnIndex = openedColumn
            ? toc.findIndex((entry) => entry.id === topicId)
            : -1;
        const feedIndex = !openedColumn
            ? items.findIndex((item) => String(item.topicId || '') === String(topicId || ''))
            : -1;
        const prevEntry = columnIndex > 0 ? toc[columnIndex - 1] : null;
        const nextEntry = columnIndex >= 0 && columnIndex < toc.length - 1 ? toc[columnIndex + 1] : null;
        const showDetailNav = openedColumn
            ? toc.length > 0
            : (items.length > 1 || (items.length > 0 && hasMore));
        const prevDisabled = openedColumn
            ? !prevEntry
            : feedIndex <= 0;
        const nextDisabled = openedColumn
            ? !nextEntry
            : (feedIndex < 0 || (feedIndex >= items.length - 1 && !(hasMore && !listLoading)));
        const navPosition = openedColumn
            ? (columnIndex >= 0 ? `${columnIndex + 1} / ${toc.length}` : '')
            : (feedIndex >= 0 ? `${feedIndex + 1} / ${Math.max(total, items.length)}` : '');
        return (
            <div className="page-pad zsxq-page zsxq-detail-page">
                <div className="zsxq-detail-top">
                    <Button
                        variant="text"
                        size="small"
                        className="zsxq-back-btn"
                        onClick={closeDetail}
                        startIcon={<ChevronLeftIcon/>}
                    >
                        返回
                    </Button>
                    <div className="zsxq-detail-top-actions">
                        {detail ? (
                            <>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={syncCurrentTopic}
                                    disabled={syncTopicBusy || effectivelyBusy}
                                >
                                    {syncTopicBusy ? '同步中…' : '同步此话题'}
                                </Button>
                                <Button
                                    ref={detailMenuButtonRef}
                                    variant="outlined"
                                    size="small"
                                    onClick={() => setDetailMenuOpen((value) => !value)}
                                    aria-label="更多操作"
                                    endIcon={<MoreHorizIcon/>}
                                >
                                    更多
                                </Button>
                            </>
                        ) : null}
                    </div>
                </div>
                <Menu
                    open={detailMenuOpen}
                    anchorEl={detailMenuButtonRef.current}
                    onClose={() => setDetailMenuOpen(false)}
                    anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                    transformOrigin={{vertical: 'top', horizontal: 'right'}}
                >
                    <ListSubheader className="zsxq-menu-header">
                        {detail?.title || '帖子操作'}
                    </ListSubheader>
                    <MenuItem className="zsxq-menu-danger" onClick={askDeleteTopic}>删除帖子</MenuItem>
                    <Divider/>
                    <MenuItem onClick={() => setDetailMenuOpen(false)}>取消</MenuItem>
                </Menu>
                {message ? <div className={`banner ${messageKind}`} role={messageKind === 'error' ? 'alert' : 'status'}>{message}</div> : null}
                {detailLoading ? (
                    <div className="list-state">
                        <CircularProgress size={24} aria-hidden="true"/>
                        <span>正在加载帖子…</span>
                    </div>
                ) : detailError ? (
                    <div className="empty-panel">
                        <h3>无法打开帖子</h3>
                        <p>{detailError}</p>
                        <div className="actions">
                            <Button variant="outlined" size="small" onClick={closeDetail}>返回</Button>
                            <Button variant="contained" size="small" onClick={() => openTopic(lastDetailIdRef.current)}>
                                重试
                            </Button>
                        </div>
                    </div>
                ) : detail ? (
                    <>
                        <Card
                            variant="outlined"
                            className={`zsxq-post-detail${detail.groupOwner && detail.author === detail.groupOwner ? ' is-owner' : ''}`}
                        >
                            <CardContent className="zsxq-card-content">
                                <div className="zsxq-post-head">
                                    <div className="zsxq-post-author">
                                        <span className="zsxq-author-name">{detail.author || '匿名'}</span>
                                        <TopicTags topic={detail}/>
                                    </div>
                                    <span className="zsxq-post-time">{formatZsxqTime(detail.sourceCreateTime)}</span>
                                </div>
                                <div className="zsxq-post-meta">
                                    {detail.groupName ? <span>{detail.groupName}</span> : null}
                                    {Number(detail.likesCount) > 0 ? <span>赞 {detail.likesCount}</span> : null}
                                    {Number(detail.commentCount) > 0 ? <span>评论 {detail.commentCount}</span> : null}
                                    {detail.lastCommentTime ? <span>最近回复 {formatZsxqTime(detail.lastCommentTime)}</span> : null}
                                    {sourceUrl ? (
                                        <Button
                                            variant="text"
                                            size="small"
                                            className="link-btn"
                                            onClick={() => api.openExternal(sourceUrl).catch(() => {})}
                                            endIcon={<OpenInNewIcon fontSize="small"/>}
                                        >
                                            原文链接
                                        </Button>
                                    ) : null}
                                </div>

                                {isQaDetail ? (
                                    <div className="zsxq-qa">
                                        <div className="zsxq-qa-block">
                                            <div className="zsxq-qa-head">
                                                <TopicTag kind="qa">问答</TopicTag>
                                                <span className="zsxq-qa-label">提问人 {detail.author || '匿名'}</span>
                                                {detail.questionee ? <span className="zsxq-qa-label">被提问人 {detail.questionee}</span> : null}
                                                <TopicTag kind={detail.answered ? 'answered' : 'waiting'}>
                                                    {detail.answered ? '已回答' : '等待回答'}
                                                </TopicTag>
                                            </div>
                                            {detail.questionText || detail.digest ? (
                                                <div className="zsxq-qa-text">
                                                    <RichText raw={detail.questionText || detail.digest}/>
                                                </div>
                                            ) : null}
                                        </div>
                                        {(detail.answered && (detail.answerOwner || detail.answerText)) && detail.answerText ? (
                                            <div className="zsxq-qa-block is-answer">
                                                <div className="zsxq-qa-head">
                                                    <TopicTag kind="answered">回答</TopicTag>
                                                    {detail.answerOwner ? (
                                                        <span className="zsxq-qa-label">回答人 {detail.answerOwner}</span>
                                                    ) : null}
                                                </div>
                                                <div className="zsxq-qa-text">
                                                    <RichText raw={detail.answerText}/>
                                                </div>
                                            </div>
                                        ) : null}
                                    </div>
                                ) : null}

                                {articleHtml ? (
                                    <>
                                        {detail.articleTitle && !isQaDetail ? (
                                            <h1 className="zsxq-article-title">{detail.articleTitle}</h1>
                                        ) : null}
                                        <div
                                            className="zsxq-article-content"
                                            onClick={handleArticleClick}
                                            dangerouslySetInnerHTML={{__html: articleHtml}}
                                        />
                                    </>
                                ) : !isQaDetail ? (
                                    detail.digest ? (
                                        <div className="zsxq-post-text">
                                            <RichText raw={detail.digest}/>
                                        </div>
                                    ) : null
                                ) : null}

                                {isQaDetail || (!articleHtml && detailImages.length) || (articleHtml && !articleHasImages && detailImages.length) ? (
                                    <ImageGrid keys={detailImages} onPreview={setImagePreview}/>
                                ) : null}

                                {Array.isArray(detail.files) && detail.files.length ? (
                                    <div className="zsxq-post-files">
                                        <div className="zsxq-post-files-head">附件 {detail.files.length}</div>
                                        <List className="zsxq-file-list" disablePadding>
                                            {detail.files.map((file) => {
                                                const busy = downloadingFile === file.fileId;
                                                const importing = importingFile === file.fileId;
                                                const canImport = !!bookFormatOfFile(file);
                                                return (
                                                    <ListItem key={file.fileId} className="zsxq-file-item" divider>
                                                        <div className="zsxq-file-text">
                                                            <Typography component="h3" variant="body2">
                                                                {file.name || file.fileId || '附件'}
                                                            </Typography>
                                                            <Typography component="p" variant="caption">
                                                                {formatBytes(file.size)}
                                                            </Typography>
                                                        </div>
                                                        <div className="zsxq-file-actions">
                                                            {canImport ? (
                                                                <Button
                                                                    variant="text"
                                                                    size="small"
                                                                    onClick={() => importBook(file)}
                                                                    disabled={!!importingFile || !!downloadingFile}
                                                                >
                                                                    {importing
                                                                        ? <CircularProgress size={14} aria-hidden="true"/>
                                                                        : '导入书籍'}
                                                                </Button>
                                                            ) : null}
                                                            <Button
                                                                variant="text"
                                                                size="small"
                                                                onClick={() => downloadFile(file)}
                                                                disabled={!!downloadingFile || !!importingFile}
                                                            >
                                                                {busy
                                                                    ? <CircularProgress size={14} aria-hidden="true"/>
                                                                    : '下载'}
                                                            </Button>
                                                        </div>
                                                    </ListItem>
                                                );
                                            })}
                                        </List>
                                    </div>
                                ) : null}
                            </CardContent>
                        </Card>

                        {commentsInfo.all.length ? (
                            <Card variant="outlined" className="zsxq-comments">
                                <CardContent className="zsxq-card-content">
                                    <div className="zsxq-comments-head">
                                        <h3>评论（{commentsInfo.all.length}）</h3>
                                        {commentsInfo.ownerCount > 0 ? (
                                            <div className="zsxq-switch">
                                                <Switch
                                                    checked={detailOwnerOnly}
                                                    onChange={(event) => setDetailOwnerOnly(event.target.checked)}
                                                    size="small"
                                                    slotProps={{input: {'aria-label': '只看星主'}}}
                                                />
                                                <span>只看星主（{commentsInfo.ownerCount}）</span>
                                            </div>
                                        ) : null}
                                    </div>
                                    <div className="zsxq-comment-list">
                                        {(commentsExpanded ? commentsInfo.top : commentsInfo.top.slice(0, 12)).map((comment) => renderComment(comment))}
                                    </div>
                                    {commentsInfo.top.length > 12 ? (
                                        <div className="zsxq-comments-more">
                                            <Button
                                                variant="outlined"
                                                size="small"
                                                onClick={() => setCommentsExpanded((value) => !value)}
                                            >
                                                {commentsExpanded ? '收起评论' : `展开全部 ${commentsInfo.top.length} 条评论`}
                                            </Button>
                                        </div>
                                    ) : null}
                                </CardContent>
                            </Card>
                        ) : (
                            <div className="muted small zsxq-no-comments">暂无评论</div>
                        )}

                        {showDetailNav ? (
                            <div className="zsxq-article-nav">
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={() => navigateDetail(-1)}
                                    disabled={prevDisabled || detailNavBusy}
                                    startIcon={<ChevronLeftIcon/>}
                                >
                                    {openedColumn ? '上一篇' : '上一条'}
                                </Button>
                                <span className="muted small">
                                    {detailNavBusy ? '加载中…' : navPosition}
                                </span>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    className="zsxq-article-next"
                                    onClick={() => navigateDetail(1)}
                                    disabled={nextDisabled || detailNavBusy}
                                    endIcon={<ChevronRightIcon/>}
                                >
                                    {openedColumn ? '下一篇' : '下一条'}
                                </Button>
                            </div>
                        ) : null}
                    </>
                ) : null}
                <Modal
                    open={!!imagePreview}
                    title="图片预览"
                    width={920}
                    onClose={() => setImagePreview(null)}
                    footer={<Button onClick={() => setImagePreview(null)}>关闭</Button>}
                >
                    <div className="zsxq-image-preview">
                        {imagePreview ? <img src={imagePreview} alt="预览"/> : null}
                    </div>
                </Modal>
            </div>
        );
    }

    if (openedColumn) {
        const group = groups.find((g) => g.id === openedColumn.groupId);
        return (
            <div className="page-pad zsxq-page">
                <div className="zsxq-detail-top">
                    <Button
                        variant="text"
                        size="small"
                        className="zsxq-back-btn"
                        onClick={closeColumn}
                        startIcon={<ChevronLeftIcon/>}
                    >
                        返回
                    </Button>
                    <div className="zsxq-detail-title">
                        <h2>{openedColumn.name || '专栏'}</h2>
                        <p className="muted small">
                            {group?.name || ''}{group?.name ? ' · ' : ''}{toc.length} 篇
                        </p>
                    </div>
                </div>
                {message ? <div className={`banner ${messageKind}`} role={messageKind === 'error' ? 'alert' : 'status'}>{message}</div> : null}
                {openedColumn.description ? (
                    <p className="zsxq-column-desc">{openedColumn.description}</p>
                ) : null}
                {tocLoading ? (
                    <div className="list-state">
                        <CircularProgress size={24} aria-hidden="true"/>
                        <span>正在加载专栏目录…</span>
                    </div>
                ) : tocError ? (
                    <div className="empty-panel">
                        <p>{tocError}</p>
                        <Button variant="outlined" size="small" onClick={() => loadToc(openedColumn)}>重试</Button>
                    </div>
                ) : toc.length === 0 ? (
                    <div className="list-state">
                        <CollectionsOutlinedIcon className="zsxq-toc-empty-icon" aria-hidden="true"/>
                        <span>暂无专栏文章，等待同步任务拉取专栏内容。</span>
                    </div>
                ) : (
                    <List className="zsxq-toc-list" disablePadding>
                        {toc.map((entry, index) => (
                            <ListItem key={entry.id} disablePadding divider>
                                <ListItemButton className="zsxq-toc-item" onClick={() => openTopic(entry.id)}>
                                    <span className="zsxq-toc-index">{index + 1}</span>
                                    <div className="zsxq-toc-main">
                                        <Typography component="h3" variant="body2" className="zsxq-toc-title">
                                            {entry.deleted ? <TopicTag kind="deleted">已删除</TopicTag> : null}
                                            {entry.title || '无标题'}
                                        </Typography>
                                        <Typography component="p" variant="caption" className="zsxq-toc-time">
                                            {formatZsxqTime(entry.sourceCreateTime)}
                                        </Typography>
                                    </div>
                                </ListItemButton>
                            </ListItem>
                        ))}
                    </List>
                )}
            </div>
        );
    }

    return (
        <div className="page-pad zsxq-page">
            <div className="page-header zsxq-header">
                <div>
                    <h2>知识星球</h2>
                    <p className="muted zsxq-header-desc">
                        共 {totalTopics} 条话题 · {groups.length} 个星球 · {columns.length} 个专栏
                        {overview?.lastSyncAt ? ` · 上次同步 ${formatLocalTime(overview.lastSyncAt)}` : ''}
                    </p>
                </div>
                <div className="zsxq-header-actions">
                    <Button
                        variant="outlined"
                        size="small"
                        onClick={refreshAll}
                        disabled={cloudPullBusy || syncBusy || listInitial || tocLoading}
                    >
                        {cloudPullBusy ? '读取中…' : '刷新'}
                    </Button>
                    {overview?.configured ? (
                        <Button
                            variant="contained"
                            size="small"
                            onClick={() => runSync('incremental')}
                            disabled={syncBusy}
                        >
                            {syncBusy ? '同步中…' : '同步'}
                        </Button>
                    ) : (
                        <Button variant="contained" size="small" onClick={openConfigModal}>配置 Token</Button>
                    )}
                    {syncBusy ? (
                        <Button variant="outlined" color="error" size="small" onClick={cancelSync}>取消</Button>
                    ) : null}
                    <Button
                        ref={headerMenuButtonRef}
                        variant="outlined"
                        size="small"
                        onClick={() => setHeaderMenuOpen((value) => !value)}
                        disabled={effectivelyBusy}
                        aria-label="更多操作"
                        endIcon={<MoreHorizIcon/>}
                    >
                        更多
                    </Button>
                </div>
            </div>
            <Menu
                open={headerMenuOpen}
                anchorEl={headerMenuButtonRef.current}
                onClose={() => setHeaderMenuOpen(false)}
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
            >
                <ListSubheader className="zsxq-menu-header">
                    更多操作
                </ListSubheader>
                <MenuItem
                    disabled={effectivelyBusy || !overview?.configured}
                    onClick={() => {
                        setHeaderMenuOpen(false);
                        void runSync('backfill');
                    }}
                >
                    历史回填
                </MenuItem>
                <MenuItem onClick={openConfigModal}>配置 Token</MenuItem>
                {overview?.configured ? (
                    <MenuItem className="zsxq-menu-danger" onClick={askClearConfig}>清除 Token</MenuItem>
                ) : null}
                {totalTopics > 0 || columns.length > 0 ? (
                    <MenuItem className="zsxq-menu-danger" onClick={askClearData}>清空已同步数据</MenuItem>
                ) : null}
                <Divider/>
                <MenuItem onClick={() => setHeaderMenuOpen(false)}>取消</MenuItem>
            </Menu>

            {overview?.cooldownMinutes > 0 ? (
                <div className="banner warn">
                    知识星球风控冷却中，约 {overview.cooldownMinutes} 分钟后可重试；更换 Token 可清除冷却。
                </div>
            ) : null}
            {overview && !overview.configured ? (
                <div className="banner warn">尚未配置知识星球 Token，当前仅可浏览本机已同步内容。</div>
            ) : null}
            {overview?.lastSyncMessage && !effectivelyBusy && !message ? (
                <div className="banner info zsxq-last-sync">上次同步：{overview.lastSyncMessage}</div>
            ) : null}
            {effectivelyBusy ? (
                <div className="banner info zsxq-sync-progress">
                    <CircularProgress size={14} aria-hidden="true"/>
                    <span>{syncProgress || (backendRunning ? '后台同步进行中…' : '正在同步…')}</span>
                </div>
            ) : null}
            {message ? <div className={`banner ${messageKind}`} role={messageKind === 'error' ? 'alert' : 'status'}>{message}</div> : null}
            {listError ? <div className="banner error" role="alert">{listError}</div> : null}

            <div className="zsxq-toolbar">
                <ToggleButtonGroup
                    exclusive
                    size="small"
                    className="zsxq-tabs jt-segment"
                    value={tab}
                    onChange={(event, value) => {
                        if (value) setTab(value);
                    }}
                    aria-label="知识星球视图"
                >
                    <ToggleButton value="feed">动态</ToggleButton>
                    <ToggleButton value="columns">专栏</ToggleButton>
                </ToggleButtonGroup>
                {tab === 'feed' ? (
                    <>
                        <TextField
                            className="jt-searchbar zsxq-search"
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value || '')}
                            placeholder="搜索帖子内容"
                            slotProps={{
                                htmlInput: {'aria-label': '搜索帖子内容'},
                                input: {
                                    startAdornment: (
                                        <InputAdornment position="start">
                                            <SearchIcon fontSize="small"/>
                                        </InputAdornment>
                                    ),
                                },
                            }}
                        />
                        <div className="zsxq-switch">
                            <Switch
                                checked={ownerOnly}
                                onChange={(event) => setOwnerOnly(event.target.checked)}
                                size="small"
                                slotProps={{input: {'aria-label': '只看星主'}}}
                            />
                            <span>只看星主</span>
                        </div>
                        <Button
                            variant="outlined"
                            size="small"
                            className="zsxq-sort-btn"
                            onClick={() => setSortAsc((value) => !value)}
                            title={sortAsc ? '发布时间：正序' : '发布时间：倒序'}
                            startIcon={sortAsc
                                ? <ArrowUpwardOutlinedIcon fontSize="small"/>
                                : <ArrowDownwardOutlinedIcon fontSize="small"/>}
                        >
                            {sortAsc ? '正序' : '倒序'}
                        </Button>
                        <span className="muted small zsxq-total">{total} 条</span>
                    </>
                ) : (
                    <>
                        <TextField
                            className="jt-searchbar zsxq-search"
                            value={columnKeyword}
                            onChange={(event) => setColumnKeyword(event.target.value || '')}
                            placeholder="搜索专栏名称 / 简介"
                            slotProps={{
                                htmlInput: {'aria-label': '搜索专栏名称 / 简介'},
                                input: {
                                    startAdornment: (
                                        <InputAdornment position="start">
                                            <SearchIcon fontSize="small"/>
                                        </InputAdornment>
                                    ),
                                },
                            }}
                        />
                        <span className="muted small zsxq-total">{visibleColumns.length} 个专栏</span>
                    </>
                )}
            </div>

            {tab === 'feed' ? (
                listInitial && !items.length ? (
                    <div className="list-state">
                        <CircularProgress size={24} aria-hidden="true"/>
                        <span>正在加载帖子…</span>
                    </div>
                ) : !items.length ? (
                    <div className="empty-panel zsxq-empty">
                        <h3>{keyword.trim() ? `没有匹配「${keyword.trim()}」的内容` : '暂无内容'}</h3>
                        <p>
                            {overview?.configured
                                ? '点击右上角「同步」拉取最新话题；如需更早的内容，可在「更多」中选择「历史回填」。'
                                : '请先配置知识星球 Token 并同步。'}
                        </p>
                        {overview?.configured ? (
                            <div className="actions">
                                <Button
                                    variant="contained"
                                    size="small"
                                    onClick={() => runSync('incremental')}
                                    disabled={effectivelyBusy}
                                >
                                    同步
                                </Button>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={() => runSync('backfill')}
                                    disabled={effectivelyBusy}
                                >
                                    历史回填
                                </Button>
                            </div>
                        ) : null}
                    </div>
                ) : (
                    <div className="zsxq-feed-list">
                        {items.map((item) => (
                            <TopicCard key={item.topicId} item={item} onOpen={openTopic}/>
                        ))}
                        <div className="zsxq-feed-more">
                            {listLoading ? (
                                <CircularProgress size={24} aria-hidden="true"/>
                            ) : hasMore ? (
                                <Button
                                    variant="outlined"
                                    size="small"
                                    onClick={() => fetchFeed({pageNo: page + 1, reset: false})}
                                >
                                    加载更多
                                </Button>
                            ) : (
                                <span className="muted small">已加载全部 {items.length} 条</span>
                            )}
                        </div>
                    </div>
                )
            ) : (
                visibleColumns.length === 0 ? (
                    <div className="empty-panel zsxq-empty">
                        <h3>{columnKeyword.trim() ? '没有符合条件的专栏' : '暂无专栏'}</h3>
                        <p>点击右上角「同步」拉取专栏列表与文章。</p>
                    </div>
                ) : (
                    <List className="zsxq-column-list" disablePadding>
                        {visibleColumns.map((column) => (
                            <ListItem key={column.columnId} disablePadding divider>
                                <ListItemButton className="zsxq-column-item" onClick={() => openColumn(column)}>
                                    <ListItemIcon className="zsxq-column-icon">
                                        <CollectionsOutlinedIcon fontSize="small"/>
                                    </ListItemIcon>
                                    <div className="zsxq-column-text">
                                        <Typography component="h3" variant="body2">
                                            {column.name || column.columnId || '未命名专栏'}
                                        </Typography>
                                        {column.description ? (
                                            <Typography component="p" variant="body2">
                                                {column.description}
                                            </Typography>
                                        ) : null}
                                        <Typography component="p" variant="caption">
                                            {column.groupName ? `${column.groupName} · ` : ''}
                                            {Number(column.topicsCount) || 0} 篇
                                        </Typography>
                                    </div>
                                </ListItemButton>
                            </ListItem>
                        ))}
                    </List>
                )
            )}

            <Modal
                open={configOpen}
                title="知识星球 Token"
                width={640}
                onClose={configSaving || qrLoginBusy ? undefined : () => setConfigOpen(false)}
                footer={(
                    <>
                        <Button
                            color="inherit"
                            onClick={() => setConfigOpen(false)}
                            disabled={configSaving || qrLoginBusy}
                        >
                            取消
                        </Button>
                        <Button variant="contained" onClick={saveConfig} disabled={configSaving || qrLoginBusy}>
                            {configSaving ? '保存中…' : '保存'}
                        </Button>
                    </>
                )}
            >
                {desktopQrLogin ? (
                    <>
                        <div className="zsxq-qr-login">
                            <Button
                                variant="contained"
                                startIcon={<QrCode2OutlinedIcon/>}
                                onClick={startQrLogin}
                                disabled={qrLoginBusy || configSaving}
                            >
                                {qrLoginBusy ? '等待扫码确认…' : '微信扫码登录'}
                            </Button>
                            <span className="field-hint">
                                弹出内嵌扫码窗口，用微信扫码并确认后自动更换 Token 并同步到百度网盘。
                            </span>
                        </div>
                        <div className="zsxq-login-divider">或手动粘贴 Token</div>
                    </>
                ) : null}
                <div className="field-hint zsxq-cookie-hint">
                    粘贴知识星球 Token（兼容 <code>Bearer</code> 前缀或含 <code>zsxq_access_token</code> 的 Cookie 文本）。客户端以 Cookie + 网页端签名直连 <code>api.zsxq.com</code>，保存后会写入百度网盘 <code>.db/知识星球/config.json</code>，本机保留缓存副本。
                    {overview?.configured ? ` 当前已配置 Token，粘贴新的 Token${desktopQrLogin ? '或扫码登录' : ''}以更换。` : ''}
                </div>
                <TextField
                    className="jt-input"
                    fullWidth
                    multiline
                    rows={4}
                    label="知识星球 Token"
                    value={cookieInput}
                    onChange={(event) => setCookieInput(event.target.value || '')}
                    placeholder="粘贴知识星球 Token"
                    slotProps={{
                        inputLabel: {shrink: true},
                        htmlInput: {spellCheck: false},
                    }}
                />
                {configError ? <div className="form-error" role="alert">{configError}</div> : null}
                {overview?.configured ? (
                    <div className="actions zsxq-config-danger">
                        <Button
                            variant="text"
                            color="error"
                            size="small"
                            onClick={askClearConfig}
                            disabled={configSaving || qrLoginBusy}
                        >
                            清除 Token
                        </Button>
                    </div>
                ) : null}
            </Modal>

            <ConfirmModal
                open={!!confirm}
                title={confirm?.title}
                message={confirm?.message}
                confirmText={confirm?.confirmText}
                danger={!!confirm?.danger}
                busy={confirmBusy}
                onCancel={() => {
                    if (!confirmBusy) setConfirm(null);
                }}
                onConfirm={async () => {
                    if (!confirm?.action) return;
                    setConfirmBusy(true);
                    try {
                        await confirm.action();
                    } catch (err) {
                        setConfirm(null);
                        showMessage(errorText(err), 'error');
                    } finally {
                        setConfirmBusy(false);
                    }
                }}
            />
        </div>
    );
}
