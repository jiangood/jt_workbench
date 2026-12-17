import React from 'react';
import {
    Badge,
    Button,
    Card,
    Col,
    Empty,
    Row,
    Segmented,
    Space,
    Spin,
    Tag,
    Typography,
    message,
} from 'antd';
import ArrowDownOutlined from '@ant-design/icons/ArrowDownOutlined';
import ArrowUpOutlined from '@ant-design/icons/ArrowUpOutlined';
import BellOutlined from '@ant-design/icons/BellOutlined';
import BookOutlined from '@ant-design/icons/BookOutlined';
import CloudDownloadOutlined from '@ant-design/icons/CloudDownloadOutlined';
import DollarOutlined from '@ant-design/icons/DollarOutlined';
import EditOutlined from '@ant-design/icons/EditOutlined';
import ReloadOutlined from '@ant-design/icons/ReloadOutlined';
import TeamOutlined from '@ant-design/icons/TeamOutlined';
import {HttpClient, Page, Perm, history} from '@jiangood/open-admin';
import {zsxqPlainText} from './zsxq/richText';
import {coverSrc} from './book/cover';
import ExchangeRateChart from './index/exchangeRateChart';
import {checkAppUpdate, hasUpdateChecker} from '../components/reader/nativeBridge';
import {prefetchGet} from '../smooth/requestCache';

const {Text, Title, Paragraph} = Typography;

/** Quasar 风格 PreFetch：进入页面前提前预热首屏数据 */
export async function preFetch() {
    await Promise.allSettled([
        prefetchGet('dashboard/summary'),
        prefetchGet('exchange/usd-cny?range=3m'),
    ]);
}

const REPEAT = {
    '': '单次',
    daily: '每天',
    weekly: '每周',
    monthly: '每月',
    yearly: '每年',
};

const FX_RANGES = [
    {label: '1月', value: '1m'},
    {label: '3月', value: '3m'},
    {label: '6月', value: '6m'},
    {label: '1年', value: '1y'},
];
const FX_RANGE_LABELS = Object.fromEntries(FX_RANGES.map((item) => [item.value, item.label]));

function pad(n) {
    return String(n).padStart(2, '0');
}

function fmtDateTime(v) {
    if (!v) return '';
    const s = String(v);
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
        const d = new Date(s);
        if (!Number.isNaN(d.getTime())) {
            const sameDay = d.toDateString() === new Date().toDateString();
            const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
            if (sameDay) return hm;
            return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
        }
        return s.replace('T', ' ').slice(0, 16).replace(/-/g, '/');
    }
    if (/^\d+$/.test(s)) {
        const d = new Date(Number(s));
        if (!Number.isNaN(d.getTime())) {
            const sameDay = d.toDateString() === new Date().toDateString();
            const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
            if (sameDay) return hm;
            return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
        }
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.slice(5);
    return s.slice(0, 16);
}

function offsetText(offsets) {
    const list = Array.isArray(offsets) ? offsets : [];
    const leads = list.filter((o) => o > 0).sort((a, b) => b - a);
    const sameDay = list.includes(0);
    if (!leads.length) return '当天';
    return `提前 ${leads.join('/')} 天${sameDay ? ' + 当天' : ''}`;
}

function remindTone(daysLeft) {
    const d = Number(daysLeft);
    if (!Number.isFinite(d)) return {text: '—', color: 'default'};
    if (d < 0) return {text: '待发送', color: 'red'};
    if (d === 0) return {text: '今天', color: 'red'};
    if (d <= 3) return {text: `${d} 天后`, color: 'orange'};
    return {text: `${d} 天后`, color: 'default'};
}

function lunarLabel(r) {
    if (!r?.lunar || !r.lunarMonth || !r.lunarDay) return null;
    return `农历${r.lunarLeap ? '闰' : ''}${r.lunarMonth}月${r.lunarDay}日`;
}

function CardHead({icon, title, extra, href, linkText = '查看全部'}) {
    return (
        <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12}}>
            <Space size={8}>
                {icon}
                <span style={{fontSize: 16, fontWeight: 600}}>{title}</span>
                {extra}
            </Space>
            {href ? <a href={href} style={{fontSize: 13}}>{linkText} →</a> : null}
        </div>
    );
}

function EmptyHint({text, href, action}) {
    return (
        <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
                <div>
                    <div style={{marginBottom: href ? 6 : 0}}>{text}</div>
                    {href ? <a href={href}>{action} →</a> : null}
                </div>
            }
        />
    );
}

