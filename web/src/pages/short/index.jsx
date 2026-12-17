import DeleteOutlined from '@ant-design/icons/DeleteOutlined';
import MoreOutlined from '@ant-design/icons/MoreOutlined';
import LineChartOutlined from '@ant-design/icons/LineChartOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import SearchOutlined from '@ant-design/icons/SearchOutlined';
import SyncOutlined from '@ant-design/icons/SyncOutlined';
import ExperimentOutlined from '@ant-design/icons/ExperimentOutlined';
import ThunderboltOutlined from '@ant-design/icons/ThunderboltOutlined';
import {
    Alert, Button, Card, DatePicker, Descriptions, Dropdown, Input, message,
    Modal, Pagination, Progress, Segmented, Select, Space, Spin, Table, Tag, Tooltip, Typography,
} from 'antd'
const {RangePicker} = DatePicker
import dayjs from 'dayjs'
import React from 'react'
import {HttpClient, Page, PermUtils} from '@jiangood/open-admin'
import KlineChart, {Sparkline} from './KlineChart';
import {prefetchGet, prefetchPost} from '../../smooth/requestCache';
import './short.css'

const {Text} = Typography
const PAGE_SIZE = 12

export async function preFetch() {
    await Promise.allSettled([
        (async () => {
            const rs = await prefetchPost('short/page', null, {page: 1, size: PAGE_SIZE})
            const rows = Array.isArray(rs?.data?.content) ? rs.data.content : []
            const codes = [...new Set(rows.map(item => item?.code).filter(Boolean))]
            if (codes.length) {
                await Promise.allSettled([
                    prefetchGet('short/quote', {codes: codes.join(',')}),
                    prefetchGet('short/kline-batch', {codes: codes.join(','), days: 40}),
                ])
            }
        })(),
        prefetchGet('short/calendar', {days: 120}),
        prefetchGet('short/stats'),
        prefetchGet('short/scan-status'),
        prefetchGet('short/signals'),
    ])
}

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
    ['形态', '首根放量涨停并突破平台（不是双底/三底）；涨停收盘价 ≤7.11 元'],
    ['盘整', '30 日箱体振幅 ≤20%，回归趋势 -6.4%~8%；前 60 日跌幅 ≤10.2%，MA20 乖离 ≤8.3%'],
    ['量能', '涨停日量 ≥前5日均量 1.5 倍且 ≤前20日均量 8.83 倍；涨停日振幅 ≤11.7%'],
    ['买点', '涨停后 7 日内回踩起涨点；回踩日低开 ≤2.78%，买入价较涨停收盘回撤 ≤11.7%，奖励风险比 ≤6.43'],
    ['卖点', '分批：+32% 卖一半，剩余 +38% 或最长持有 14 日；浮盈达 +8% 后止损上移至 +3%'],
    ['止损', '跌破涨停前一根 K 线最低点或保护止盈位，无条件卖出'],
    ['仓位', '资金分 4 等份，每份一只，最少买 4 只'],
    ['选股', '不看基本面，不套选股八条；不看大盘；只做这一种形态'],
]

