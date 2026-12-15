import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import LineChartOutlined from '@ant-design/icons/LineChartOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import SyncOutlined from '@ant-design/icons/SyncOutlined';
import HistoryOutlined from '@ant-design/icons/HistoryOutlined';
import ExperimentOutlined from '@ant-design/icons/ExperimentOutlined';
import ThunderboltOutlined from '@ant-design/icons/ThunderboltOutlined';
import {
    Alert, Button, Card, DatePicker, Descriptions, Form, Input,
    Modal, Progress, Segmented, Select, Space, Spin, Table, Tag, Tooltip, Typography,
} from 'antd'
const {RangePicker} = DatePicker
import dayjs from 'dayjs'
import React from 'react'
import {HttpClient, Page, PermUtils, ProTable} from '@jiangood/open-admin'
import KlineChart, {Sparkline} from './KlineChart';
import './short.css'

const {Text} = Typography

const CODE_PATTERN = /^(sh|sz|bj)\d{6}$/i
const STATUS_OPTIONS = [
    {value: 'WATCHING', label: '观察中'},
    {value: 'DROPPED', label: '已放弃'},
]
const STATUS_META = {
    WATCHING: {label: '观察中', color: 'blue'},
    DROPPED: {label: '已放弃', color: 'red'},
}

function fmt(v, dec = 2) {
    if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—'
    return Number(v).toFixed(dec)
}

/** 允许直接输入 6 位代码，按首位推断交易所前缀。 */
function normalizeCode(input) {
    if (!input) return ''
    const raw = String(input).trim().toLowerCase()
    if (CODE_PATTERN.test(raw)) return raw
    if (/^\d{6}$/.test(raw)) {
        const head = raw[0]
        if (head === '6') return 'sh' + raw
        if (head === '0' || head === '3') return 'sz' + raw
        if (head === '4' || head === '8') return 'bj' + raw
    }
    return raw
}

function marketOpen(now = new Date()) {
    const day = now.getDay()
    if (day === 0 || day === 6) return false
    const t = now.getHours() * 60 + now.getMinutes()
    return (t >= 9 * 60 + 15 && t <= 11 * 60 + 30) || (t >= 13 * 60 && t <= 15 * 60)
}

function clockText(now = new Date()) {
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
}

/** 规则速查（主要依据：星主 2026-12-09 短线形态主题及评论 / 江南化工案例） */
const RULES = [
    ['形态说明', '不是底部形态；盘整突破后回踩起涨点再买，不追高、尽量低一点'],
    ['形态', '首根放量涨停并突破平台（不是双底/三底）'],
    ['盘整', '30 日箱体振幅 ≤19.3%，回归趋势 |≤ 8%|；前 60 日涨幅 ≤19%，MA40 乖离 -3.7%~8.3%'],
    ['量能', '涨停日量 ≥前5日均量 1.5 倍且 ≤前20日均量 8.83 倍'],
    ['回调', '回踩期间均量 ≥涨停日 62.5%，单日最低量 ≥27.9%；回踩前低点已接近起涨点（≤+4.64%）'],
    ['买点', '涨停后 2~7 日回踩起涨点；止损空间 ≥0.9%（不追高，尽量买低）'],
    ['卖点', '3~4 根阳线之后卖出（目标约 +25%，最长持有 10 个交易日）'],
    ['止损', '跌破涨停前一根 K 线最低点，无条件止损'],
    ['仓位', '资金分 4 等份，每份一只，最少买 4 只'],
    ['选股', '不看基本面，不套选股八条；不看大盘；只做这一种形态'],
]

export default class ShortPage extends React.Component {
    state = {
        rows: [],
        prices: {},
        quotesAt: null,
        stats: {},
        signals: [],
        calendar: [],
        mini: {},
        signalsAt: null,
        scanState: null,
        lookupOpen: false,
        lookupDate: dayjs().subtract(1, 'day'),
        lookupLoading: false,
        lookupRows: null,
        lookupMode: 'date',
        lookupCode: '',
        backtestOpen: false,
        backtestRange: [dayjs().subtract(30, 'day'), dayjs()],
        backtestLoading: false,
        backtest: null,
        backtestMode: 'pool',
        backtestVariant: 'default',
        klineOpen: false,
        klineLoading: false,
        klineData: null,
        klineRecord: null,
        klineDays: 120,
    }

    tableRef = React.createRef()
    timer = null

