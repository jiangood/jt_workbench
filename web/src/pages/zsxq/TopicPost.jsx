import React from 'react'
import CheckCircleFilled from '@ant-design/icons/CheckCircleFilled';
import CheckCircleOutlined from '@ant-design/icons/CheckCircleOutlined';
import DownloadOutlined from '@ant-design/icons/DownloadOutlined';
import PaperClipOutlined from '@ant-design/icons/PaperClipOutlined';
import StarFilled from '@ant-design/icons/StarFilled';
import StarOutlined from '@ant-design/icons/StarOutlined';
import SyncOutlined from '@ant-design/icons/SyncOutlined';
import {Button, Image, message, Switch, Tag, Tooltip} from 'antd'
import {HttpClient, PermUtils} from '@jiangood/open-admin'
import {fileDownloadUrl, fmtSize, fmtTime, imageSrc, topicImages, topicSourceUrl} from './media'
import {parseZsxqText} from './richText'
import {sanitizeArticleHtml} from './articleContent'

/** 摘要超过该长度时默认折叠，避免单条帖子占满整屏 */
const CLAMP_THRESHOLD = 600

/** 单条星球话题：作者、正文、图片与评论；折叠/只看星主评论由组件自身维护 */
export default class TopicPost extends React.Component {
    state = {
        expanded: false,
        ownerCommentOnly: false,
        commentsExpanded: false,
        previewIndex: -1,
        favoriteLoading: false,
        syncLoading: false,
    }

    toggleExpanded = () => this.setState(prev => ({expanded: !prev.expanded}))

    toggleOwnerComments = () => this.setState(prev => ({ownerCommentOnly: !prev.ownerCommentOnly}))

    toggleCommentsExpanded = () => this.setState(prev => ({commentsExpanded: !prev.commentsExpanded}))

    togglePreview = (index, open) => this.setState({previewIndex: open ? index : -1})

    toggleRead = async () => {
        const {item, onReadChange} = this.props
        const nextRead = !item.read
        const rs = await HttpClient.post('admin/zsxq/read', {id: item.id, read: nextRead})
        const next = rs?.data?.read ?? nextRead
        if (onReadChange) onReadChange(item.id, !!next)
    }

    /** 收藏/取消收藏：先调用星球真实接口，成功后再更新列表状态 */
    toggleFavorite = async () => {
        const {item, onFavoriteChange} = this.props
        if (this.state.favoriteLoading) return
        const nextFavorite = !item.favorite
        this.setState({favoriteLoading: true})
        try {
            const rs = await HttpClient.post('admin/zsxq/favorite', {
                id: item.id,
                favorite: nextFavorite,
            })
            const next = rs?.data?.favorite ?? nextFavorite
            if (onFavoriteChange) onFavoriteChange(item.id, !!next)
        } finally {
            this.setState({favoriteLoading: false})
        }
    }

    /** 收藏按钮：卡片第二行与底部操作行共用，状态同源联动 */
    renderFavoriteToggle = () => {
        const {item} = this.props
        const {favoriteLoading} = this.state
        const active = !!item.favorite
        const label = active ? '取消收藏' : '收藏到知识星球'
        return <Tooltip title={label}>
            <Button type='text' size='small'
                    className={`zsxq-post-mark-btn zsxq-post-favorite${active ? ' is-favorite' : ''}`}
                    aria-label={label}
                    loading={favoriteLoading}
                    icon={active ? <StarFilled/> : <StarOutlined/>}
                    onClick={this.toggleFavorite}/>
        </Tooltip>
    }

    /** 标记已读/未读按钮；卡片第二行与底部操作行共用，状态同源联动 */
    renderReadToggle = () => {
        const {item} = this.props
        const label = item.read ? '标为未读' : '标记已读'
        return <Tooltip title={label}>
            <Button type='text' size='small'
                    className={`zsxq-post-mark-btn${item.read ? ' is-read' : ''}`}
                    aria-label={label}
                    icon={item.read ? <CheckCircleFilled/> : <CheckCircleOutlined/>}
                    onClick={this.toggleRead}/>
        </Tooltip>
    }

