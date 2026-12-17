import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import DownloadOutlined from '@ant-design/icons/DownloadOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import EllipsisOutlined from '@ant-design/icons/EllipsisOutlined';
import PlusOutlined from '@ant-design/icons/PlusOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import {
    Button,
    Col,
    Dropdown,
    Form,
    Input,
    InputNumber,
    Modal,
    Row,
    Select,
    Switch,
    Tag,
} from 'antd'
import React from 'react'
import {DownloadModal, FormModal, HttpClient, Page, PermActions, PermUtils, ProTable} from '@jiangood/open-admin'
import {prefetchGet} from '../../smooth/requestCache'

export async function preFetch() {
    await Promise.allSettled([
        prefetchGet('stock/list'),
        prefetchGet('stock/quote'),
    ])
}

const CODE_PATTERN = /^(sh|sz|bj)\d{6}$/i
const TAG_SPLIT = /[,，、;；]+/

/** 解析逗号分隔标签：去空白、去重；兼容数组输入 */
function splitTags(raw) {
    const pieces = Array.isArray(raw)
        ? raw.flatMap(item => String(item ?? '').split(TAG_SPLIT))
        : String(raw ?? '').split(TAG_SPLIT)
    const out = []
    pieces.forEach(piece => {
        const tag = piece.trim()
        if (tag && !out.includes(tag)) out.push(tag)
    })
    return out
}

function fmtNum(v, dec = 2) {
    if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return null
    return Number(v).toFixed(dec)
}

function marketSession(now = new Date()) {
    const day = now.getDay()
    if (day === 0 || day === 6) return 'holiday'
    const t = now.getHours() * 60 + now.getMinutes()
    if (t < 9 * 60 + 15) return 'closed'
    if (t < 9 * 60 + 30) return 'pre'
    if (t <= 11 * 60 + 30) return 'open'
    if (t < 13 * 60) return 'lunch'
    if (t <= 15 * 60) return 'open'
    return 'closed'
}

function isMarketOpen() {
    return marketSession() === 'open'
}

function refreshIntervalMs() {
    const s = marketSession()
    return (s === 'open' || s === 'pre') ? 3000 : null
}

function getSignalRank(stock, price) {
    const entry = stock.entryPrice
    const heavy = stock.heavyPrice
    if (price == null || entry == null) return null
    if (heavy != null && price <= heavy) return 0
    if (price <= entry) return 1
    if (stock.tp1 && price >= stock.tp1) return 4
    if (stock.tp1 && price >= stock.tp1 * 0.95) return 3
    return 2
}

function diffPct(price, ref) {
    if (price == null || ref == null || ref === 0) return null
    return (price - ref) / ref * 100
}

const SIGNAL_CFG = [
    {label: '买入', cls: 'sig sig-buy-strong'},
    {label: '可买入', cls: 'sig sig-buy'},
    {label: '持有', cls: 'sig sig-hold'},
    {label: '接近止盈', cls: 'sig sig-near-tp'},
    {label: '已到止盈', cls: 'sig sig-tp'},
]

export default class StockPage extends React.Component {
    state = {
        tags: [],
        tagCounts: {},
        activeTag: null,
        prices: {}, // code -> {price, prevClose, todayChange, preOpen, time}
        total: 0,
        allCount: 0,
        editing: null,
        clock: new Date(),
        lastUpdate: null,
    }

    tableRef = React.createRef()
    searchFormRef = React.createRef()
    modalRef = React.createRef()
    downloadRef = React.createRef()
    refreshTimer = null
    clockTimer = null

    componentDidMount() {
        this.loadPrices()
        this.clockTimer = setInterval(() => this.setState({clock: new Date()}), 1000)
        this.scheduleRefresh()
    }

    componentWillUnmount() {
        if (this.refreshTimer) clearTimeout(this.refreshTimer)
        if (this.clockTimer) clearInterval(this.clockTimer)
    }

    reload = () => {
        this.tableRef.current?.reload?.()
    }

    refresh = () => {
        this.reload()
        this.loadPrices()
    }

    priceOf = (stock) => (stock?.code ? this.state.prices[stock.code] : null)