    componentDidMount() {
        this.loadStats()
        this.loadCalendar()
        this.loadScanStatus().then((st) => this.maybeAutoScan(st))
        this.loadSignals()
        this.timer = setInterval(() => {
            if (!marketOpen()) return
            this.tableRef.current?.reload()
            this.loadSignals()
        }, 30000)
    }

    componentWillUnmount() {
        if (this.timer) clearInterval(this.timer)
        if (this.scanTimer) clearInterval(this.scanTimer)
    }

    loadCalendar = async () => {
        try {
            const rs = await HttpClient.get('admin/short/calendar', {days: 120})
            this.setState({calendar: rs?.data || []})
        } catch (e) {
            // 日历失败时回退为自然日估算
        }
    }

    /** 信号日之后已经过的交易日数（信号日当天为 0）。 */
    tradingDaysSince = (dateStr) => {
        if (!dateStr) return 0
        const cal = this.state.calendar || []
        if (!cal.length) return Math.max(0, dayjs().diff(dayjs(dateStr), 'day'))
        const today = dayjs().format('YYYY-MM-DD')
        return cal.filter((d) => d > dateStr && d <= today).length
    }

    loadStats = async () => {
        try {
            const rs = await HttpClient.get('admin/short/stats')
            this.setState({stats: rs?.data || {}})
        } catch (e) {
            // 统计失败不影响列表
        }
    }

    loadScanStatus = async () => {
        try {
            const rs = await HttpClient.get('admin/short/scan-status')
            const st = rs?.data || null
            this.setState({scanState: st})
            if (st?.running) this.pollScan()
            return st
        } catch (e) {
            // 扫描状态失败不影响页面
            return null
        }
    }

    /** 收盘后首次打开页面自动执行一次当日扫描；定时任务只做兜底。 */
    maybeAutoScan = (st) => {
        if (!PermUtils.hasPermission('short:manage')) return
        if (st?.running) return
        const now = dayjs()
        if (now.day() === 0 || now.day() === 6) return
        if (now.hour() < 15) return
        const today = now.format('YYYY-MM-DD')
        if (st?.finishedAt && String(st.finishedAt).slice(0, 10) === today) return
        const key = `short-auto-scan:${today}`
        try {
            if (localStorage.getItem(key)) return
            localStorage.setItem(key, '1')
        } catch (e) {
            // 隐私模式下 localStorage 不可用时，仅依赖服务端状态去重
        }
        message.info('收盘后自动执行一次今日扫描')
        this.runScan(true)
    }

    loadSignals = async () => {
        try {
            const rs = await HttpClient.get('admin/short/signals')
            this.setState({
                signals: rs?.data?.alerts || [],
                signalsAt: rs?.data?.updatedAt || null,
            })
        } catch (e) {
            // 信号失败时保留上一次结果
        }
    }

    openKline = (record, days) => {
        const d = days || this.state.klineDays || 120
        this.setState({klineOpen: true, klineRecord: record, klineDays: d, klineLoading: true, klineData: null})
        this.loadKline(record.code, d)
    }

    closeKline = () => {
        this.setState({klineOpen: false})
    }

    loadKline = async (code, days) => {
        try {
            const rs = await HttpClient.get('admin/short/kline', {code, days})
            this.setState({klineData: rs?.data || null})
        } catch (e) {
            this.setState({klineData: null})
        } finally {
            this.setState({klineLoading: false})
        }
    }

    changeKlineDays = (days) => {
        this.setState({klineDays: days, klineLoading: true})
        this.loadKline(this.state.klineRecord?.code, days)
    }

    openBacktest = () => {
        this.setState({backtestOpen: true})
        if (!this.state.backtest) this.loadBacktestStatus()
    }

    closeBacktest = () => {
        this.setState({backtestOpen: false})
        if (this.backtestTimer) {
            clearInterval(this.backtestTimer)
            this.backtestTimer = null
        }
    }

    loadBacktestStatus = async () => {
        try {
            const url = this.state.backtestMode === 'full'
                ? 'admin/short/backtest-full-status' : 'admin/short/backtest-status'
            const rs = await HttpClient.get(url)
            const st = rs?.data || null
            this.setState({backtest: st, backtestLoading: !!st?.running})
            if (st?.running) this.pollBacktest()
        } catch (e) {
            // ignore
        }
    }