    /** 单独同步此话题：重新拉取详情/评论/图片/附件；需 zsxq:manage；成功后通知父级刷新 */
    syncTopic = async () => {
        const {item, onSynced} = this.props
        if (this.state.syncLoading) return
        const topicId = item.topicId || item.id
        if (!topicId) return
        this.setState({syncLoading: true})
        try {
            const rs = await HttpClient.post('admin/zsxq/sync-topic', {topicId: String(topicId)})
            const data = rs?.data || {}
            const text = data.message || '已同步'
            if (data.status === 'SKIPPED') {
                message.info(text)
            } else if (data.status === 'FAILED' || data.status === 'EXCEPTION' || data.status === 'CANCELLED') {
                message.error(text)
            } else {
                message.success(text)
            }
            onSynced?.(item.id)
        } finally {
            this.setState({syncLoading: false})
        }
    }

    /** 同步此话题按钮（仅 zsxq:manage） */
    renderSyncToggle = () => {
        if (!PermUtils.isPermitted('zsxq:manage')) return null
        const {syncLoading} = this.state
        return <Tooltip title='同步此话题'>
            <Button type='text' size='small'
                    className='zsxq-post-mark-btn'
                    aria-label='同步此话题'
                    icon={<SyncOutlined/>}
                    loading={syncLoading}
                    onClick={this.syncTopic}/>
        </Tooltip>
    }

    renderTextParts = (parts) => parts.map((part, index) => part.href
        ? <a key={index} className='zsxq-rich-link' href={part.href} target='_blank' rel='noreferrer'>
            {part.value}
        </a>
        : <React.Fragment key={index}>{part.value}</React.Fragment>)

    renderRichText = (raw) => this.renderTextParts(parseZsxqText(raw))