    dividendYieldOf = (stock) => {
        if (stock?.dividendYield != null) return stock.dividendYield
        return stock?.code ? (this.priceOf(stock)?.dividendYield ?? null) : null
    }

    getSortValue = (stock, col) => {
        const price = this.priceOf(stock)?.price
        switch (col) {
            case 'name':
                return stock.name || ''
            case 'code':
                return stock.code || ''
            case 'signal':
                return getSignalRank(stock, price)
            case 'status':
                return stock.enabled === false ? 0 : 1
            case 'tag':
                return stock.tag || ''
            case 'controllingShareholder':
                return stock.controllingShareholder || ''
            case 'actualController':
                return stock.actualController || ''
            case 'price':
                return price
            case 'entryPrice':
                return diffPct(price, stock.entryPrice)
            case 'heavyPrice':
                return diffPct(price, stock.heavyPrice)
            case 'prevChg':
                return stock.prevChg
            case 'tp1':
                return stock.tp1
            case 'tp2':
                return stock.tp2
            case 'yearInit':
                return stock.yearInit
            case 'dividendYield':
                return this.dividendYieldOf(stock)
            case 'pe':
                return this.priceOf(stock)?.pe
            case 'pb':
                return this.priceOf(stock)?.pb
            case 'updDate':
                return stock.updDate || ''
            default:
                return null
        }
    }

    sortBy = (field) => (a, b) => {
        const av = this.getSortValue(a, field)
        const bv = this.getSortValue(b, field)
        if (av == null) return (bv == null) ? 0 : 1
        if (bv == null) return -1
        if (typeof av === 'string' || typeof bv === 'string') {
            return String(av).localeCompare(String(bv), 'zh')
        }
        return Number(av) - Number(bv)
    }

    updateMeta = (stocks, total) => {
        const counts = {}
        stocks.forEach(s => {
            splitTags(s.tag).forEach(tag => {
                counts[tag] = (counts[tag] || 0) + 1
            })
        })
        const tags = Object.keys(counts).sort((a, b) => a.localeCompare(b, 'zh'))
        const allCount = stocks.length
        this.setState(prev => {
            const sameTags = prev.tags.length === tags.length
                && prev.tags.every((t, i) => t === tags[i])
            const sameCounts = JSON.stringify(prev.tagCounts) === JSON.stringify(counts)
            if (sameTags && sameCounts && prev.total === total && prev.allCount === allCount) return null
            return {
                tags: sameTags ? prev.tags : tags,
                tagCounts: sameCounts ? prev.tagCounts : counts,
                total,
                allCount,
            }
        })
    }

    request = async (params) => {
        const rs = await HttpClient.get('stock/list')
        const all = Array.isArray(rs?.data) ? rs.data : []

        const keyword = String(params.keyword || '').trim().toLowerCase()
        const activeTag = this.state.activeTag
        let list = all
        if (activeTag) list = list.filter(s => splitTags(s.tag).includes(activeTag))
        if (keyword) {
            list = list.filter(s =>
                (s.name || '').toLowerCase().includes(keyword)
                || (s.code || '').toLowerCase().includes(keyword)
            )
        }
        this.updateMeta(all, list.length)

        return {...rs, data: {content: list, totalElements: list.length, size: list.length}}
    }

    selectTag = (tag) => {
        const next = tag && this.state.activeTag === tag ? null : tag
        this.setState({activeTag: next}, () => this.reload())
    }

    loadPrices = async () => {
        try {
            const rs = await HttpClient.get('stock/quote')
            const quotes = rs?.data?.quotes || []
            const prices = {}
            quotes.forEach(q => {
                if (!q || !q.code) return
                prices[q.code] = {
                    price: q.price == null ? null : Number(q.price),
                    prevClose: q.prevClose == null ? null : Number(q.prevClose),
                    todayChange: q.changePct == null ? null : Number(q.changePct),
                    preOpen: q.preOpen === true,
                    pe: q.pe == null ? null : Number(q.pe),
                    pb: q.pb == null ? null : Number(q.pb),
                    dividendYield: q.dividendYield == null ? null : Number(q.dividendYield),
                    time: q.time || '',
                }
            })
            this.setState({prices, lastUpdate: new Date()})
        } catch (e) {
            // 行情失败不打断页面
        }
    }