    startBacktest = async () => {
        const [from, to] = this.state.backtestRange || []
        if (!from || !to) {
            message.warning('请选择回测区间')
            return
        }
        if (this.state.backtestMode === 'full') {
            message.info('全市场回测需要 5~10 分钟，可以关闭窗口，进度会自动保存')
        }
        this.setState({backtestLoading: true})
        try {
            const url = this.state.backtestMode === 'full' ? 'admin/short/backtest-full' : 'admin/short/backtest'
            const rs = await HttpClient.post(url, null, {
                from: dayjs(from).format('YYYY-MM-DD'),
                to: dayjs(to).format('YYYY-MM-DD'),
                variant: this.state.backtestVariant,
            })
            this.setState({backtest: rs?.data || null})
            this.pollBacktest()
        } catch (e) {
            this.setState({backtestLoading: false})
        }
    }

    pollBacktest = () => {
        if (this.backtestTimer) return
        this.backtestTimer = setInterval(async () => {
            try {
                const url = this.state.backtestMode === 'full'
                    ? 'admin/short/backtest-full-status' : 'admin/short/backtest-status'
                const rs = await HttpClient.get(url)
                const st = rs?.data || null
                this.setState({backtest: st, backtestLoading: !!st?.running})
                if (st && !st.running) {
                    clearInterval(this.backtestTimer)
                    this.backtestTimer = null
                }
            } catch (e) {
                clearInterval(this.backtestTimer)
                this.backtestTimer = null
                this.setState({backtestLoading: false})
            }
        }, 2000)
    }

    openLookup = () => {
        this.setState({lookupOpen: true})
    }

    closeLookup = () => {
        this.setState({lookupOpen: false})
    }

    runLookup = async () => {
        const d = this.state.lookupDate ? dayjs(this.state.lookupDate).format('YYYY-MM-DD') : null
        if (!d) {
            message.warning('请选择日期')
            return
        }
        this.setState({lookupLoading: true})
        try {
            if (this.state.lookupMode === 'stock') {
                const code = String(this.state.lookupCode || '').trim()
                if (!code) {
                    message.warning('请输入股票代码')
                    return
                }
                const rs = await HttpClient.post('admin/short/lookup-stock', null, {code, date: d})
                const row = rs?.data?.row
                this.setState({lookupRows: row ? [row] : []})
                if (!row) message.info('该日期不符合形态')
            } else {
                const rs = await HttpClient.post('admin/short/lookup', null, {date: d})
                this.setState({lookupRows: rs?.data?.rows || []})
            }
        } catch (e) {
            // 错误提示由 HttpClient 统一处理
        } finally {
            this.setState({lookupLoading: false})
        }
    }

    startScan = () => this.runScan(false)

    runScan = async (quiet) => {
        try {
            const rs = await HttpClient.post('admin/short/scan', null)
            this.setState({scanState: rs?.data || null})
            if (!quiet) message.info('扫描已开始，完成后会自动刷新候选池')
            this.pollScan()
        } catch (e) {
            // 错误提示由 HttpClient 统一处理
        }
    }

    pollScan = () => {
        if (this.scanTimer) return
        this.scanTimer = setInterval(async () => {
            try {
                const rs = await HttpClient.get('admin/short/scan-status')
                const st = rs?.data || null
                this.setState({scanState: st})
                if (st && !st.running) {
                    clearInterval(this.scanTimer)
                    this.scanTimer = null
                    message.success(st.message || '扫描完成')
                    this.refresh()
                }
            } catch (e) {
                clearInterval(this.scanTimer)
                this.scanTimer = null
            }
        }, 3000)
    }

    loadQuotes = async (codes) => {
        const valid = [...new Set((codes || []).filter(Boolean))]
        if (!valid.length) {
            this.setState({prices: {}, quotesAt: new Date()})
            return
        }
        try {
            const rs = await HttpClient.get('admin/short/quote', {codes: valid.join(',')})
            const prices = {}
            ;(rs?.data?.quotes || []).forEach(q => {
                if (q?.code) prices[q.code] = q
            })
            this.setState({prices, quotesAt: new Date()})
        } catch (e) {
            this.setState({quotesAt: new Date()})
        }
    }

    request = async (params) => {
        const rs = await HttpClient.post('admin/short/page', null, params)
        const rows = rs?.data?.content || []
        this.setState({rows})
        this.loadQuotes(rows.map(r => r.code))
        this.loadMini(rows.map(r => r.code))
        return rs
    }

