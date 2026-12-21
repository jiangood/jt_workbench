import React from 'react'
import ArrowDownOutlined from '@ant-design/icons/ArrowDownOutlined';
import ArrowUpOutlined from '@ant-design/icons/ArrowUpOutlined';
import ReadOutlined from '@ant-design/icons/ReadOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import RightOutlined from '@ant-design/icons/RightOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import TeamOutlined from '@ant-design/icons/TeamOutlined';
import {Button, Empty, Input, Segmented, Spin, Switch, Tooltip} from 'antd'
import {HttpClient, Page, history} from '@jiangood/open-admin'
import TopicPost from './TopicPost'
import './zsxq.css'
import './columns.css'

export const pageMeta = {title: '知识星球'}

const PAGE_SIZE = 20

/** 发布时间排序字段；唯一排序方式，单击按钮切换正序/倒序 */
const SORT_PROP = 'sourceCreateTime'

function tabFromLocation() {
    try {
        const tab = new URLSearchParams(window.location.search).get('tab')
        return tab === 'columns' ? 'columns' : 'feed'
    } catch (_) {
        return 'feed'
    }
}

/** 知识星球：单一入口，内含「动态」与「专栏」两个视图。 */
export default class ZsxqReaderPage extends React.Component {
    state = {
        tab: tabFromLocation(),
        keyword: '',
        sort: `${SORT_PROP}|DESC`,
        ownerOnly: false,
        items: [],
        page: 1,
        hasMore: true,
        loading: false,
        initialLoading: true,
        stats: {topics: 0, groups: 0},
        groups: [],
        commentsByTopicId: {},
        filesByTopicId: {},
        // columns
        columns: [],
        columnsLoading: true,
        columnKeyword: '',
    }

    loadSeq = 0
    statsSeq = 0
    loadMoreLock = false
    searchTimer = null

    componentDidMount() {
        this.loadBase()
        this.loadStats()
        this.reloadList(true)
        this.loadColumns()
    }

    componentWillUnmount() {
        clearTimeout(this.searchTimer)
    }

    loadBase = async () => {
        try {
            const rs = await HttpClient.get('zsxq/groups')
            this.setState({groups: rs.data || []})
        } catch (_) {}
    }

    loadColumns = async () => {
        this.setState({columnsLoading: true})
        try {
            const rs = await HttpClient.get('zsxq/columns')
            this.setState({columns: Array.isArray(rs.data) ? rs.data : []})
        } catch (_) {
        } finally {
            this.setState({columnsLoading: false})
        }
    }

    onTabChange = (tab) => {
        this.setState({tab})
        try {
            const url = new URL(window.location.href)
            if (tab === 'columns') url.searchParams.set('tab', 'columns')
            else url.searchParams.delete('tab')
            window.history.replaceState(null, '', url.pathname + url.search + url.hash)
        } catch (_) {}
    }

    /** 帖子总数跟随关键字/只看星主筛选 */
    loadStats = async () => {
        this.statsSeq += 1
        const seq = this.statsSeq
        const params = {}
        const kw = this.state.keyword?.trim()
        if (kw) params.keyword = kw
        if (this.state.ownerOnly) params.ownerOnly = true
        try {
            const rs = await HttpClient.get('zsxq/stats', params)
            if (seq !== this.statsSeq) return
            this.setState({stats: rs.data || {}})
        } catch (_) {}
    }

    reloadList = (initial = false) => {
        this.loadSeq += 1
        this.loadMoreLock = false
        this.setState({
            items: [],
            page: 1,
            hasMore: true,
            loading: false,
            initialLoading: initial || this.state.items.length === 0,
        }, () => this.loadPage(1, true))
    }

    loadPage = async (page, replace = false) => {
        if (this.loadMoreLock) return
        const seq = this.loadSeq
        this.loadMoreLock = true
        this.setState({loading: true})
        try {
            const params = {page, size: PAGE_SIZE}
            const kw = this.state.keyword?.trim()
            if (kw) params.keyword = kw
            if (this.state.ownerOnly) params.ownerOnly = true
            const [sortProp, sortDir] = (this.state.sort || `${SORT_PROP}|DESC`).split('|')
            params.sort = sortProp || SORT_PROP
            params.direction = sortDir || 'DESC'
            const rs = await HttpClient.post('zsxq/page', null, params)
            if (seq !== this.loadSeq) return
            const data = rs.data || {}
            const content = Array.isArray(data.content) ? data.content : (Array.isArray(data) ? data : [])
            const totalElements = data.totalElements != null ? Number(data.totalElements) : content.length
            const size = data.size != null ? Number(data.size) : PAGE_SIZE
            const currentPage = data.number != null ? Number(data.number) + 1 : page
            const totalPages = data.totalPages != null ? Number(data.totalPages) : (totalElements ? Math.ceil(totalElements / size) : page)
            const hasMore = currentPage < totalPages
            const nextItems = replace ? content : [...(this.state.items || []), ...content]
            this.setState({
                items: nextItems,
                page: currentPage,
                hasMore,
                loading: false,
                initialLoading: false,
            })
            await Promise.all([this.loadComments(nextItems), this.loadFiles(nextItems)])
        } catch (_) {
            if (seq === this.loadSeq) this.setState({loading: false, initialLoading: false})
        } finally {
            if (seq === this.loadSeq) this.loadMoreLock = false
        }
    }