    scheduleRefresh = () => {
        if (this.refreshTimer) clearTimeout(this.refreshTimer)
        const ms = refreshIntervalMs()
        if (ms == null) return
        this.refreshTimer = setTimeout(async () => {
            await this.loadPrices()
            this.scheduleRefresh()
        }, ms)
    }

    openAdd = () => {
        this.setState({editing: null})
        this.modalRef.current.open({enabled: true, tag: []})
    }

    openEdit = (record) => {
        this.setState({editing: record})
        this.modalRef.current.open({...record, tag: splitTags(record.tag)})
    }

    handleSubmit = async (values) => {
        const payload = {...(this.state.editing || {}), ...values}
        if (typeof payload.code === 'string') {
            const c = payload.code.trim().toLowerCase()
            payload.code = c || null
        }
        const tags = splitTags(payload.tag)
        payload.tag = tags.length ? tags.join(',') : null
        const url = payload.id ? 'stock/update' : 'stock/create'
        await HttpClient.post(url, payload)
        this.modalRef.current?.close?.()
        this.refresh()
    }

    handleDelete = (record) => {
        Modal.confirm({
            title: '删除自选股',
            content: `确定删除「${record.name || ''}${record.code ? `（${record.code}）` : ''}」？`,
            okButtonProps: {danger: true},
            onOk: async () => {
                await HttpClient.post('stock/delete', {id: record.id}, null)
                this.refresh()
            },
        })
    }

    handleExport = () => {
        const values = this.searchFormRef.current?.getFieldsValue?.() || {}
        this.downloadRef.current?.download({
            url: 'stock/export',
            params: {
                tag: this.state.activeTag || undefined,
                keyword: values.keyword || undefined,
            },
        })
    }

    diffSpan = (pct) => {
        if (pct == null || !Number.isFinite(pct)) return <span className="no-data">—</span>
        const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : 'neutral'
        const sign = pct > 0 ? '+' : ''
        return <span className={`diff-col ${cls}`}>{sign}{pct.toFixed(2)}%</span>
    }

    renderName = (v) => (
        <span className="stock-name">{v || <span className="no-data">—</span>}</span>
    )

    renderCode = (_, record) => {
        const code = record.code && String(record.code).trim()
        return code
            ? <span className="stock-code">{code.replace(/^(sh|sz|bj)/i, '')}</span>
            : <span className="name-pending-tag">待确认</span>
    }

    renderSignal = (_, record) => {
        const hasCode = !!(record.code && String(record.code).trim())
        const rank = getSignalRank(record, hasCode ? this.priceOf(record)?.price : null)
        return rank != null
            ? <span className={SIGNAL_CFG[rank].cls}>{SIGNAL_CFG[rank].label}</span>
            : <span className="no-data">—</span>
    }

    renderStatus = (_, record) => (record.enabled === false
        ? <Tag color="default">停用</Tag>
        : <Tag color="success">启用</Tag>)

    renderTags = (v) => {
        const tags = splitTags(v)
        if (!tags.length) return <span className="no-data">—</span>
        return (
            <span className="tag-list">
                {tags.map(tag => (
                    <Tag key={tag}
                         className={`stock-tag${this.state.activeTag === tag ? ' active' : ''}`}
                         onClick={(e) => {
                             e.stopPropagation()
                             this.selectTag(tag)
                         }}>
                        {tag}
                    </Tag>
                ))}
            </span>
        )
    }

    renderText = (v) => (v
        ? <span className="text-col multiline-col">{v}</span>
        : <span className="no-data">—</span>)

