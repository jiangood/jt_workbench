import React, {useEffect, useMemo, useState} from 'react';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import AddIcon from '@mui/icons-material/Add';
import ArrowDownwardOutlinedIcon from '@mui/icons-material/ArrowDownwardOutlined';
import ArrowUpwardOutlinedIcon from '@mui/icons-material/ArrowUpwardOutlined';
import CheckIcon from '@mui/icons-material/Check';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import CreateNewFolderOutlinedIcon from '@mui/icons-material/CreateNewFolderOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import DriveFileMoveOutlinedIcon from '@mui/icons-material/DriveFileMoveOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import {errorText} from '../api.js';
import {ConfirmModal, Modal, PromptModal} from '../components/Modal.jsx';
import {folderDescendantIds, folderTree} from '../notes.js';

function MoveFolderModal({folder, folders, tree, onClose, onMove}) {
    const [pendingId, setPendingId] = useState(null);
    const [error, setError] = useState('');
    const open = !!folder;

    useEffect(() => {
        if (!open) return;
        setPendingId(null);
        setError('');
    }, [open, folder?.id]);

    const descendants = useMemo(
        () => (folder ? folderDescendantIds(folders, folder.id) : new Set()),
        [folder, folders],
    );
    const options = useMemo(
        () => tree.filter((item) => item.folder.id !== folder?.id && !descendants.has(item.folder.id)),
        [tree, folder, descendants],
    );

    const choose = async (targetParentId) => {
        if (!folder || pendingId) return;
        const currentParentId = folder.parentId || null;
        const target = targetParentId || null;
        if (currentParentId === target) {
            onClose?.();
            return;
        }
        setPendingId(target || '__root__');
        setError('');
        try {
            await onMove(folder.id, target);
            onClose?.();
        } catch (err) {
            setError(errorText(err));
            setPendingId(null);
        }
    };

    return (
        <Modal
            open={open}
            title="调整上级文件夹"
            onClose={pendingId ? undefined : onClose}
            width={420}
            footer={(
                <Button color="inherit" onClick={onClose} disabled={!!pendingId}>取消</Button>
            )}
        >
            <div className="field-hint" style={{marginBottom: 10}}>
                选择「{folder?.name || '未命名文件夹'}」的新上级文件夹：
            </div>
            {error ? <div className="banner error small" role="alert">{error}</div> : null}
            <List className="folder-move-list" disablePadding>
                <ListItemButton
                    selected={!folder?.parentId}
                    disabled={!!pendingId}
                    onClick={() => choose(null)}
                >
                    <ListItemIcon sx={{minWidth: 32}}>
                        <CheckIcon
                            fontSize="small"
                            sx={{visibility: folder && !folder.parentId ? 'visible' : 'hidden'}}
                        />
                    </ListItemIcon>
                    <ListItemText primary="顶层文件夹" secondary="不放入任何上级文件夹" />
                </ListItemButton>
                {options.map((item) => {
                    const selected = folder?.parentId === item.folder.id;
                    return (
                        <ListItemButton
                            key={item.folder.id}
                            selected={selected}
                            disabled={!!pendingId}
                            style={{paddingLeft: 12 + item.depth * 18}}
                            onClick={() => choose(item.folder.id)}
                        >
                            <ListItemIcon sx={{minWidth: 32}}>
                                <CheckIcon
                                    fontSize="small"
                                    sx={{visibility: selected ? 'visible' : 'hidden'}}
                                />
                            </ListItemIcon>
                            <ListItemText
                                primary={item.folder.name || '未命名文件夹'}
                                secondary={item.path}
                            />
                        </ListItemButton>
                    );
                })}
            </List>
        </Modal>
    );
}