    loadMini = async (codes) => {
        const valid = [...new Set((codes || []).filter(Boolean))]
        if (!valid.length) return
        try {
            const rs = await HttpClient.get('admin/short/kline-batch', {codes: valid.join(','), days: 40})
            this.setState({mini: rs?.data || {}})
        } catch (e) {
            // 迷你走势失败不影响主表
        }
    }

    refresh = () => {
        this.tableRef.current?.reload()
        this.loadStats()
    }

    // ---------- 新增 / 编辑 ----------

    // ---------- 交易状态 ----------

    updateStatus = async (record, status) => {
        await HttpClient.post('admin/short/update', {...record, status})
        this.refresh()
    }

    remove = (record) => {
        Modal.confirm({
            title: '删除候选',
            content: `确定删除「${record.name || record.code}」？记录会从观察池移除，不影响行情数据。`,
            okType: 'danger',
            onOk: async () => {
                await HttpClient.post('admin/short/delete', {id: record.id})
                this.refresh()
            },
        })
    }

    // ---------- 行情派生 ----------

    quoteOf = (record) => this.state.prices[record?.code] || null

    distance = (record) => {
        const q = this.quoteOf(record)
        if (!q || !record?.startPrice) return null
        return (Number(q.price) - Number(record.startPrice)) / Number(record.startPrice) * 100
    }

    hints = () => {
        const list = []
        this.state.rows.forEach(r => {
            const q = this.quoteOf(r)
            const d = this.distance(r)
            const days = this.tradingDaysSince(r.signalDate)
            if (r.status === 'BOUGHT' && q && r.prevLow && Number(q.price) <= Number(r.prevLow)) {
                list.push({key: r.id + '-stop', type: 'risk', text: `${r.name} 已跌破止损位 ${fmt(r.prevLow)}，按规则卖出`})
            } else if (r.status === 'WATCHING' && d != null && d <= 0) {
                list.push({key: r.id + '-buy', type: 'buy', text: `${r.name} 已回到起涨点（${fmt(r.startPrice)}），现价 ${fmt(q.price)}`})
            } else if (r.status === 'WATCHING' && [3, 5, 7].includes(days)) {
                list.push({key: r.id + '-day', type: 'day', text: `${r.name} 涨停后第 ${days} 天，进入常见回调窗口`})
            }
        })
        return list
    }

    // ---------- 渲染 ----------

    renderRules() {
        return (
            <Card size='small' title={<Space><LineChartOutlined/><span>规则速查</span></Space>} className='st-card'>
                <div className='st-rule-head'>盘整突破 + 放量涨停 + 回踩起涨点（12-09 优化版）</div>
                <div className='st-rules'>
                    {RULES.map(([k, v]) => (
                        <div className='st-rule' key={k}>
                            <span className='st-rule-key'>{k}</span>
                            <span className='st-rule-value'>{v}</span>
                        </div>
                    ))}
                </div>
                <Text type='secondary' className='st-rule-foot'>
                    只做这一种形态，赚的是短期市场情绪的钱；不是底部形态，回踩起涨点尽量低一点买，跌破止损位当天就走。
                    <br/>
                    指标口径：30 日箱体 =（信号日前 30 个交易日最高 − 最低）÷ 最低 × 100%；
                    30 日趋势 = 收盘价线性回归斜率 × 30 ÷ 均价 × 100%，绝对值越小越接近横盘；
                    MA60 乖离率 =（现价 − MA60）÷ MA60 × 100%，MA60 取最近 60 个交易日收盘均价。
                </Text>
            </Card>
        )
    }

    renderSignals() {
        const alerts = (this.state.signals || []).map(a => ({
            key: `${a.id}-${a.type}-${a.text}`,
            level: a.level || 'info',
            text: a.text,
        }))
        // 服务端信号为空时回退到本地计算（例如行情源暂不可用）
        const local = this.hints().map((h, i) => ({
            key: h.key || `local-${i}`,
            level: h.type === 'risk' ? 'error' : (h.type === 'buy' ? 'success' : 'info'),
            text: h.text,
        }))
        const list = alerts.length ? alerts : local
        if (!list.length) return null
        const rank = {error: 0, warning: 1, success: 2, info: 3}
        const type = list.reduce((acc, x) => (rank[x.level] < rank[acc] ? x.level : acc), 'info')
        const at = this.state.signalsAt
        return (
            <Alert
                className='st-hints'
                type={type}
                showIcon
                message={`盘中提示（${list.length}）${at ? ` · ${at.slice(11, 16)}` : ''}`}
                description={list.map(h => <div key={h.key}>{h.text}</div>)}
            />
        )
    }