    renderPrice = (_, record) => {
        const pd = this.priceOf(record)
        const price = pd?.price
        const hasCode = !!(record.code && String(record.code).trim())

        if (!hasCode) return <span className="pending-badge">代码待确认</span>
        if (price == null || price === 0) return <span className="loading">加载中...</span>

        const isUp = pd && pd.prevClose != null && price > pd.prevClose
        const isDown = pd && pd.prevClose != null && price < pd.prevClose
        const cls = isUp ? 'up' : isDown ? 'down' : 'neutral'

        let today = <span className="no-data">—</span>
        if (pd && !pd.preOpen && pd.prevClose > 0 && pd.todayChange != null) {
            const chg = pd.todayChange
            const chgCls = chg > 0 ? 'up' : chg < 0 ? 'down' : 'neutral'
            today = <span className={`diff-col ${chgCls}`}>{chg > 0 ? '+' : ''}{chg.toFixed(2)}%</span>
        } else if (pd && pd.preOpen) {
            today = <span className="no-data">未开盘</span>
        }

        return (
            <div className="price-wrap">
                <div className="price-line">
                    <span className={`price-cell ${cls}`}>{Number(price).toFixed(2)}</span>
                    {!isMarketOpen() ? <span className="closing-tag">收盘</span> : null}
                </div>
                <div className="sub-diff">{today}</div>
            </div>
        )
    }

    renderEntry = (_, record) => {
        const val = fmtNum(record.entryPrice)
        if (!val) return <span className="no-data">—</span>
        const price = this.priceOf(record)?.price
        let diff = <span className="no-data">—</span>
        if (record.code && price != null && price > 0 && record.entryPrice) {
            diff = this.diffSpan(diffPct(price, record.entryPrice))
        } else if (record.code && price == null) {
            diff = <span className="loading">…</span>
        }
        return <div>{val}<div className="sub-diff">{diff}</div></div>
    }

    renderHeavy = (_, record) => {
        const val = fmtNum(record.heavyPrice)
        if (!val) return <span className="no-data">—</span>
        const price = this.priceOf(record)?.price
        let diff = <span className="no-data">—</span>
        if (record.code && price != null && price > 0 && record.heavyPrice) {
            diff = this.diffSpan(diffPct(price, record.heavyPrice))
        } else if (record.code && price == null) {
            diff = <span className="loading">…</span>
        }
        return <div>{val}<div className="sub-diff">{diff}</div></div>
    }

    renderPrevChg = (v) => {
        if (v == null) return <span className="no-data">—</span>
        const num = Number(v)
        const cls = num > 0 ? 'up' : num < 0 ? 'down' : 'neutral'
        return <span className={cls}>{num > 0 ? '+' : ''}{num.toFixed(2)}%</span>
    }

    renderTp1 = (_, record) => {
        if (!record.tp1) return <span className="no-data">—</span>
        const price = this.priceOf(record)?.price
        if (record.code && price != null && price > 0) {
            if (price >= record.tp1) return <span className="over-tp1">{Number(record.tp1).toFixed(2)} ✓</span>
            const pct = ((record.tp1 - price) / price * 100).toFixed(1)
            return <span className="tp-col">{Number(record.tp1).toFixed(2)}<span className="tp-space">+{pct}%</span></span>
        }
        return <span className="tp-col">{Number(record.tp1).toFixed(2)}</span>
    }

    renderTp2 = (_, record) => {
        if (!record.tp2) return <span className="no-data">—</span>
        const price = this.priceOf(record)?.price
        if (record.code && price != null && price > 0 && price >= record.tp2) {
            return <span className="over-tp2">{Number(record.tp2).toFixed(2)} ✓</span>
        }
        return <span className="tp-col">{Number(record.tp2).toFixed(2)}</span>
    }

    renderYear = (_, record) => {
        const val = fmtNum(record.yearInit)
        return val ? <span className="neutral">{val}</span> : <span className="no-data">—</span>
    }

    renderDividend = (_, record) => {
        const val = fmtNum(this.dividendYieldOf(record))
        return val ? <span className="dividend-col">{val}%</span> : <span className="no-data">—</span>
    }

    renderPe = (_, record) => {
        const val = fmtNum(this.priceOf(record)?.pe)
        return val ? <span className="valuation-col">{val}</span> : <span className="no-data">—</span>
    }

    renderPb = (_, record) => {
        const val = fmtNum(this.priceOf(record)?.pb)
        return val ? <span className="valuation-col">{val}</span> : <span className="no-data">—</span>
    }

    renderDate = (v) => (v
        ? <span className="date-col">{v}</span>
        : <span className="no-data">—</span>)