    loadFiles = async (items) => {
        const ids = items
            .map(it => (it && it.topicId != null ? String(it.topicId).trim() : ''))
            .filter(id => id)
        if (!ids.length) return
        const seq = this.loadSeq
        try {
            const rs = await HttpClient.get('zsxq/files', {topicIds: ids}, {toastError: false, toastSuccess: false})
            if (seq !== this.loadSeq) return
            const data = rs.data || {}
            if (!data || typeof data !== 'object') return
            this.setState(prev => ({filesByTopicId: {...prev.filesByTopicId, ...data}}))
        } catch (_) {}
    }

    loadComments = async (items) => {
        const ids = items
            .map(it => (it && it.topicId != null ? String(it.topicId).trim() : ''))
            .filter(id => id)
        if (!ids.length) return
        const seq = this.loadSeq
        try {
            const rs = await HttpClient.get('zsxq/comments', {topicIds: ids}, {toastError: false, toastSuccess: false})
            if (seq !== this.loadSeq) return
            const data = rs.data || {}
            if (!data || typeof data !== 'object') return
            this.setState(prev => ({commentsByTopicId: {...prev.commentsByTopicId, ...data}}))
        } catch (_) {}
    }

    loadMore = () => {
        const {loading, hasMore, page, initialLoading} = this.state
        if (loading || initialLoading || !hasMore) return
        this.loadPage(page + 1, false)
    }

    onKeywordChange = (e) => {
        const keyword = e.target.value
        this.setState({keyword})
        clearTimeout(this.searchTimer)
        this.searchTimer = setTimeout(() => {
            this.loadStats()
            this.reloadList(false)
        }, 350)
    }

    onTopicDeleted = (id) => {
        this.setState(prev => ({items: (prev.items || []).filter(it => it.id !== id)}))
        this.loadStats()
    }

    renderPost(item) {
        const group = this.state.groups.find(g => String(g.id) === String(item.groupId))
        const author = item.author
        const isOwner = !!author && !!group?.owner && author === group.owner
        const comments = this.state.commentsByTopicId[String(item.topicId)] || []
        const files = this.state.filesByTopicId[String(item.topicId)] || []

        return <TopicPost key={item.id} item={item} comments={comments} files={files} isOwner={isOwner}
                          collapseCommentsWithoutOwner={this.state.ownerOnly}
                          onDeleted={this.onTopicDeleted}
                          onSynced={() => this.reloadList(false)}/>
    }

    renderList() {
        const {keyword, items, loading, initialLoading, hasMore} = this.state
        if (initialLoading) {
            return <div className='zsxq-feed-state'><Spin/></div>
        }
        if (!items.length) {
            return <div className='zsxq-feed-state'>
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                       description={keyword ? `没有匹配「${keyword}」的内容` : '暂无内容'}/>
            </div>
        }
        return <div className='zsxq-feed-list'>
            {items.map(item => this.renderPost(item))}
            <div className='zsxq-feed-more'>
                {loading ? <Spin size='small'/>
                    : hasMore ? <Button onClick={this.loadMore}>加载更多</Button>
                        : <span>已加载全部 {items.length} 条</span>}
            </div>
        </div>
    }

    filteredColumns = () => {
        const {columns, columnKeyword} = this.state
        const kw = (columnKeyword || '').trim().toLowerCase()
        if (!kw) return columns
        return columns.filter(c => [c.name, c.description].filter(Boolean).join(' ').toLowerCase().includes(kw))
    }

    openColumn = (column) => {
        if (!column?.columnId) return
        history.push(`/zsxq/column/${encodeURIComponent(column.columnId)}`)
    }