    render() {
        const {
            item,
            comments = [],
            files = [],
            isOwner = false,
            meta = null,
            distinguishOwner = true,
            showSourceLink = true,
            collapseCommentsWithoutOwner = false,
        } = this.props
        const {expanded, ownerCommentOnly, commentsExpanded, previewIndex} = this.state
        const markedIsOwner = distinguishOwner && isOwner
        const articleHtml = sanitizeArticleHtml(item.articleContent, item.articleTitle)
        const hasArticleContent = !!articleHtml.trim()
        const images = hasArticleContent ? [] : topicImages(item)
        // 问答帖（type=q&a）：渲染提问/回答区块，不重复展示 digest 摘要
        const isQa = item.type === 'q&a'
        const questionText = item.questionText || ''
        const answerText = item.answerText || ''
        const answered = !!item.answered
        const ownerComments = distinguishOwner ? comments.filter(c => c.owner) : []
        const shownComments = distinguishOwner && ownerCommentOnly ? ownerComments : comments
        // 楼中楼回复：parent 在本次结果里时挂到父评论下，父评论缺失（超出同步范围）时退化为顶层展示
        const commentIds = new Set(comments.map(c => String(c.id || c.commentId || '')))
        const topComments = shownComments.filter(c => !c.parent || !commentIds.has(String(c.parent)))
        const repliesByParent = new Map()
        shownComments.forEach(c => {
            const parent = String(c.parent || '')
            if (!parent || !commentIds.has(parent) || parent === String(c.id || '')) return
            if (!repliesByParent.has(parent)) repliesByParent.set(parent, [])
            repliesByParent.get(parent).push(c)
        })
        const commentTotal = comments.length || Number(item.commentCount) || 0
        const shouldCollapseComments = distinguishOwner && collapseCommentsWithoutOwner
            && comments.length > 0 && ownerComments.length === 0
        const commentsCollapsed = shouldCollapseComments && !commentsExpanded
        const commentsListId = `zsxq-comments-${String(item.topicId || item.id || 'post').replace(/[^a-zA-Z0-9_-]/g, '-')}`
        const textParts = parseZsxqText(item.digest || '')
        const text = textParts.map(part => part.value).join('')
        const longText = text.length > CLAMP_THRESHOLD
        // 原文地址：专栏长文优先同步到的 articleUrl；其余帖子回退到星球话题详情页
        const sourceUrl = topicSourceUrl(item)

        return <article className={`zsxq-post${markedIsOwner ? ' is-owner' : ''}${item.read ? ' is-read' : ''}`}>
            <div className='zsxq-post-head'>
                <div className='zsxq-post-author'>
                    <span>{item.author || '匿名'}</span>
                    {markedIsOwner ? <Tag color='magenta' bordered={false}>星主</Tag> : null}
                    {item.digested ? <Tag color='gold' bordered={false} title='精华'>精华</Tag> : null}
                    {item.read ? <Tag bordered={false}>已读</Tag> : null}
                </div>
                <span className='zsxq-post-time'>{fmtTime(item.sourceCreateTime)}</span>
            </div>

            <div className='zsxq-post-meta'>
                {meta}
                {showSourceLink && sourceUrl ? <a className='zsxq-post-source' href={sourceUrl} target='_blank'
                                                  rel='noreferrer' title='点击查看原文'>原文链接</a> : null}
                {Number(item.likesCount) > 0 ? <span>赞 {item.likesCount}</span> : null}
                {commentTotal > 0 ? <span>评论 {commentTotal}</span> : null}
                {item.lastCommentTime ? <span>最近回复 {fmtTime(item.lastCommentTime)}</span> : null}
                {this.renderFavoriteToggle()}
                {this.renderReadToggle()}
                {this.renderSyncToggle()}
            </div>

            {isQa ? <div className='zsxq-qa'>
                <div className='zsxq-qa-question'>
                    <div className='zsxq-qa-head'>
                        <Tag color='blue' bordered={false}>问答</Tag>
                        <span className='zsxq-qa-label'>提问人 {item.author || '匿名'}</span>
                        {item.questionee ? <span className='zsxq-qa-label'>被提问人 {item.questionee}</span> : null}
                        <Tag color={answered ? 'green' : 'gold'} bordered={false}>
                            {answered ? '已回答' : '等待回答'}
                        </Tag>
                    </div>
                    {questionText ? <div className='zsxq-qa-text'>{this.renderRichText(questionText)}</div> : null}
                </div>
                {answered && (item.answerOwner || answerText) ? <div className='zsxq-qa-answer'>
                    <div className='zsxq-qa-head'>
                        <Tag color='green' bordered={false}>回答</Tag>
                        {item.answerOwner ? <span className='zsxq-qa-label'>回答人 {item.answerOwner}</span> : null}
                    </div>
                    {answerText ? <div className='zsxq-qa-text'>{this.renderRichText(answerText)}</div> : null}
                </div> : null}
            </div> : null}

            {hasArticleContent ? <>
                {item.articleTitle ? <h2 className='zsxq-article-title'>{item.articleTitle}</h2> : null}
                <div className='zsxq-article-content' dangerouslySetInnerHTML={{__html: articleHtml}}/>
            </> : (!isQa && text) ? <>
                <div className={`zsxq-post-text${longText && !expanded ? ' is-clamped' : ''}`}>{this.renderTextParts(textParts)}</div>
                {longText ? <button type='button' className='zsxq-post-toggle' onClick={this.toggleExpanded}>
                    {expanded ? '收起' : '展开全文'}
                </button> : null}
            </> : images.length ? null : (isQa ? null : <div className='zsxq-post-text'>
                {item.columnId ? (showSourceLink && sourceUrl ? '（正文待同步，可先查看原文）' : '（正文待同步）') : '（无内容）'}
            </div>)}

            {images.length ? <div className='zsxq-post-images'>
                {images.map((img, idx) => {
                    const src = imageSrc(img)
                    const alt = `帖子图片 ${idx + 1}`
                    return <Image
                        key={`${img}-${idx}`}
                        src={src}
                        alt={alt}
                        loading='lazy'
                        classNames={{root: 'zsxq-post-image'}}
                        preview={{
                            open: previewIndex === idx,
                            onOpenChange: open => this.togglePreview(idx, open),
                            // 预览态下再次点击图片即关闭，回到信息流中的缩略图
                            imageRender: node => React.cloneElement(node, {
                                className: `${node.props.className || ''} zsxq-post-preview-img`,
                                onClick: () => this.togglePreview(idx, false),
                            }),
                        }}
                    />
                })}
            </div> : null}

            {files.length ? <div className='zsxq-post-files'>
                <div className='zsxq-post-files-head'>
                    <PaperClipOutlined/>
                    <span>附件 {files.length}</span>
                </div>
                <ul className='zsxq-post-file-list'>
                    {files.map((file, idx) => {
                        const href = fileDownloadUrl(item.topicId, file.fileId)
                        if (!href) return null
                        const label = file.name || `附件 ${idx + 1}`
                        const size = fmtSize(file.size)
                        return <li key={file.fileId || idx}>
                            <a className='zsxq-post-file' href={href} title={`下载 ${label}`}>
                                <DownloadOutlined className='zsxq-post-file-icon'/>
                                <span className='zsxq-post-file-name'>{label}</span>
                                {size ? <span className='zsxq-post-file-size'>{size}</span> : null}
                            </a>
                        </li>
                    })}
                </ul>
            </div> : null}

            <div className='zsxq-post-actions'>
                {this.renderFavoriteToggle()}
                {this.renderReadToggle()}
            </div>

            {comments.length ? <div className='zsxq-post-comments'>
                <div className='zsxq-comments-head'>
                    <span>评论 {shownComments.length}{distinguishOwner && ownerCommentOnly ? ` / ${comments.length}` : ''}</span>
                    {shouldCollapseComments ? <button type='button' className='zsxq-comments-toggle'
                                                     aria-expanded={!commentsCollapsed} aria-controls={commentsListId}
                                                     onClick={this.toggleCommentsExpanded}>
                        {commentsCollapsed ? '展开评论' : '收起评论'}
                    </button> : ownerComments.length ? <label className='zsxq-comments-filter'>
                        <Switch size='small' checked={ownerCommentOnly} onChange={this.toggleOwnerComments}/>
                        <span>只看星主（{ownerComments.length}）</span>
                    </label> : null}
                </div>
                <ul id={commentsListId} className='zsxq-comments-list' hidden={commentsCollapsed}>
                    {topComments.map((c, i) => [
                        this.renderComment(c, `${c.id || i}`, false),
                        (repliesByParent.get(String(c.id || '')) || []).length ? <ul key={`replies-${c.id || i}`}
                                                                                   className='zsxq-comment-replies'>
                            {(repliesByParent.get(String(c.id || '')) || []).map((r, ri) =>
                                this.renderComment(r, `reply-${c.id || i}-${ri}`, true))}
                        </ul> : null,
                    ])}
                </ul>
            </div> : null}
        </article>
    }