    renderActions = (_, record) => {
        if (!PermUtils.hasPermission('stock:manage')) return null
        const items = [
            {
                key: 'edit',
                label: '编辑',
                icon: <EditOutlined/>,
                onClick: () => this.openEdit(record),
            },
            {
                key: 'delete',
                label: '删除',
                icon: <DeleteOutlined/>,
                danger: true,
                onClick: () => this.handleDelete(record),
            },
        ]
        return (
            <Dropdown menu={{items}} placement="bottomRight" trigger={['click']}>
                <Button size="small" type="text" icon={<EllipsisOutlined/>} aria-label="更多操作"/>
            </Dropdown>
        )
    }

    render() {
        const {tags, tagCounts, activeTag, editing, clock, lastUpdate, total, allCount} = this.state
        const pad = (n) => String(n).padStart(2, '0')
        const clockText = clock
            ? `${pad(clock.getHours())}:${pad(clock.getMinutes())}:${pad(clock.getSeconds())}`
            : ''
        const updateText = lastUpdate
            ? `${pad(lastUpdate.getHours())}:${pad(lastUpdate.getMinutes())}:${pad(lastUpdate.getSeconds())}`
            : '—'
        const priceHeader = isMarketOpen() ? '实时价格' : '收盘价'

        const columns = [
            {
                title: '名称', dataIndex: 'name', width: 110, fixed: 'left', sorter: this.sortBy('name'),
                render: this.renderName,
            },
            {
                title: '代码', dataIndex: 'code', width: 100, sorter: this.sortBy('code'),
                render: this.renderCode,
            },
            {
                title: '信号', dataIndex: 'signal', width: 90, sorter: this.sortBy('signal'),
                render: this.renderSignal,
            },
            {
                title: '状态', dataIndex: 'enabled', width: 80, sorter: this.sortBy('status'),
                render: this.renderStatus,
            },
            {
                title: '标签', dataIndex: 'tag', width: 190, sorter: this.sortBy('tag'),
                render: this.renderTags,
            },
            {
                title: '控股股东', dataIndex: 'controllingShareholder', width: 150, sorter: this.sortBy('controllingShareholder'),
                render: this.renderText,
            },
            {
                title: '实控人', dataIndex: 'actualController', width: 150, sorter: this.sortBy('actualController'),
                render: this.renderText,
            },
            {
                title: priceHeader, dataIndex: 'price', width: 130, align: 'right', sorter: this.sortBy('price'),
                render: this.renderPrice,
            },
            {
                title: '入场', dataIndex: 'entryPrice', width: 120, align: 'right', sorter: this.sortBy('entryPrice'),
                render: this.renderEntry,
            },
            {
                title: '重仓', dataIndex: 'heavyPrice', width: 120, align: 'right', sorter: this.sortBy('heavyPrice'),
                render: this.renderHeavy,
            },
            {
                title: '昨日', dataIndex: 'prevChg', width: 100, align: 'right', sorter: this.sortBy('prevChg'),
                render: this.renderPrevChg,
            },
            {
                title: '止盈 1', dataIndex: 'tp1', width: 130, align: 'right', sorter: this.sortBy('tp1'),
                render: this.renderTp1,
            },
            {
                title: '止盈 2', dataIndex: 'tp2', width: 120, align: 'right', sorter: this.sortBy('tp2'),
                render: this.renderTp2,
            },
            {
                title: '年初价', dataIndex: 'yearInit', width: 100, align: 'right', sorter: this.sortBy('yearInit'),
                render: this.renderYear,
            },
            {
                title: '股息率', dataIndex: 'dividendYield', width: 90, align: 'right', sorter: this.sortBy('dividendYield'),
                render: this.renderDividend,
            },
            {
                title: '市盈率', dataIndex: 'pe', width: 90, align: 'right', sorter: this.sortBy('pe'),
                render: this.renderPe,
            },
            {
                title: '市净率', dataIndex: 'pb', width: 90, align: 'right', sorter: this.sortBy('pb'),
                render: this.renderPb,
            },
            {
                title: '更新', dataIndex: 'updDate', width: 110, sorter: this.sortBy('updDate'),
                render: this.renderDate,
            },
            {
                title: '操作', dataIndex: 'option', width: 70, align: 'center',
                render: this.renderActions,
            },
        ]

        return (
            <Page>
                <div className="jt-stock-monitor">
                    <style>{monitorCss}</style>
                    <ProTable
                        actionRef={this.tableRef}
                        formRef={this.searchFormRef}
                        rowKey="id"
                        treeMode
                        scrollX={2140}
                        searchInline
                        searchFormRender={() => (
                            <Form.Item name="keyword" noStyle>
                                <Input prefix={<SearchOutlined/>} allowClear
                                       placeholder="搜索名称 / 代码..." style={{width: 220}}/>
                            </Form.Item>
                        )}
                        toolBarRender={() => (
                            <div className="sm-toolbar-left">
                                <div className="sm-tag-filter" role="group" aria-label="标签筛选">
                                    <button type="button"
                                            className={`sm-tag-chip${activeTag ? '' : ' active'}`}
                                            onClick={() => this.selectTag(null)}>
                                        全部<span className="sm-tag-count">{allCount}</span>
                                    </button>
                                    {tags.map(tag => (
                                        <button key={tag}
                                                type="button"
                                                className={`sm-tag-chip${activeTag === tag ? ' active' : ''}`}
                                                onClick={() => this.selectTag(tag)}>
                                            {tag}<span className="sm-tag-count">{tagCounts[tag] || 0}</span>
                                        </button>
                                    ))}
                                </div>
                                <div className="sm-meta-group">
                                    <span className="sm-count"><b>{total}</b>支</span>
                                    <span className="sm-meta">时间 <b>{clockText}</b></span>
                                    <span className="sm-meta">行情 <b>{updateText}</b></span>
                                </div>
                            </div>
                        )}
                        toolBarRightRender={() => (
                            <PermActions actions={[
                                {label: null, icon: <ReloadOutlined title="刷新"/>, perm: 'stock:read', onClick: this.refresh},
                                {label: null, icon: <DownloadOutlined title="导出"/>, perm: 'stock:read', onClick: this.handleExport},
                                {label: '添加', type: 'primary', icon: <PlusOutlined/>, perm: 'stock:manage', onClick: this.openAdd},
                            ]}/>
                        )}
                        request={this.request}
                        columns={columns}
                    />
                    <div className="sm-footer">
                        交易时段自动刷新（09:15–11:30 / 13:00–15:00），非交易时段显示收盘价。
                        <br/>
                        <span style={{fontSize: 11, color: '#94a3b8'}}>
                            免责声明：本页面仅供个人持仓记录参考，不构成任何投资建议。股市有风险，投资需谨慎。
                        </span>
                    </div>
                </div>

                <FormModal ref={this.modalRef} title={editing ? '编辑自选股' : '添加自选股'}
                           onFinish={this.handleSubmit} width={560} labelCol={{flex: '90px'}}>
                    <Form.Item label="代码" name="code"
                               rules={[{pattern: CODE_PATTERN, message: '格式如 sh600000 / sz000001 / bj430047（可留空表示待确认）'}]}>
                        <Input placeholder="sh600000（可留空=待确认）" disabled={!!(editing && editing.id && editing.code)}/>
                    </Form.Item>
                    <Form.Item label="名称" name="name" rules={[{required: true, message: '请输入名称'}]}>
                        <Input placeholder="股票名称"/>
                    </Form.Item>
                    <Form.Item label="标签" name="tag"
                               tooltip="支持多个标签，可同时归入多个分组；输入后回车或选择已有标签">
                        <Select mode="tags" allowClear
                                placeholder="输入或选择标签，回车添加"
                                tokenSeparators={[',', '，', '、', ';', '；']}
                                options={tags.map(tag => ({label: tag, value: tag}))}/>
                    </Form.Item>
                    <Row gutter={12}>
                        <Col span={12}>
                            <Form.Item label="控股股东" name="controllingShareholder">
                                <Input.TextArea autoSize={{minRows: 1, maxRows: 4}}
                                                placeholder="如：中粮集团有限公司（多家可换行）"/>
                            </Form.Item>
                        </Col>
                        <Col span={12}>
                            <Form.Item label="实际控制人" name="actualController">
                                <Input.TextArea autoSize={{minRows: 1, maxRows: 4}}
                                                placeholder="如：国务院国资委（多家可换行）"/>
                            </Form.Item>
                        </Col>
                    </Row>
                    <Row gutter={12}>
                        <Col span={12}>
                            <Form.Item label="入场价" name="entryPrice">
                                <InputNumber style={{width: '100%'}} min={0} step={0.01} placeholder="entry"/>
                            </Form.Item>
                        </Col>
                        <Col span={12}>
                            <Form.Item label="重仓价" name="heavyPrice"
                                       dependencies={['entryPrice']}
                                       rules={[({getFieldValue}) => ({
                                           validator(_, value) {
                                               const entry = getFieldValue('entryPrice')
                                               if (value != null && entry != null && Number(value) >= Number(entry)) {
                                                   return Promise.reject(new Error('重仓价应低于入场价'))
                                               }
                                               return Promise.resolve()
                                           },
                                       })]}>
                                <InputNumber style={{width: '100%'}} min={0} step={0.01} placeholder="heavy"/>
                            </Form.Item>
                        </Col>
                    </Row>
                    <Row gutter={12}>
                        <Col span={12}>
                            <Form.Item label="止盈 1" name="tp1">
                                <InputNumber style={{width: '100%'}} min={0} step={0.01}/>
                            </Form.Item>
                        </Col>
                        <Col span={12}>
                            <Form.Item label="止盈 2" name="tp2">
                                <InputNumber style={{width: '100%'}} min={0} step={0.01}/>
                            </Form.Item>
                        </Col>
                    </Row>
                    <Row gutter={12}>
                        <Col span={12}>
                            <Form.Item label="年初价" name="yearInit">
                                <InputNumber style={{width: '100%'}} min={0} step={0.01}/>
                            </Form.Item>
                        </Col>
                        <Col span={12}>
                            <Form.Item label="股息率" name="dividendYield" tooltip="手工股息率(%)，如 3.5 表示 3.5%；留空则自动取行情源数据">
                                <InputNumber style={{width: '100%'}} min={0} step={0.01} placeholder="留空自动获取"/>
                            </Form.Item>
                        </Col>
                    </Row>
                    <Row gutter={12}>
                        <Col span={12}>
                            <Form.Item label="昨日涨跌" name="prevChg" tooltip="昨日涨跌幅(%)，如 1.23 或 -0.5">
                                <InputNumber style={{width: '100%'}} step={0.01} placeholder="%"/>
                            </Form.Item>
                        </Col>
                        <Col span={12}>
                            <Form.Item label="更新日期" name="updDate">
                                <Input placeholder="YYYY-MM-DD"/>
                            </Form.Item>
                        </Col>
                    </Row>
                    <Row gutter={12}>
                        <Col span={12}>
                            <Form.Item label="启用" name="enabled" valuePropName="checked" initialValue={true}>
                                <Switch/>
                            </Form.Item>
                        </Col>
                    </Row>
                </FormModal>

                <DownloadModal ref={this.downloadRef} title="导出鱼池"/>
            </Page>
        )
    }
}