    renderColumns() {
        const {columns, columnsLoading, columnKeyword, groups} = this.state
        if (columnsLoading && !columns.length) {
            return <div className='zsxq-column-empty'><Spin/></div>
        }
        const list = this.filteredColumns()
        if (!list.length) {
            return <div className='zsxq-column-empty'>
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                       description={columnKeyword.trim() ? '没有符合条件的专栏' : '暂无专栏，等待专栏同步任务执行'}/>
            </div>
        }
        const groupName = (groupId) => {
            if (!groupId) return ''
            return groups.find(g => String(g.id) === String(groupId))?.name || ''
        }
        return <div className={`zsxq-column-list${columnsLoading ? ' is-loading' : ''}`} aria-busy={columnsLoading}>
            {list.map(column => {
                const gname = groupName(column.groupId)
                return <button type='button' key={column.id || column.columnId} className='zsxq-column-row'
                               onClick={() => this.openColumn(column)}>
                    <span className='zsxq-column-row-icon'><ReadOutlined/></span>
                    <span className='zsxq-column-row-main'>
                        <span className='zsxq-column-row-name'>{column.name || column.columnId || '未命名专栏'}</span>
                        {column.description ? <span className='zsxq-column-row-desc'>{column.description}</span> : null}
                    </span>
                    <span className='zsxq-column-row-side'>
                        {gname ? <span className='zsxq-column-row-group'><TeamOutlined/> {gname}</span> : null}
                        <span className='zsxq-column-row-count'>{Number(column.topicsCount) || 0} 篇</span>
                        <RightOutlined className='zsxq-column-row-arrow'/>
                    </span>
                </button>
            })}
        </div>
    }

    render() {
        const {tab, keyword, sort, ownerOnly, loading, initialLoading, stats, groups, columnKeyword, columnsLoading, columns} = this.state
        const sortAsc = sort === `${SORT_PROP}|ASC`
        const topicsCount = stats.topics ?? 0
        const groupsCount = stats.groups ?? groups.length
        const filteredColumns = this.filteredColumns().length

        return <Page>
            <div className='zsxq-feed'>
                <header className='zsxq-feed-head'>
                    <div className='zsxq-feed-heading'>
                        <h1>知识星球</h1>
                        <p>{tab === 'columns'
                            ? <>共 {columns.length} 个专栏{columnKeyword.trim() ? ` · 当前筛选 ${filteredColumns} 个` : ''}</>
                            : <>帖子 {topicsCount} · 星球 {groupsCount}</>}</p>
                    </div>
                    <div className='zsxq-feed-filters'>
                        <Segmented
                            value={tab}
                            onChange={this.onTabChange}
                            options={[
                                {label: '动态', value: 'feed'},
                                {label: '专栏', value: 'columns'},
                            ]}
                        />
                        {tab === 'columns' ? <>
                            <Input
                                className='zsxq-columns-search'
                                allowClear
                                prefix={<SearchOutlined/>}
                                placeholder='搜索专栏名称 / 简介'
                                value={columnKeyword}
                                onChange={e => this.setState({columnKeyword: e.target.value})}
                            />
                            <Tooltip title='刷新专栏'>
                                <Button icon={<ReloadOutlined/>} loading={columnsLoading} onClick={this.loadColumns} aria-label='刷新专栏'/>
                            </Tooltip>
                        </> : <>
                            <Input
                                className='zsxq-feed-search'
                                allowClear
                                prefix={<SearchOutlined/>}
                                placeholder='搜索帖子内容'
                                value={keyword}
                                onChange={this.onKeywordChange}
                            />
                            <label className='zsxq-feed-switch'>
                                <Switch size='small' checked={ownerOnly}
                                        onChange={(v) => this.setState({ownerOnly: v}, () => {
                                            this.loadStats()
                                            this.reloadList(false)
                                        })}/>
                                <span>只看星主</span>
                            </label>
                            <Tooltip title={sortAsc ? '发布时间：正序' : '发布时间：倒序'}>
                                <Button className='zsxq-feed-sort'
                                        aria-label={sortAsc ? '发布时间正序' : '发布时间倒序'}
                                        icon={sortAsc ? <ArrowUpOutlined/> : <ArrowDownOutlined/>}
                                        onClick={() => this.setState(
                                            s => ({sort: `${SORT_PROP}|${s.sort === `${SORT_PROP}|ASC` ? 'DESC' : 'ASC'}`}),
                                            () => this.reloadList(false),
                                        )}/>
                            </Tooltip>
                            <Tooltip title='刷新'>
                                <Button icon={<ReloadOutlined/>} loading={loading && !initialLoading} aria-label='刷新'
                                        onClick={() => { this.loadBase(); this.loadStats(); this.reloadList(false) }}/>
                            </Tooltip>
                        </>}
                    </div>
                </header>

                {tab === 'columns' ? this.renderColumns() : this.renderList()}
            </div>
        </Page>
    }
}