    /** 单条评论（含楼中楼回复）：作者、回复对象、时间、正文与图片 */
    renderComment = (c, key, reply) => {
        const {distinguishOwner = true} = this.props
        const images = Array.isArray(c.images) ? c.images.filter(Boolean) : []
        return <li key={key}
                   className={`zsxq-comment${reply ? ' is-reply' : ''}${distinguishOwner && c.owner ? ' is-owner' : ''}`}>
            <div className='zsxq-comment-head'>
                <span className='zsxq-comment-author'>
                    {c.author || '匿名'}
                    {distinguishOwner && c.owner ? <b className='zsxq-comment-owner'>星主</b> : null}
                    {c.replyTo ? <span className='zsxq-comment-reply-to'>回复 {c.replyTo}</span> : null}
                </span>
                {c.time ? <span className='zsxq-comment-time'>{fmtTime(c.time)}</span> : null}
            </div>
            {c.text ? <div className='zsxq-comment-text'>{this.renderRichText(c.text)}</div> : null}
            {images.length ? <div className='zsxq-comment-images'>
                {images.map((img, idx) => <Image
                    key={`${img}-${idx}`}
                    src={imageSrc(img)}
                    alt={`评论图片 ${idx + 1}`}
                    loading='lazy'
                    width={80}
                    height={80}
                    className='zsxq-comment-image'/>)}
            </div> : null}
        </li>
    }
}