const monitorCss = `
.jt-stock-monitor .ant-table-thead > tr > th{background:#f8fafc;color:#64748b;font-size:11px;font-weight:600;letter-spacing:.4px;white-space:nowrap;border-bottom:1px solid #d1d9e0}
.jt-stock-monitor .ant-table-tbody > tr > td{height:52px;padding:8px 12px;white-space:nowrap;font-variant-numeric:tabular-nums;border-bottom:1px solid #e8ecf1}
.jt-stock-monitor .ant-table-tbody > tr:hover > td{background:#f8fafc!important}
.jt-stock-monitor .stock-name{font-size:13px;font-weight:500;color:#0f172a}
.jt-stock-monitor .stock-code{font-size:11px;color:#94a3b8;font-variant-numeric:tabular-nums}
.jt-stock-monitor .tag-list{display:inline-flex;flex-wrap:wrap;gap:4px}
.jt-stock-monitor .stock-tag{margin-inline-end:0;cursor:pointer;font-size:11px}
.jt-stock-monitor .stock-tag.active{font-weight:600}
.jt-stock-monitor .sm-toolbar-left{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.jt-stock-monitor .sm-tag-filter{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.jt-stock-monitor .sm-tag-chip{display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border:1px solid #d1d9e0;border-radius:999px;background:#fff;color:#475569;font-size:12px;line-height:1.4;cursor:pointer}
.jt-stock-monitor .sm-tag-chip:hover{border-color:#94a3b8;color:#0f172a}
.jt-stock-monitor .sm-tag-chip.active{border-color:#0ea5e9;background:#e0f2fe;color:#0369a1;font-weight:600}
.jt-stock-monitor .sm-tag-count{font-size:10px;color:#94a3b8;font-variant-numeric:tabular-nums}
.jt-stock-monitor .sm-tag-chip.active .sm-tag-count{color:#0369a1}
.jt-stock-monitor .text-col{font-size:12px;color:#475569}
.jt-stock-monitor .multiline-col{display:inline-block;white-space:pre-wrap;word-break:break-word;line-height:1.45}
.jt-stock-monitor .price-wrap{display:flex;flex-direction:column;align-items:flex-end;gap:2px}
.jt-stock-monitor .price-line{display:flex;align-items:center;gap:4px}
.jt-stock-monitor .price-cell{font-size:15px;font-weight:700;line-height:1;letter-spacing:-.3px}
.jt-stock-monitor .closing-tag{font-size:9px;font-weight:600;letter-spacing:.6px;text-transform:uppercase;color:#94a3b8;background:#f8fafc;border:1px solid #d1d9e0;border-radius:3px;padding:1px 5px}
.jt-stock-monitor .up{color:#dc2626}
.jt-stock-monitor .down{color:#16a34a}
.jt-stock-monitor .neutral{color:#64748b}
.jt-stock-monitor .sub-diff{font-size:11px;opacity:.9;margin-top:1px}
.jt-stock-monitor .diff-col{font-size:12px;font-weight:500}
.jt-stock-monitor .tp-col{color:#64748b;font-size:12px}
.jt-stock-monitor .tp-space{margin-left:4px;font-size:10px;color:#16a34a;font-weight:500}
.jt-stock-monitor .over-tp1{color:#c2410c!important;font-weight:700}
.jt-stock-monitor .over-tp2{color:#9333ea!important;font-weight:700}
.jt-stock-monitor .date-col{font-size:11px;color:#94a3b8}
.jt-stock-monitor .dividend-col{font-size:13px;font-weight:600}
.jt-stock-monitor .valuation-col{font-size:12px;color:#475569;font-variant-numeric:tabular-nums}
.jt-stock-monitor .loading{color:#94a3b8!important;font-size:12px}
.jt-stock-monitor .no-data{color:#94a3b8}
.jt-stock-monitor .pending-badge{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:5px;font-size:11px;color:#92400e;background:#fef3c7;border:1px solid #fde68a}
.jt-stock-monitor .name-pending-tag{display:inline-flex;align-items:center;padding:1px 5px;border-radius:3px;font-size:10px;font-weight:500;color:#92400e;background:#fef3c7;border:1px solid #fde68a}
.jt-stock-monitor .sig{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;white-space:nowrap}
.jt-stock-monitor .sig-buy{background:rgba(22,163,74,.12);color:#16a34a}
.jt-stock-monitor .sig-buy-strong{background:rgba(22,163,74,.22);color:#15803d}
.jt-stock-monitor .sig-hold{background:rgba(100,116,139,.1);color:#64748b}
.jt-stock-monitor .sig-near-tp{background:rgba(245,158,11,.12);color:#d97706}
.jt-stock-monitor .sig-tp{background:rgba(168,85,247,.12);color:#9333ea}
.jt-stock-monitor .sm-meta-group{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:12px;color:#64748b}
.jt-stock-monitor .sm-count{display:flex;align-items:center;gap:4px}
.jt-stock-monitor .sm-count b{font-size:14px;color:#0f172a}
.jt-stock-monitor .sm-meta{display:flex;align-items:center;gap:4px}
.jt-stock-monitor .sm-meta b{color:#0f172a;font-variant-numeric:tabular-nums;font-weight:500}
.jt-stock-monitor .sm-footer{padding:12px 8px 0;text-align:center;font-size:12px;color:#64748b}
@media (max-width: 768px){
  .jt-stock-monitor .ant-table-tbody > tr > td{height:46px;padding:6px 8px}
}
`