const BOOK_STATUS = {
    unread: '待读',
    reading: '阅读中',
    read: '已读',
};

function BookThumb({book}) {
    const src = coverSrc(book?.coverUrl);
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
        setFailed(false);
    }, [src]);

    const style = {flex: 'none', width: 42, height: 58, borderRadius: 4};
    if (!src || failed) {
        return (
            <div aria-label='封面占位'
                 style={{...style, background: '#f5f5f5', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#bfbfbf'}}>
                <BookOutlined/>
            </div>
        );
    }
    return (
        <img
            src={src}
            alt={`${book?.title || '图书'}封面`}
            loading='lazy'
            decoding='async'
            onError={() => setFailed(true)}
            style={{...style, objectFit: 'cover', background: '#f5f5f5'}}
        />
    );
}

export default class HomePage extends React.Component {
    state = {
        loading: true,
        summary: null,
        exchangeRate: null,
        exchangeRange: '3m',
        exchangeLoading: false,
        exchangeFailed: false,
        updatedAt: null,
    };

    exchangeRequestId = 0;

    componentDidMount() {
        this.load();
    }

    componentWillUnmount() {
        this.exchangeRequestId += 1;
    }

    load = (force = false) => {
        this.setState({loading: true, updatedAt: null});
        // 两个接口互不阻塞：汇总数据先返回先渲染，汇率请求较慢时不影响首页主体
        this.loadSummary(force);
        this.loadExchangeRate(this.state.exchangeRange, force);
    };

    loadSummary = async (force = false) => {
        try {
            const response = await HttpClient.get('dashboard/summary', null, force ? {cache: 'reload'} : undefined);
            this.setState({summary: response?.data || null, loading: false, updatedAt: new Date()});
        } catch (e) {
            this.setState({summary: null, loading: false});
            message.error('首页数据加载失败');
        }
    };

    loadExchangeRate = async (range, force = false) => {
        const requestId = ++this.exchangeRequestId;
        this.setState({exchangeRange: range, exchangeLoading: true, exchangeFailed: false});
        try {
            const response = await HttpClient.get(`exchange/usd-cny?range=${range}`, null, force ? {cache: 'reload'} : undefined);
            if (requestId !== this.exchangeRequestId) return;
            const data = response?.data || null;
            this.setState({
                exchangeRate: data,
                exchangeLoading: false,
                exchangeFailed: !data?.available,
            });
        } catch (e) {
            if (requestId !== this.exchangeRequestId) return;
            this.setState({exchangeRate: null, exchangeLoading: false, exchangeFailed: true});
        }
    };

    renderExchangeRateCard() {
        const {exchangeRate: rate, exchangeRange, exchangeLoading, exchangeFailed} = this.state;
        const available = rate && rate.available !== false && Number.isFinite(Number(rate.price));
        const change = rate?.change == null ? null : Number(rate.change);
        const changePct = rate?.changePct == null ? null : Number(rate.changePct);
        const rising = change > 0;
        const falling = change < 0;
        const deltaColor = rising ? '#cf1322' : falling ? '#389e0d' : '#666';
        const deltaIcon = rising ? <ArrowUpOutlined/> : falling ? <ArrowDownOutlined/> : null;
        const history = (rate?.history || []).filter((point) => Number.isFinite(Number(point?.close)));
        const values = history.map((point) => Number(point.close));
        const low = values.length ? Math.min(...values) : null;
        const high = values.length ? Math.max(...values) : null;
        const loading = (this.state.loading && !rate) || (exchangeLoading && !rate);

        return (
            <Card bordered={false} style={{height: '100%'}} bodyStyle={{padding: 18}}>
                <CardHead icon={<DollarOutlined style={{color: '#1677ff'}}/>} title="美元兑人民币" extra={<Tag>USD/CNY</Tag>}/>
                {loading ? (
                    <div style={{textAlign: 'center', padding: '52px 0'}}><Spin/></div>
                ) : available ? (
                    <div>
                        <div style={{display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap'}}>
                            <div>
                                <div style={{fontSize: 32, fontWeight: 700, lineHeight: 1.1, color: '#222', fontFamily: 'monospace'}}>
                                    {Number(rate.price).toFixed(4)}
                                    <span style={{fontSize: 13, fontWeight: 400, color: '#999', marginLeft: 6}}>CNY</span>
                                </div>
                                <div style={{marginTop: 6, fontSize: 14, color: deltaColor, fontWeight: 500}}>
                                    {deltaIcon} {Number.isFinite(change) ? `${change > 0 ? '+' : ''}${change.toFixed(4)}` : '—'}
                                    {Number.isFinite(changePct) ? ` (${changePct > 0 ? '+' : ''}${changePct.toFixed(2)}%)` : ''}
                                </div>
                            </div>
                            <Segmented
                                size="small"
                                value={exchangeRange}
                                options={FX_RANGES}
                                disabled={this.state.loading || exchangeLoading}
                                onChange={this.loadExchangeRate}
                            />
                        </div>
                        <div style={{marginTop: 8, color: '#999', fontSize: 12}}>
                            较前一交易日{rate.asOf ? ` · 数据日期 ${rate.asOf}` : ' · 日线参考汇率'}
                        </div>
                        <div style={{marginTop: 12, opacity: exchangeLoading ? 0.55 : 1}} aria-busy={exchangeLoading}>
                            <Spin spinning={exchangeLoading}>
                                <ExchangeRateChart history={rate.history || []}/>
                            </Spin>
                        </div>
                        <div style={{display: 'flex', justifyContent: 'space-between', gap: 12, color: '#999', fontSize: 12, marginTop: 4}}>
                            <span>近 {FX_RANGE_LABELS[exchangeRange] || '3月'} · {low == null || high == null ? '—' : `${low.toFixed(4)} – ${high.toFixed(4)}`}</span>
                            <span>{history.length} 个交易日</span>
                        </div>
                        <div style={{marginTop: 6, color: '#999', fontSize: 12}}>
                            来源：{rate.sourceName || '欧洲央行参考汇率'} · 日线参考数据
                        </div>
                    </div>
                ) : (
                    <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                            <div>
                                <div style={{marginBottom: 8}}>{exchangeFailed ? '汇率数据暂不可用（行情源连接失败）' : '暂无汇率趋势数据'}</div>
                                <Button size="small" onClick={() => this.loadExchangeRate(exchangeRange)} loading={exchangeLoading}>重新加载</Button>
                            </div>
                        }
                    />
                )}
            </Card>
        );
    }

    renderBooksCard() {
        const items = this.state.summary?.books?.recent || [];
        return (
            <Card bordered={false} style={{height: '100%'}} bodyStyle={{padding: 18}}>
                <CardHead icon={<BookOutlined style={{color: '#1677ff'}}/>} title="最近在读" href="#/book"/>
                {items.length ? (
                    <div>
                        {items.map((b) => {
                            const pct = Math.max(0, Math.min(100, Number(b.progress) || 0));
                            const done = b.status === 'read';
                            return (
                                <a key={b.id} href={`#/book/read/${b.id}`}
                                   style={{display: 'flex', gap: 12, padding: '10px 0', borderBottom: '1px solid #f5f5f5', color: 'inherit'}}>
                                    <BookThumb book={b}/>
                                    <div style={{minWidth: 0, flex: 1}}>
                                        <div style={{fontSize: 14, color: '#222', lineHeight: 1.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
                                            {b.title || '(未命名)'}
                                        </div>
                                        <div style={{fontSize: 12, color: '#999', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
                                            {b.author || '未知作者'}
                                        </div>
                                        <div style={{marginTop: 8, height: 3, borderRadius: 2, background: '#f0f0f0', overflow: 'hidden'}}>
                                            <div style={{width: `${pct}%`, height: '100%', background: done ? '#16a34a' : '#1677ff'}}/>
                                        </div>
                                        <div style={{display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, color: '#999', marginTop: 4}}>
                                            <span>{BOOK_STATUS[b.status] || '待读'}</span>
                                            <span>{pct}%</span>
                                        </div>
                                    </div>
                                </a>
                            );
                        })}
                    </div>
                ) : (
                    <EmptyHint text="还没有阅读记录，去书架挑一本吧" href="#/book" action="去书架"/>
                )}
            </Card>
        );
    }

    renderReminderCard() {
        const reminders = this.state.summary?.reminders || {};
        const items = reminders.upcoming || [];
        return (
            <Card bordered={false} style={{height: '100%'}} bodyStyle={{padding: 18}}>
                <CardHead icon={<BellOutlined style={{color: '#fa8c16'}}/>} title="近期提醒" href="#/reminder"/>
                {items.length ? (
                    <div>
                        {items.map((r) => {
                            const tone = remindTone(r.daysLeft);
                            const when = r.lunar ? (lunarLabel(r) || `农历 ${r.eventDate}`) : r.eventDate;
                            const lead = offsetText(r.offsets);
                            const repeat = REPEAT[r.type || ''] || (r.type || '单次');
                            return (
                                <a key={r.id} href="#/reminder" style={{display: 'flex', justifyContent: 'space-between', gap: 12, padding: '10px 0', borderBottom: '1px solid #f5f5f5', color: 'inherit'}}>
                                    <div style={{minWidth: 0}}>
                                        <div style={{fontSize: 14, color: '#222', lineHeight: 1.5}}>{r.title || '(未命名)'}</div>
                                        <div style={{fontSize: 12, color: '#999', marginTop: 2}}>
                                            {when}{r.remindAt ? ` ${r.remindAt}` : ''} · {repeat}{lead === '当天' ? '' : ` · ${lead}`}
                                        </div>
                                    </div>
                                    <div style={{flex: 'none', paddingTop: 1}}>
                                        <Tag color={tone.color}>{tone.text}</Tag>
                                    </div>
                                </a>
                            );
                        })}
                    </div>
                ) : (
                    <EmptyHint text="未来 30 天暂无提醒" href="#/reminder" action="新建提醒"/>
                )}
            </Card>
        );
    }

    renderZsxqCard() {
        const zsxq = this.state.summary?.zsxq || {};
        const items = zsxq.latest || [];
        return (
            <Card bordered={false} style={{height: '100%'}} bodyStyle={{padding: 18}}>
                <CardHead icon={<TeamOutlined style={{color: '#eb2f96'}}/>} title="知识星球" href="#/zsxq"/>
                {items.length ? (
                    <div>
                        {items.map((t) => (
                            <a key={t.id} href="#/zsxq" style={{display: 'flex', justifyContent: 'space-between', gap: 12, padding: '10px 0', borderBottom: '1px solid #f5f5f5', color: 'inherit'}}>
                                <div style={{minWidth: 0, fontSize: 14, color: '#222', lineHeight: 1.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
                                    {zsxqPlainText(t.preview) || '(无内容)'}
                                </div>
                                <div style={{flex: 'none', fontSize: 12, color: '#999', paddingTop: 2}}>
                                    {fmtDateTime(t.time)}
                                </div>
                            </a>
                        ))}
                        <div style={{marginTop: 10, fontSize: 12, color: '#999'}}>
                            帖子 {zsxq.total ?? 0}
                        </div>
                    </div>
                ) : (
                    <EmptyHint text="暂无归档话题，等待同步任务拉取" href="#/zsxq" action="去知识星球"/>
                )}
            </Card>
        );
    }

    openQuickNote = () => {
        history.push('/note/edit');
    };

    render() {
        const {loading, summary, updatedAt} = this.state;
        return (
            <Page>
                <div className='jt-dashboard-head'
                     style={{display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap', marginBottom: 16}}>
                    <div>
                        <Title level={4} style={{margin: 0}}>Dashboard</Title>
                        <Text type="secondary">今日概览 · 提醒与常用信息一屏可读</Text>
                    </div>
                    <Space>
                        <Text type="secondary" style={{fontSize: 12}}>
                            {updatedAt ? `更新于 ${pad(updatedAt.getHours())}:${pad(updatedAt.getMinutes())}` : ''}
                        </Text>
                        <Perm code='note:edit'>
                            <Button type='primary' icon={<EditOutlined/>} onClick={this.openQuickNote}>
                                写笔记
                            </Button>
                        </Perm>
                        {hasUpdateChecker() ? (
                            <Button icon={<CloudDownloadOutlined/>} onClick={checkAppUpdate}>检查更新</Button>
                        ) : null}
                        <Button icon={<ReloadOutlined/>} onClick={() => this.load(true)} loading={loading}>刷新</Button>
                    </Space>
                </div>

                {loading && !summary ? (
                    <div style={{textAlign: 'center', padding: '80px 0'}}><Spin size="large"/></div>
                ) : (
                    <Row className='jt-dashboard-grid'
                         gutter={[{xs: 0, sm: 0, md: 0, lg: 16, xl: 16, xxl: 16}, 16]}>
                        <Col xs={24} lg={12} xl={6}>
                            {this.renderBooksCard()}
                        </Col>
                        <Col xs={24} lg={12} xl={6}>
                            {this.renderReminderCard()}
                        </Col>
                        <Col xs={24} lg={12} xl={6}>
                            {this.renderExchangeRateCard()}
                        </Col>
                        <Col xs={24} lg={12} xl={6}>
                            {this.renderZsxqCard()}
                        </Col>
                    </Row>
                )}
            </Page>
        );
    }
}