    renderActions = (record) => {
        if (!PermUtils.hasPermission('short:manage')) return null
        return (
            <Button size='small' danger icon={<DeleteOutlined/>} onClick={() => this.remove(record)}>删除</Button>
        )
    }

    columns = () => [
        {
            title: '标的', dataIndex: 'name', width: 150,
            render: (v, record) => (
                <div>
                    <a className='st-name st-link' onClick={() => this.openKline(record)}>{v || '—'}</a>
                    <div className='st-code'>{record.code}</div>
                </div>
            ),
        },
        {
            title: '30日走势', dataIndex: 'mini', width: 150,
            render: (_, record) => (
                <Sparkline
                    points={this.state.mini[record.code]}
                    startPrice={record.startPrice}
                    prevLow={record.prevLow}
                    signalDate={record.signalDate}
                />
            ),
        },
        {
            title: '状态', dataIndex: 'status', width: 88,
            render: (v) => {
                const meta = STATUS_META[v] || STATUS_META.WATCHING
                return <Tag color={meta.color}>{meta.label}</Tag>
            },
        },
        {
            title: '涨停日', dataIndex: 'signalDate', width: 130,
            render: (v) => {
                const days = this.tradingDaysSince(v)
                const window = [3, 5, 7].includes(days)
                return (
                    <div>
                        <div>{v || '—'}</div>
                        {days != null ? (
                            <div className={window ? 'st-day-window' : 'st-sub'}>
                                第 {days} 天{window ? ' · 回调窗口' : ''}
                            </div>
                        ) : null}
                    </div>
                )
            },
        },
        {
            title: '涨停价 / 起涨点', dataIndex: 'limitPrice', width: 140,
            render: (v, record) => (
                <div>
                    <div>{fmt(v)} <span className='st-sub'>/</span> <span className='st-start'>{fmt(record.startPrice)}</span></div>
                    <div className='st-sub'>止损 {fmt(record.prevLow)}</div>
                </div>
            ),
        },
        {
            title: '现价', dataIndex: 'price', width: 110,
            render: (_, record) => {
                const q = this.quoteOf(record)
                if (!q) return <Text type='secondary'>—</Text>
                const up = Number(q.changePct) >= 0
                return (
                    <div>
                        <div className={up ? 'st-up' : 'st-down'}>{fmt(q.price)}</div>
                        <div className={up ? 'st-up st-sub' : 'st-down st-sub'}>
                            {up ? '+' : ''}{Number(q.changePct || 0).toFixed(2)}%
                        </div>
                    </div>
                )
            },
        },
        {
            title: '距起涨点', dataIndex: 'distance', width: 120,
            render: (_, record) => {
                const d = this.distance(record)
                if (d == null) return <Text type='secondary'>—</Text>
                if (d <= 0) return <Tag color='green'>已到买点</Tag>
                return <span>{d.toFixed(1)}%</span>
            },
        },
        {
            title: '目标价', dataIndex: 'target', width: 110,
            render: (_, record) => {
                const start = Number(record.startPrice)
                if (!start) return '—'
                return (
                    <Tooltip title={`按起涨点估算 +25% = ${fmt(start * 1.25)}`}>
                        <span>{fmt(start * 1.25)}</span>
                    </Tooltip>
                )
            },
        },
        {
            title: '操作', dataIndex: 'actions', width: 140,
            render: (_, record) => this.renderActions(record),
        },
    ]