export default class ShortPage extends React.Component {
    state = {
        rows: [],
        candidatePage: 1,
        candidateTotal: 0,
        candidateLoading: false,
        keyword: '',
        status: '',
        prices: {},
        quotesAt: null,
        stats: {},
        signals: [],
        calendar: [],
        mini: {},
        signalsAt: null,
        scanState: null,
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

    timer = null
    kwTimer = null

    componentDidMount() {
        this.loadStats()
        this.loadCalendar()
        this.loadCandidates(1)
        this.loadScanStatus().then((st) => this.maybeAutoScan(st))
        this.loadSignals()
        this.timer = setInterval(() => {
            if (!marketOpen()) return
            this.loadCandidates(this.state.candidatePage, true)
            this.loadSignals()
        }, 30000)
    }

    componentWillUnmount() {
        if (this.timer) clearInterval(this.timer)
        if (this.kwTimer) clearTimeout(this.kwTimer)
        if (this.scanTimer) clearInterval(this.scanTimer)
    }

    loadCalendar = async () => {
        try {
            const rs = await HttpClient.get('short/calendar', {days: 120})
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
            const rs = await HttpClient.get('short/stats')
            this.setState({stats: rs?.data || {}})
        } catch (e) {
            // 统计失败不影响列表
        }
    }

    loadScanStatus = async () => {
        try {
            const rs = await HttpClient.get('short/scan-status')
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
            const rs = await HttpClient.get('short/signals')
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
            const rs = await HttpClient.get('short/kline', {code, days})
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
                ? 'short/backtest-full-status' : 'short/backtest-status'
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
            message.info('全市场回测命中日K缓存约 20 秒；首次或跨日刷新缓存约 5~10 分钟，可关闭窗口等待')
        }
        this.setState({backtestLoading: true})
        try {
            const url = this.state.backtestMode === 'full' ? 'short/backtest-full' : 'short/backtest'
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
                    ? 'short/backtest-full-status' : 'short/backtest-status'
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

    startScan = () => this.runScan(false)

    runScan = async (quiet) => {
        try {
            const rs = await HttpClient.post('short/scan', null)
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
                const rs = await HttpClient.get('short/scan-status')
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
            const rs = await HttpClient.get('short/quote', {codes: valid.join(',')})
            const prices = {}
            ;(rs?.data?.quotes || []).forEach(q => {
                if (q?.code) prices[q.code] = q
            })
            this.setState({prices, quotesAt: new Date()})
        } catch (e) {
            this.setState({quotesAt: new Date()})
        }
    }

    loadCandidates = async (page = 1, force = false) => {
        this.setState({candidateLoading: true})
        try {
            const params = {page, size: PAGE_SIZE}
            const kw = this.state.keyword?.trim()
            if (kw) params.keyword = kw
            if (this.state.status) params.status = this.state.status
            const rs = await HttpClient.post('short/page', null, params, force ? {cache: 'reload'} : undefined)
            const data = rs?.data || {}
            const rows = Array.isArray(data.content) ? data.content : []
            const total = data.totalElements != null ? Number(data.totalElements) : rows.length
            const current = data.page != null ? Number(data.page)
                : (data.number != null ? Number(data.number) : page)
            this.setState({rows, candidateTotal: total, candidatePage: current, candidateLoading: false})
            this.loadQuotes(rows.map(r => r.code))
            this.loadMini(rows.map(r => r.code))
        } catch (e) {
            this.setState({candidateLoading: false})
        }
    }

    changeKeyword = (e) => {
        const keyword = e?.target?.value || ''
        this.setState({keyword})
        if (this.kwTimer) clearTimeout(this.kwTimer)
        this.kwTimer = setTimeout(() => this.loadCandidates(1), 300)
    }

    changeStatus = (status) => {
        this.setState({status: status || ''}, () => this.loadCandidates(1))
    }

    loadMini = async (codes) => {
        const valid = [...new Set((codes || []).filter(Boolean))]
        if (!valid.length) return
        try {
            const rs = await HttpClient.get('short/kline-batch', {codes: valid.join(','), days: 40})
            this.setState({mini: rs?.data || {}})
        } catch (e) {
            // 迷你走势失败不影响主表
        }
    }

    refresh = () => {
        this.loadCandidates(this.state.candidatePage, true)
        this.loadStats()
    }

    // ---------- 新增 / 编辑 ----------

    // ---------- 交易状态 ----------

    updateStatus = async (record, status) => {
        await HttpClient.post('short/update', {...record, status})
        this.refresh()
    }

    remove = (record) => {
        Modal.confirm({
            title: '删除候选',
            content: `确定删除「${record.name || record.code}」？记录会从观察池移除，不影响行情数据。`,
            okType: 'danger',
            onOk: async () => {
                await HttpClient.post('short/delete', {id: record.id})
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

    renderCandidateCard = (record) => {
        const q = this.quoteOf(record)
        const d = this.distance(record)
        const days = this.tradingDaysSince(record.signalDate)
        const inWindow = [3, 5, 7].includes(days)
        const meta = STATUS_META[record.status] || STATUS_META.WATCHING
        const start = Number(record.startPrice)
        const up = q ? Number(q.changePct) >= 0 : true
        const canManage = PermUtils.hasPermission('short:manage')
        return (
            <Card key={record.id} size='small' className='st-cand-card'>
                <div className='st-cand-head'>
                    <div className='st-cand-title'>
                        <a className='st-name st-link' onClick={() => this.openKline(record)}>
                            {record.name || '—'}
                        </a>
                        <span className='st-code'>{record.code}</span>
                    </div>
                    <div className='st-cand-head-right'>
                        <Tag color={meta.color}>{meta.label}</Tag>
                        {canManage ? (
                            <Dropdown
                                trigger={['click']}
                                menu={{
                                    items: [{
                                        key: 'delete',
                                        danger: true,
                                        icon: <DeleteOutlined/>,
                                        label: '删除候选',
                                        onClick: () => this.remove(record),
                                    }],
                                }}
                            >
                                <Button size='small' type='text' icon={<MoreOutlined/>}/>
                            </Dropdown>
                        ) : null}
                    </div>
                </div>
                <div className='st-cand-spark' onClick={() => this.openKline(record)}>
                    <Sparkline
                        points={this.state.mini[record.code]}
                        startPrice={record.startPrice}
                        prevLow={record.prevLow}
                        signalDate={record.signalDate}
                    />
                </div>
                <div className='st-cand-quote'>
                    <div>
                        <div className='st-cand-label'>现价</div>
                        {q ? (
                            <>
                                <div className={up ? 'st-up st-cand-price' : 'st-down st-cand-price'}>
                                    {fmt(q.price)}
                                </div>
                                <div className={up ? 'st-up st-sub' : 'st-down st-sub'}>
                                    {up ? '+' : ''}{Number(q.changePct || 0).toFixed(2)}%
                                </div>
                            </>
                        ) : <Text type='secondary'>—</Text>}
                    </div>
                    <div>
                        <div className='st-cand-label'>距起涨点</div>
                        {d == null ? <Text type='secondary'>—</Text>
                            : d <= 0 ? <Tag color='green'>已到买点</Tag>
                                : <div className='st-cand-price'>{d.toFixed(1)}%</div>}
                    </div>
                    <div>
                        <div className='st-cand-label'>信号日</div>
                        <div>{record.signalDate || '—'}</div>
                        <div className={inWindow ? 'st-day-window' : 'st-sub'}>
                            第 {days} 天{inWindow ? ' · 回调窗口' : ''}
                        </div>
                    </div>
                </div>
                <div className='st-cand-levels'>
                    <div><span>涨停价</span><b>{fmt(record.limitPrice)}</b></div>
                    <div><span>起涨点</span><b className='st-start'>{fmt(record.startPrice)}</b></div>
                    <div><span>止损</span><b className='st-stop'>{fmt(record.prevLow)}</b></div>
                </div>
                <div className='st-cand-targets'>
                    <Tooltip title={`按起涨点估算：+32% = ${fmt(start * 1.32)}`}>
                        <span>目标1 +32% <b>{fmt(start * 1.32)}</b></span>
                    </Tooltip>
                    <Tooltip title={`按起涨点估算：+38% = ${fmt(start * 1.38)}`}>
                        <span>目标2 +38% <b>{fmt(start * 1.38)}</b></span>
                    </Tooltip>
                </div>
                {record.note ? (
                    <Tooltip title={record.note}>
                        <div className='st-cand-note'>{record.note}</div>
                    </Tooltip>
                ) : null}
            </Card>
        )
    }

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
                        <Text type='secondary'>盘整突破 → 放量涨停 → 回踩起涨点尽量买低 → 分批止盈 · 仅提示，不涉及实际交易</Text>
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

                <div className='st-table-card st-candidate-panel'>
                    <div className='st-stats st-cand-toolbar'>
                        <Space size={16} wrap>
                            <span>候选合计 <b>{total}</b></span>
                            <span>观察中 <b>{stat('WATCHING')}</b></span>
                            <span>已放弃 <b>{stat('DROPPED')}</b></span>
                        </Space>
                        <Space wrap>
                            <Input
                                prefix={<SearchOutlined/>}
                                allowClear
                                placeholder='搜索名称 / 代码'
                                value={this.state.keyword}
                                onChange={this.changeKeyword}
                                style={{width: 200}}
                            />
                            <Select
                                allowClear
                                placeholder='全部状态'
                                value={this.state.status || undefined}
                                onChange={this.changeStatus}
                                style={{width: 130}}
                                options={STATUS_OPTIONS}
                            />
                        </Space>
                    </div>
                    <Spin spinning={this.state.candidateLoading}>
                        {this.state.rows.length ? (
                            <div className='st-cards'>
                                {this.state.rows.map((record) => this.renderCandidateCard(record))}
                            </div>
                        ) : (
                            <div className='st-empty'>
                                还没有候选，收盘后打开页面会自动扫描，或点右上角「自动扫描」。
                            </div>
                        )}
                    </Spin>
                    {Number(this.state.candidateTotal) > PAGE_SIZE ? (
                        <div className='st-cand-pagination'>
                            <Pagination
                                current={this.state.candidatePage}
                                pageSize={PAGE_SIZE}
                                total={Number(this.state.candidateTotal)}
                                showSizeChanger={false}
                                onChange={(page) => this.loadCandidates(page)}
                            />
                        </div>
                    ) : null}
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
                            回踩起涨点买入；+32% 卖一半，剩余 +38% 或最长持有 14 日，浮盈 +8% 后止损上移至 +3%；4 等份滚动年化（扣 0.12% 交易成本）
                            {this.state.backtestMode === 'full' ? '；日K缓存命中约 20 秒，首次/新交易日拉取约 5~10 分钟' : '；涨停池约保留近一个月，日K命中缓存后较快'}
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
                                    const color = (v === '止损' ? 'red' : (v && (v.includes('目标') || v.includes('保护') || v === '到期') ? 'green' : 'default'))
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
            </Page>
        )
    }
}
