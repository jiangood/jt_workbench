import React, {useEffect, useMemo, useState} from 'react';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import AddIcon from '@mui/icons-material/Add';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import LocalOfferOutlinedIcon from '@mui/icons-material/LocalOfferOutlined';
import {errorText} from '../api.js';
import {ConfirmModal, PromptModal} from '../components/Modal.jsx';

function noteTagsOf(note) {
    return Array.isArray(note?.tags) ? note.tags : [];
}

export default function NotesTagsPage({
    index,
    onBack,
    onCreate,
    onRename,
    onDelete,
}) {
    const tags = useMemo(() => {
        const list = [...(index?.tags || [])].filter((tag) => tag && tag.id);
        list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
        return list;
    }, [index?.tags]);
    const notes = index?.notes || {};
    const [prompt, setPrompt] = useState(null);
    const [confirm, setConfirm] = useState(null);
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

    const tagCounts = useMemo(() => {
        const counts = new Map();
        for (const note of Object.values(notes || {})) {
            if (!note || note.deletedAt) continue;
            for (const tagId of new Set(noteTagsOf(note))) {
                counts.set(tagId, (counts.get(tagId) || 0) + 1);
            }
        }
        return counts;
    }, [notes]);
    const activeNotes = useMemo(() => (
        Object.values(notes || {}).filter((note) => note && !note.deletedAt)
    ), [notes]);
    const untaggedCount = useMemo(() => (
        activeNotes.filter((note) => noteTagsOf(note).length === 0).length
    ), [activeNotes]);

    const openCreate = () => {
        setPrompt({
            mode: 'create',
            title: '新建标签',
            label: '标签名称',
            initialValue: '',
            confirmText: '创建',
        });
    };

    const openRename = (tag) => {
        setPrompt({
            mode: 'rename',
            tag,
            title: '重命名标签',
            label: '标签名称',
            initialValue: tag.name || '',
            confirmText: '保存',
        });
    };

    const askDelete = (tag) => {
        const name = tag.name || '未命名标签';
        const noteCount = tagCounts.get(tag.id) || 0;
        setConfirm({
            tag,
            title: '删除标签',
            message: noteCount > 0
                ? `确定删除标签「${name}」？标签内的 ${noteCount} 篇笔记不会被删除，只会移除该标签。`
                : `确定删除标签「${name}」？`,
            confirmText: '删除标签',
        });
    };

    const submitPrompt = async (value) => {
        if (!prompt) return;
        const name = value.trim();
        if (prompt.mode === 'rename') {
            await onRename(prompt.tag.id, name);
            const oldName = prompt.tag.name || '未命名标签';
            setPrompt(null);
            flash(oldName === name ? '标签名称未变化' : `已重命名为「${name}」`);
            return;
        }
        await onCreate(name);
        setPrompt(null);
        flash(`已创建标签「${name}」`);
    };

    const confirmDelete = async () => {
        if (!confirm) return;
        const tag = confirm.tag;
        try {
            await onDelete(tag.id);
            setConfirm(null);
            flash(`已删除标签「${tag.name || '未命名标签'}」`);
        } catch (err) {
            setConfirm(null);
            setError(errorText(err));
        }
    };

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
                        <h2>标签管理</h2>
                        <p className="muted">
                            统一管理笔记标签，可新建、重命名或删除；标签变更会同步到百度网盘笔记索引。
                        </p>
                    </div>
                </div>
                <div className="actions notes-folders-actions">
                    <Button
                        variant="contained"
                        size="small"
                        startIcon={<AddIcon/>}
                        onClick={openCreate}
                    >
                        新建标签
                    </Button>
                </div>
            </div>

            {error ? <div className="banner error small" role="alert">{error}</div> : null}
            {message ? <div className="banner info small" role="status">{message}</div> : null}

            <div className="notes-folders-summary">
                <span>共 {tags.length} 个标签</span>
                <span>{activeNotes.length} 篇笔记，其中 {untaggedCount} 篇未添加标签</span>
            </div>

            {tags.length === 0 ? (
                <div className="folder-manage-empty">
                    <LocalOfferOutlinedIcon aria-hidden="true"/>
                    <div>暂无标签</div>
                    <p className="muted">创建标签后，可以在编辑笔记时为笔记选择标签。</p>
                    <Button variant="outlined" size="small" startIcon={<AddIcon/>} onClick={openCreate}>
                        新建标签
                    </Button>
                </div>
            ) : (
                <div className="folder-manage-list">
                    {tags.map((tag) => {
                        const name = tag.name || '未命名标签';
                        const noteCount = tagCounts.get(tag.id) || 0;
                        return (
                            <div className="folder-manage-row" key={tag.id}>
                                <div className="folder-manage-main">
                                    <span className="folder-manage-icon">
                                        <LocalOfferOutlinedIcon fontSize="small" aria-hidden="true"/>
                                    </span>
                                    <div className="folder-manage-text">
                                        <div className="folder-manage-name" title={name}>{name}</div>
                                        <div className="folder-manage-meta">
                                            <span>{noteCount} 篇笔记</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="folder-manage-actions">
                                    <IconButton
                                        size="small"
                                        title="重命名"
                                        aria-label={`重命名标签「${name}」`}
                                        onClick={() => openRename(tag)}
                                    >
                                        <EditOutlinedIcon fontSize="small"/>
                                    </IconButton>
                                    <IconButton
                                        size="small"
                                        color="error"
                                        title="删除标签"
                                        aria-label={`删除标签「${name}」`}
                                        onClick={() => askDelete(tag)}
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
        </div>
    );
}