    render() {
        const {quotesAt} = this.state
        // 框架会把 Long 序列化成字符串，这里统一转成数字再展示
        const stat = (key) => Number(this.state.stats?.[key] || 0)
        const scan = this.state.scanState
        const total = stat('WATCHING') + stat('DROPPED')
        return (
            <Page>
                <div className='st-head'>
                    <div>
                        <div className='st-title'>短线形态</div>
                        <Text type='secondary'>盘整突破 → 放量涨停 → 回踩起涨点尽量买低 → 三四根阳线卖出 · 仅提示，不涉及实际交易</Text>
                    </div>
                    <Space size={12} wrap>
                        <span className='st-quote-meta'>{
                            scan?.running
                                ? '自动扫描中…'
                                : (scan?.finishedAt
                                    ? `上次扫描 ${scan.finishedAt.slice(5, 16)} · ${scan.message}`
                                    : '尚未自动扫描')
                        }</span>
                        <span className='st-quote-meta'>
                            {quotesAt ? `行情 ${clockText(quotesAt)}` : '行情未加载'}
                            {marketOpen() ? ' · 交易中' : ' · 非交易时段'}
                        </span>
                        <Button icon={<HistoryOutlined/>} onClick={this.openLookup}>倒查</Button>
                        <Button icon={<ExperimentOutlined/>} onClick={this.openBacktest}>回测</Button>
                        {PermUtils.hasPermission('short:manage') ? (
                            <Button icon={<SyncOutlined/>} loading={!!scan?.running} onClick={this.startScan}
                                    title='收盘后首次打开页面会自动扫描，定时任务仅兜底'>自动扫描</Button>
                        ) : null}
                        <Button icon={<ReloadOutlined/>} onClick={this.refresh}>刷新</Button>
                    </Space>
                </div>

                {this.renderSignals()}

                <div className='st-top'>{this.renderRules()}</div>

                <div className='st-table-card'>
                    <div className='st-stats'>
                        <Space size={16} wrap>
                            <span>候选合计 <b>{total}</b></span>
                            <span>观察中 <b>{stat('WATCHING')}</b></span>
                            <span>已放弃 <b>{stat('DROPPED')}</b></span>
                        </Space>
                    </div>
                    <ProTable
                        actionRef={this.tableRef}
                        rowKey='id'
                        searchInline
                        scrollX={1420}
                        emptyText={<div className='st-empty'>还没有候选，收盘后打开页面会自动扫描，或点右上角「自动扫描」。</div>}
                        searchFormRender={() => (
                            <>
                                <Form.Item name='keyword' noStyle>
                                    <Input prefix={<SearchOutlined/>} allowClear placeholder='搜索名称 / 代码'
                                           style={{width: 200}}/>
                                </Form.Item>
                                <Form.Item name='status' noStyle>
                                    <Select allowClear placeholder='全部状态' style={{width: 130}}
                                            options={STATUS_OPTIONS}/>
                                </Form.Item>
                            </>
                        )}
                        request={this.request}
                        columns={this.columns()}
                    />
                </div>


                <Modal
                    title={this.state.klineRecord
                        ? `${this.state.klineRecord.name || ''} ${this.state.klineRecord.code || ''}`
                        : 'K线'}
                    open={this.state.klineOpen}
                    onCancel={this.closeKline}
                    footer={null}
                    width={1040}
                    destroyOnHidden
                >
                    <Space style={{marginBottom: 10}}>
                        <Segmented
                            value={this.state.klineDays}
                            options={[60, 120, 240]}
                            onChange={this.changeKlineDays}
                        />
                        <Text type='secondary'>日 K · MA40 判盘整，MA60 看乖离</Text>
                    </Space>
                    <Spin spinning={this.state.klineLoading}>
                        {this.state.klineData ? (
                            <KlineChart
                                data={this.state.klineData}
                                startPrice={this.state.klineRecord?.startPrice}
                                prevLow={this.state.klineRecord?.prevLow}
                                signalDate={this.state.klineRecord?.signalDate}
                            />
                        ) : (
                            <div className='st-empty'>行情加载中…</div>
                        )}
                    </Spin>
                </Modal>

                <Modal
                    title='策略回测'
                    open={this.state.backtestOpen}
                    onCancel={this.closeBacktest}
                    footer={null}
                    width={1040}
                    destroyOnHidden
                >
                    <Space wrap style={{marginBottom: 12}}>
                        <Segmented
                            value={this.state.backtestMode}
                            options={[
                                {label: '近一月（涨停池）', value: 'pool'},
                                {label: '全市场（慢）', value: 'full'},
                            ]}
                            onChange={(v) => this.setState({backtestMode: v, backtest: null})}
                        />
                        <RangePicker
                            value={this.state.backtestRange}
                            allowClear={false}
                            disabledDate={(d) => d && d.isAfter(dayjs(), 'day')}
                            onChange={(v) => this.setState({backtestRange: v})}
                        />
                        <Button type='primary' loading={this.state.backtestLoading} onClick={this.startBacktest}>
                            开始回测
                        </Button>
                        <Text type='secondary'>
                            回踩起涨点买入，目标 +25% 或最长持有 10 日卖出，跌破前低止损；4 等份滚动年化（扣 0.12% 交易成本）
                            {this.state.backtestMode === 'full' ? '；有日K缓存约 20 秒，首次约 5 分钟' : '；涨停池约保留近一个月'}
                        </Text>
                    </Space>

                    {this.state.backtest?.running ? (
                        <Progress
                            percent={this.state.backtest.total
                                ? Math.round(((this.state.backtest.progress ?? this.state.backtest.processed) || 0)
                                    * 100 / this.state.backtest.total)
                                : 0}
                            status='active'
                            style={{marginBottom: 12}}
                        />
                    ) : null}

                    {this.state.backtest?.summary ? (
                        <Descriptions size='small' bordered column={{xs: 2, md: 4}} style={{marginBottom: 12}}>
                            <Descriptions.Item label='交易日'>{this.state.backtest.summary.days}</Descriptions.Item>
                            <Descriptions.Item label='信号数'>{this.state.backtest.summary.signals}</Descriptions.Item>
                            <Descriptions.Item label='触发买入'>{this.state.backtest.summary.entries}</Descriptions.Item>
                            <Descriptions.Item label='触发率'>{this.state.backtest.summary.entryRate}%</Descriptions.Item>
                            <Descriptions.Item label='胜率'>{this.state.backtest.summary.winRate}%</Descriptions.Item>
                            <Descriptions.Item label='平均收益'>{this.state.backtest.summary.avgReturn}%</Descriptions.Item>
                            <Descriptions.Item label='止损次数'>{this.state.backtest.summary.stops}</Descriptions.Item>
                            <Descriptions.Item label='盈亏比'>{this.state.backtest.summary.profitFactor}</Descriptions.Item>
                            <Descriptions.Item label='平均持有'>{this.state.backtest.summary.avgHoldDays} 天</Descriptions.Item>
                            <Descriptions.Item label='年化收益率（4 等份）'>
                                <b className={Number(this.state.backtest.summary.annualReturn) >= 30 ? 'st-up' : ''}>
                                    {this.state.backtest.summary.annualReturn}%
                                </b>
                            </Descriptions.Item>
                        </Descriptions>
                    ) : null}

                    <Table
                        size='small'
                        rowKey={(r) => `${r.signalDate}-${r.code}`}
                        loading={this.state.backtestLoading && !this.state.backtest?.running}
                        dataSource={this.state.backtest?.trades || []}
                        pagination={{pageSize: 20, showSizeChanger: false}}
                        scroll={{x: 980}}
                        locale={{emptyText: this.state.backtest?.running ? '回测中…' : '选择区间后点击开始回测'}}
                        columns={[
                            {title: '信号日', dataIndex: 'signalDate', width: 100},
                            {
                                title: '标的', dataIndex: 'name', width: 130,
                                render: (v, r) => (
                                    <div>
                                        <a className='st-name st-link' onClick={() => this.openKline(r)}>{v}</a>
                                        <div className='st-code'>{r.code}</div>
                                    </div>
                                ),
                            },
                            {title: '起涨点', dataIndex: 'startPrice', width: 76, render: (v) => fmt(v)},
                            {title: '止损', dataIndex: 'prevLow', width: 72, render: (v) => fmt(v)},
                            {title: '买入日', dataIndex: 'entryDate', width: 96, render: (v) => v || '—'},
                            {title: '买入价', dataIndex: 'entryPrice', width: 76, render: (v) => fmt(v)},
                            {title: '卖出日', dataIndex: 'exitDate', width: 96, render: (v) => v || '—'},
                            {title: '卖出价', dataIndex: 'exitPrice', width: 76, render: (v) => fmt(v)},
                            {
                                title: '原因', dataIndex: 'exitReason', width: 76,
                                render: (v) => {
                                    const color = v === '止损' ? 'red' : (v === '目标' ? 'green' : 'default')
                                    return v ? <Tag color={color}>{v}</Tag> : '—'
                                },
                            },
                            {
                                title: '收益', dataIndex: 'returnPct', width: 80,
                                render: (v) => (v == null ? '—'
                                    : <span className={v >= 0 ? 'st-up' : 'st-down'}>{v > 0 ? '+' : ''}{v}%</span>),
                            },
                            {title: '持有', dataIndex: 'holdDays', width: 64, render: (v) => (v == null ? '—' : `${v} 天`)},
                        ]}
                    />
                </Modal>

                <Modal
                    title='倒查历史形态'
                    open={this.state.lookupOpen}
                    onCancel={this.closeLookup}
                    footer={null}
                    width={1140}
                    destroyOnHidden
                >
                    <Space wrap style={{marginBottom: 12}}>
                        <Segmented
                            value={this.state.lookupMode}
                            options={[{label: '按日期', value: 'date'}, {label: '按个股', value: 'stock'}]}
                            onChange={(v) => this.setState({lookupMode: v, lookupRows: null})}
                        />
                        {this.state.lookupMode === 'stock' ? (
                            <Input
                                style={{width: 160}}
                                placeholder='代码，如 002226'
                                value={this.state.lookupCode}
                                onChange={(e) => this.setState({lookupCode: e.target.value})}
                                onPressEnter={this.runLookup}
                            />
                        ) : null}
                        <DatePicker
                            value={this.state.lookupDate}
                            allowClear={false}
                            disabledDate={(d) => d && d.isAfter(dayjs(), 'day')}
                            onChange={(v) => this.setState({lookupDate: v})}
                        />
                        <Button type='primary' loading={this.state.lookupLoading} onClick={this.runLookup}>查询</Button>
                        <Text type='secondary'>
                            {this.state.lookupMode === 'stock' ? '纯 K 线判断，任意历史日期可用' : '只做复盘，不写入观察池（涨停池约保留近一个月）'}
                        </Text>
                    </Space>
                    <Table
                        size='small'
                        rowKey='code'
                        loading={this.state.lookupLoading}
                        dataSource={this.state.lookupRows || []}
                        pagination={false}
                        scroll={{x: 1180}}
                        locale={{emptyText: this.state.lookupRows ? '当天没有符合条件的形态' : '选择日期后点击查询'}}
                        columns={[
                            {
                                title: '标的', dataIndex: 'name', width: 130,
                                render: (v, r) => (
                                    <div>
                                        <a className='st-name st-link' onClick={() => this.openKline(r)}>{v}</a>
                                        <div className='st-code'>{r.code}</div>
                                    </div>
                                ),
                            },
                            {title: '涨停价', dataIndex: 'limitPrice', width: 80, render: (v) => fmt(v)},
                            {title: '起涨点', dataIndex: 'startPrice', width: 80, render: (v) => fmt(v)},
                            {title: '止损', dataIndex: 'prevLow', width: 80, render: (v) => fmt(v)},
                            {title: '放量', dataIndex: 'volumeRatio', width: 70, render: (v) => `${fmt(v, 1)} 倍`},
                            {
                                title: <Tooltip title='信号日前 30 个交易日（最高 − 最低）÷ 最低'>
                                    30日箱体
                                </Tooltip>,
                                dataIndex: 'box40', width: 92,
                                render: (v) => `${fmt(v, 1)}%`,
                            },
                            {
                                title: <Tooltip title='收盘价线性回归斜率 × 30 ÷ 均价 × 100%，越接近 0 越平'>
                                    30日趋势
                                </Tooltip>,
                                dataIndex: 'trend40', width: 92,
                                render: (v) => `${v > 0 ? '+' : ''}${fmt(v, 1)}%`,
                            },
                            {
                                title: <Tooltip title='（信号日收盘 − MA60）÷ MA60 × 100%，MA60 为最近 60 个交易日收盘均价'>
                                    60日乖离
                                </Tooltip>,
                                dataIndex: 'bias60', width: 92,
                                render: (v) => (v == null ? '—'
                                    : <span className={v >= 30 ? 'st-up' : ''}>{v > 0 ? '+' : ''}{fmt(v, 1)}%</span>),
                            },
                            {title: '买入日', dataIndex: 'entryDate', width: 96, render: (v) => v || <Tag>未触发</Tag>},
                            {title: '买入价', dataIndex: 'entryPrice', width: 76, render: (v) => fmt(v)},
                            {title: '卖出日', dataIndex: 'exitDate', width: 96, render: (v) => v || '—'},
                            {title: '卖出价', dataIndex: 'exitPrice', width: 76, render: (v) => fmt(v)},
                            {
                                title: '原因', dataIndex: 'exitReason', width: 72,
                                render: (v) => {
                                    if (!v) return '—'
                                    const color = v === '止损' ? 'red' : (v === '目标' ? 'green' : 'default')
                                    return <Tag color={color}>{v}</Tag>
                                },
                            },
                            {
                                title: '收益', dataIndex: 'returnPct', width: 76,
                                render: (v) => (v == null ? '—'
                                    : <span className={v >= 0 ? 'st-up' : 'st-down'}>{v > 0 ? '+' : ''}{v}%</span>),
                            },
                        ]}
                    />
                </Modal>
            </Page>
        )
    }
}