export default function NotesFoldersPage({
    index,
    onBack,
    onCreate,
    onRename,
    onMove,
    onReorder,
    onDelete,
}) {
    const folders = index?.folders || [];
    const notes = index?.notes || {};
    const [prompt, setPrompt] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [moveFolder, setMoveFolder] = useState(null);
    const [reordering, setReordering] = useState('');
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');

    const flash = (text) => {
        setMessage(text);
        setError('');
    };

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3500);
        return () => window.clearTimeout(timer);
    }, [message]);

    const tree = useMemo(() => folderTree(folders), [folders]);
    const siblingPositions = useMemo(() => {
        const groups = new Map();
        for (const item of tree) {
            const key = item.folder.parentId || '';
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(item.folder.id);
        }
        const positions = new Map();
        for (const ids of groups.values()) {
            ids.forEach((id, index) => {
                positions.set(id, {canUp: index > 0, canDown: index < ids.length - 1});
            });
        }
        return positions;
    }, [tree]);
    const noteCounts = useMemo(() => {
        const counts = new Map();
        let ungrouped = 0;
        for (const note of Object.values(notes || {})) {
            if (!note || note.deletedAt) continue;
            if (!note.folderId) {
                ungrouped += 1;
                continue;
            }
            counts.set(note.folderId, (counts.get(note.folderId) || 0) + 1);
        }
        return {byFolder: counts, ungrouped};
    }, [notes]);
    const childCounts = useMemo(() => {
        const counts = new Map();
        for (const folder of folders) {
            if (!folder?.parentId) continue;
            counts.set(folder.parentId, (counts.get(folder.parentId) || 0) + 1);
        }
        return counts;
    }, [folders]);
    const activeCount = Object.values(notes || {}).filter((note) => note && !note.deletedAt).length;

    const openCreate = (folder, parentPath) => {
        setPrompt({
            mode: parentPath ? 'child' : 'create',
            parentId: folder?.id || null,
            parentPath: parentPath || null,
            title: parentPath ? '新建子文件夹' : '新建文件夹',
            label: parentPath ? `文件夹名称（上级：${parentPath}）` : '文件夹名称',
            initialValue: '',
            confirmText: '创建',
        });
    };

    const openRename = (folder) => {
        setPrompt({
            mode: 'rename',
            folder,
            title: '重命名文件夹',
            label: '文件夹名称',
            initialValue: folder.name || '',
            confirmText: '保存',
        });
    };

    const askDelete = (item) => {
        const folder = item.folder;
        const name = folder.name || '未命名文件夹';
        const noteCount = noteCounts.byFolder.get(folder.id) || 0;
        const childCount = childCounts.get(folder.id) || 0;
        const parts = [`确定删除文件夹「${item.path || name}」？`];
        parts.push(noteCount > 0
            ? `其中 ${noteCount} 篇笔记不会被删除，会变为未分类。`
            : '文件夹内笔记不会被删除。');
        if (childCount > 0) parts.push(`其下 ${childCount} 个子文件夹会提升到上一级。`);
        setConfirm({
            folder,
            title: '删除文件夹',
            message: parts.join(''),
            confirmText: '删除文件夹',
        });
    };

    const submitPrompt = async (value) => {
        if (!prompt) return;
        const name = value.trim();
        if (prompt.mode === 'rename') {
            await onRename(prompt.folder.id, name);
            const oldName = prompt.folder.name || '未命名文件夹';
            setPrompt(null);
            flash(oldName === name ? '文件夹名称未变化' : `已重命名为「${name}」`);
            return;
        }
        await onCreate(name, prompt.parentId || null);
        const parentPath = prompt.parentPath;
        setPrompt(null);
        flash(parentPath ? `已在「${parentPath}」下创建「${name}」` : `已创建文件夹「${name}」`);
    };

    const moveOrder = async (folder, offset) => {
        if (!onReorder || reordering) return;
        setReordering(folder.id);
        setError('');
        try {
            await onReorder(folder.id, offset);
            flash(`已${offset < 0 ? '上移' : '下移'}文件夹「${folder.name || '未命名文件夹'}」`);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setReordering('');
        }
    };

    const confirmDelete = async () => {
        if (!confirm) return;
        const folder = confirm.folder;
        try {
            await onDelete(folder.id);
            setConfirm(null);
            flash(`已删除文件夹「${folder.name || '未命名文件夹'}」`);
        } catch (err) {
            setConfirm(null);
            setError(errorText(err));
        }
    };

    const moveFolderPath = useMemo(() => {
        if (!moveFolder) return '';
        return tree.find((item) => item.folder.id === moveFolder.id)?.path || moveFolder.name || '';
    }, [moveFolder, tree]);

    return (
        <div className="page-pad notes-folders-page">
            <div className="page-header notes-folders-header">
                <div className="notes-folders-header-main">
                    <Button
                        variant="text"
                        size="small"
                        className="notes-folders-back-btn"
                        onClick={onBack}
                        aria-label="返回笔记"
                        startIcon={<ChevronLeftIcon/>}
                    >
                        返回笔记
                    </Button>
                    <div>
                        <h2>文件夹管理</h2>
                        <p className="muted">
                            统一管理笔记文件夹，可新建子文件夹、重命名、调整上级、排序或删除；文件夹变更会同步到百度网盘笔记索引。
                        </p>
                    </div>
                </div>
                <div className="actions notes-folders-actions">
                    <Button
                        variant="contained"
                        size="small"
                        startIcon={<AddIcon/>}
                        onClick={() => openCreate(null, null)}
                    >
                        新建文件夹
                    </Button>
                </div>
            </div>

            {error ? <div className="banner error small" role="alert">{error}</div> : null}
            {message ? <div className="banner info small" role="status">{message}</div> : null}

            <div className="notes-folders-summary">
                <span>共 {folders.length} 个文件夹</span>
                <span>{activeCount} 篇笔记，其中 {noteCounts.ungrouped} 篇未分类</span>
            </div>

            {tree.length === 0 ? (
                <div className="folder-manage-empty">
                    <FolderOutlinedIcon aria-hidden="true"/>
                    <div>暂无文件夹</div>
                    <p className="muted">创建文件夹后，可以在编辑笔记时选择文件夹，也可以继续添加子文件夹。</p>
                    <Button variant="outlined" size="small" startIcon={<AddIcon/>} onClick={() => openCreate(null, null)}>
                        新建文件夹
                    </Button>
                </div>
            ) : (
                <div className="folder-manage-list">
                    {tree.map((item) => {
                        const folder = item.folder;
                        const name = folder.name || '未命名文件夹';
                        const noteCount = noteCounts.byFolder.get(folder.id) || 0;
                        const childCount = childCounts.get(folder.id) || 0;
                        const position = siblingPositions.get(folder.id) || {canUp: false, canDown: false};
                        return (
                            <div className="folder-manage-row" key={folder.id}>
                                <div
                                    className="folder-manage-main"
                                    style={{paddingLeft: item.depth * 20}}
                                >
                                    <span className="folder-manage-icon">
                                        <FolderOutlinedIcon fontSize="small" aria-hidden="true"/>
                                    </span>
                                    <div className="folder-manage-text">
                                        <div className="folder-manage-name" title={item.path || name}>{name}</div>
                                        <div className="folder-manage-meta">
                                            <span>{item.path || name}</span>
                                            <span>{noteCount} 篇笔记</span>
                                            {childCount > 0 ? <span>{childCount} 个子文件夹</span> : null}
                                        </div>
                                    </div>
                                </div>
                                <div className="folder-manage-actions">
                                    <IconButton
                                        size="small"
                                        title="上移"
                                        aria-label={`上移文件夹「${item.path || name}」`}
                                        disabled={!position.canUp || !!reordering}
                                        onClick={() => moveOrder(folder, -1)}
                                    >
                                        <ArrowUpwardOutlinedIcon fontSize="small"/>
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        title="下移"
                                        aria-label={`下移文件夹「${item.path || name}」`}
                                        disabled={!position.canDown || !!reordering}
                                        onClick={() => moveOrder(folder, 1)}
                                    >
                                        <ArrowDownwardOutlinedIcon fontSize="small"/>
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        title="新建子文件夹"
                                        aria-label={`在「${item.path || name}」下新建子文件夹`}
                                        onClick={() => openCreate(folder, item.path || name)}
                                    >
                                        <CreateNewFolderOutlinedIcon fontSize="small"/>
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        title="重命名"
                                        aria-label={`重命名文件夹「${item.path || name}」`}
                                        onClick={() => openRename(folder)}
                                    >
                                        <EditOutlinedIcon fontSize="small"/>
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        title="调整上级"
                                        aria-label={`调整文件夹「${item.path || name}」的上级`}
                                        onClick={() => setMoveFolder(folder)}
                                    >
                                        <DriveFileMoveOutlinedIcon fontSize="small"/>
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        color="error"
                                        title="删除文件夹"
                                        aria-label={`删除文件夹「${item.path || name}」`}
                                        onClick={() => askDelete(item)}
                                    >
                                        <DeleteOutlineIcon fontSize="small"/>
                                    </IconButton>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            <PromptModal
                open={!!prompt}
                title={prompt?.title}
                label={prompt?.label}
                initialValue={prompt?.initialValue}
                confirmText={prompt?.confirmText}
                onCancel={() => setPrompt(null)}
                onConfirm={submitPrompt}
            />

            <ConfirmModal
                open={!!confirm}
                title={confirm?.title}
                message={confirm?.message}
                confirmText={confirm?.confirmText}
                danger
                onCancel={() => setConfirm(null)}
                onConfirm={confirmDelete}
            />

            <MoveFolderModal
                folder={moveFolder}
                folders={folders}
                tree={tree}
                onClose={() => setMoveFolder(null)}
                onMove={async (folderId, parentId) => {
                    await onMove(folderId, parentId);
                    const target = parentId ? (tree.find((item) => item.folder.id === parentId)?.path || '目标文件夹') : '顶层';
                    flash(`已将「${moveFolderPath || '文件夹'}」调整到「${target}」`);
                }}
            />
        </div>
    );
}
