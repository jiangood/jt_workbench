import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import TrendingUpIcon from '@mui/icons-material/TrendingUpOutlined';
import {api, errorText} from '../api.js';
import {readCloudText} from '../cloudData.js';
import {newId} from '../notes.js';
import {ConfirmModal, Modal} from '../components/Modal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {
    CODE_PATTERN,
    SIGNAL_CFG,
    STOCKS_CACHE,
    STOCKS_SIDECAR,
    STOCKS_SIDECAR_LEGACY,
    buildStockCsv,
    diffPct,
    emptyStockFile,
    getSignalRank,
    isMarketOpen,
    normalizeCode,
    normalizeStock,
    normalizeStockFile,
    refreshIntervalMs,
    splitTags,
} from '../stock.js';

function pad(n) {
    return String(n).padStart(2, '0');
}

function fmtNum(value, digits = 2) {
    if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return null;
    return Number(value).toFixed(digits);
}

function draftFromItem(item) {
    return {
        id: item?.id || '',
        code: item?.code || '',
        name: item?.name || '',
        tag: item?.tag || '',
        controllingShareholder: item?.controllingShareholder || '',
        actualController: item?.actualController || '',
        entryPrice: item?.entryPrice ?? '',
        heavyPrice: item?.heavyPrice ?? '',
        tp1: item?.tp1 ?? '',
        tp2: item?.tp2 ?? '',
        yearInit: item?.yearInit ?? '',
        dividendYield: item?.dividendYield ?? '',
        prevChg: item?.prevChg ?? '',
        updDate: item?.updDate || '',
        enabled: item ? item.enabled !== false : true,
    };
}

function numOrNull(value) {
    if (value === '' || value === null || value === undefined) return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function triggerOnKey(action) {
    return (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        action();
    };
}

const SIGNAL_COLORS = ['success', 'success', 'default', 'warning', 'primary'];

function StockEditorModal({open, item, existingTags, onClose, onSave}) {
    const [form, setForm] = useState(() => draftFromItem(item));
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        setForm(draftFromItem(item));
        setError('');
        setSaving(false);
    }, [open, item]);

    const patch = (changes) => {
        setForm((prev) => ({...prev, ...changes}));
        setError('');
    };

    const submit = async () => {
        const name = form.name.trim();
        if (!name) {
            setError('请输入名称');
            return;
        }
        const codeText = form.code.trim().toLowerCase();
        if (codeText && !CODE_PATTERN.test(codeText)) {
            setError('代码格式如 sh600000 / sz000001 / bj430047（可留空表示待确认）');
            return;
        }
        const entryPrice = numOrNull(form.entryPrice);
        const heavyPrice = numOrNull(form.heavyPrice);
        if (entryPrice != null && heavyPrice != null && heavyPrice >= entryPrice) {
            setError('重仓价应低于入场价');
            return;
        }
        const now = Date.now();
        const id = item?.id || newId();
        const payload = {
            id,
            code: normalizeCode(codeText),
            name,
            tag: form.tag,
            controllingShareholder: form.controllingShareholder,
            actualController: form.actualController,
            entryPrice,
            heavyPrice,
            tp1: numOrNull(form.tp1),
            tp2: numOrNull(form.tp2),
            yearInit: numOrNull(form.yearInit),
            dividendYield: numOrNull(form.dividendYield),
            prevChg: numOrNull(form.prevChg),
            updDate: form.updDate,
            enabled: !!form.enabled,
            createdAt: item?.createdAt || now,
            updatedAt: now,
        };
        setSaving(true);
        setError('');
        try {
            await onSave(normalizeStock(payload, {id}));
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal
            open={open}
            title={item ? '编辑自选股' : '添加自选股'}
            onClose={saving ? undefined : onClose}
            width={640}
            footer={(
                <>
                    <Button color="inherit" onClick={onClose} disabled={saving}>取消</Button>
                    <Button variant="contained" onClick={submit} disabled={saving}>
                        {saving ? '保存中…' : '保存'}
                    </Button>
                </>
            )}
        >
            <div className="stock-form">
                <div className="stock-form-grid">
                    <TextField
                        className="jt-input"
                        label="代码"
                        value={form.code}
                        onChange={(e) => patch({code: e.target.value || ''})}
                        placeholder="sh600000（可留空=待确认）"
                        disabled={saving}
                    />
                    <TextField
                        className="jt-input"
                        label="名称"
                        value={form.name}
                        onChange={(e) => patch({name: e.target.value || ''})}
                        placeholder="股票名称"
                        slotProps={{htmlInput: {maxLength: 80}}}
                        disabled={saving}
                    />
                </div>
                <TextField
                    className="jt-input"
                    label="标签"
                    value={form.tag}
                    onChange={(e) => patch({tag: e.target.value || ''})}
                    placeholder="多个标签用逗号分隔，如：银行, 蓝筹"
                    disabled={saving}
                />
                <div className="stock-form-grid">
                    <TextField
                        className="jt-input stock-textarea"
                        label="控股股东"
                        multiline
                        minRows={2}
                        value={form.controllingShareholder}
                        onChange={(e) => patch({controllingShareholder: e.target.value || ''})}
                        disabled={saving}
                    />
                    <TextField
                        className="jt-input stock-textarea"
                        label="实际控制人"
                        multiline
                        minRows={2}
                        value={form.actualController}
                        onChange={(e) => patch({actualController: e.target.value || ''})}
                        disabled={saving}
                    />
                </div>
                <div className="stock-form-grid three">
                    {[
                        ['entryPrice', '入场价', {step: 0.01, min: 0}],
                        ['heavyPrice', '重仓价', {step: 0.01, min: 0}],
                        ['yearInit', '年初价', {step: 0.01, min: 0}],
                        ['tp1', '止盈 1', {step: 0.01, min: 0}],
                        ['tp2', '止盈 2', {step: 0.01, min: 0}],
                        ['dividendYield', '股息率(%)', {step: 0.01, min: 0, placeholder: '留空自动获取'}],
                        ['prevChg', '昨日涨跌(%)', {step: 0.01}],
                        ['updDate', '更新日期', {placeholder: 'YYYY-MM-DD'}],
                    ].map(([key, label, props]) => (
                        <TextField
                            key={key}
                            className="jt-input"
                            label={label}
                            type={key === 'updDate' ? 'text' : 'number'}
                            value={form[key]}
                            onChange={(e) => patch({[key]: e.target.value || ''})}
                            slotProps={{htmlInput: props}}
                            disabled={saving}
                        />
                    ))}
                </div>
                <List disablePadding className="stock-enable-list">
                    <ListItem
                        disableGutters
                        secondaryAction={(
                            <Switch
                                checked={!!form.enabled}
                                onChange={(e) => patch({enabled: e.target.checked})}
                                disabled={saving}
                                slotProps={{input: {'aria-label': '启用自选股'}}}
                            />
                        )}
                    >
                        <ListItemText
                            primary="启用"
                            secondary="停用后不抓取行情"
                            slotProps={{
                                primary: {sx: {fontSize: 14, fontWeight: 600, color: 'var(--text)'}},
                                secondary: {sx: {fontSize: 12, color: 'var(--muted)'}},
                            }}
                        />
                    </ListItem>
                </List>
                {error ? <div className="form-error" role="alert">{error}</div> : null}
            </div>
        </Modal>
    );
}

export default function StockPage({status}) {
    const [file, setFile] = useState(emptyStockFile());
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [syncWarning, setSyncWarning] = useState('');
    const [message, setMessage] = useState('');
    const [keyword, setKeyword] = useState('');
    const [activeTag, setActiveTag] = useState('');
    const [prices, setPrices] = useState({});
    const [lastUpdate, setLastUpdate] = useState(null);
    const [clock, setClock] = useState(new Date());
    const [quoteNonce, setQuoteNonce] = useState(0);
    const [editor, setEditor] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [actionMenu, setActionMenu] = useState(null);
    const fileRef = useRef(emptyStockFile());

    useAndroidBack(() => {
        if (!actionMenu) return false;
        setActionMenu(null);
        return true;
    }, {enabled: !!actionMenu});

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3600);
        return () => window.clearTimeout(timer);
    }, [message]);

    useEffect(() => {
        const timer = window.setInterval(() => setClock(new Date()), 1000);
        return () => window.clearInterval(timer);
    }, []);

    const cacheWrite = useCallback(async (data) => {
        try {
            await api.cacheSet(STOCKS_CACHE, JSON.stringify(data));
        } catch {
            /* 本机缓存失败不影响主流程 */
        }
    }, []);

    const pushRemote = useCallback(async (data) => {
        try {
            await api.writeText(STOCKS_SIDECAR, JSON.stringify(data));
            setOffline(false);
            setSyncWarning('');
            return true;
        } catch (err) {
            setSyncWarning(`已保存到本机，暂未同步到百度网盘：${errorText(err)}`);
            return false;
        }
    }, []);

    const persist = useCallback(async (next) => {
        const normalized = normalizeStockFile(next);
        normalized.updatedAt = Date.now();
        fileRef.current = normalized;
        setFile(normalized);
        await cacheWrite(normalized);
        const synced = await pushRemote(normalized);
        return {data: normalized, synced};
    }, [cacheWrite, pushRemote]);

    const load = useCallback(async (forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        let cached = null;
        try {
            const rawCache = await api.cacheGet(STOCKS_CACHE);
            if (rawCache) cached = normalizeStockFile(rawCache);
        } catch {
            /* 忽略本机缓存读取失败 */
        }
        if (cached) {
            fileRef.current = cached;
            setFile(cached);
        }
        if (!forceRemote && cached) {
            setOffline(false);
            return;
        }
        setLoading(true);
        try {
            const raw = await readCloudText(STOCKS_SIDECAR, STOCKS_SIDECAR_LEGACY);
            let remote = emptyStockFile();
            if (raw != null && String(raw).trim()) {
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch {
                    throw new Error('网盘鱼池文件格式错误');
                }
                remote = normalizeStockFile(parsed);
            }
            let chosen = remote;
            const cachedTs = Number(cached?.updatedAt || 0);
            const remoteTs = Number(remote?.updatedAt || 0);
            if (cached && cachedTs > remoteTs) {
                chosen = cached;
                try {
                    await api.writeText(STOCKS_SIDECAR, JSON.stringify(chosen));
                    setSyncWarning('');
                } catch (err) {
                    setSyncWarning(`已读取本机较新鱼池数据，暂未同步到百度网盘：${errorText(err)}`);
                }
            } else {
                setSyncWarning('');
            }
            fileRef.current = chosen;
            setFile(chosen);
            setOffline(false);
            await cacheWrite(chosen);
        } catch (err) {
            if (cached) {
                fileRef.current = cached;
                setFile(cached);
                setOffline(true);
                setError(`无法访问百度网盘，已加载本机缓存鱼池：${errorText(err)}`);
            } else {
                fileRef.current = emptyStockFile();
                setFile(emptyStockFile());
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
        }
    }, [status?.authorized, cacheWrite]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            fileRef.current = emptyStockFile();
            setFile(emptyStockFile());
            setEditor(null);
            setConfirm(null);
            setError('');
            setOffline(false);
            setSyncWarning('');
            setPrices({});
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const codes = useMemo(
        () => Array.from(new Set(
            file.items
                .filter((item) => item.enabled !== false && item.code)
                .map((item) => item.code)
        )).sort(),
        [file.items],
    );
    const codesKey = codes.join(',');

    useEffect(() => {
        if (!status?.authorized || !codes.length) {
            setPrices({});
            return undefined;
        }
        let disposed = false;
        let timer = null;
        const loadQuotes = async () => {
            try {
                const rs = await api.stockQuotes(codes);
                if (disposed) return;
                const map = {};
                for (const quote of rs?.quotes || []) {
                    if (!quote?.code) continue;
                    map[quote.code] = quote;
                }
                setPrices(map);
                setLastUpdate(new Date());
            } catch {
                /* 行情失败不打断页面 */
            }
        };
        const schedule = () => {
            if (disposed) return;
            const ms = refreshIntervalMs();
            if (ms == null) return;
            timer = window.setTimeout(async () => {
                await loadQuotes();
                schedule();
            }, ms);
        };
        loadQuotes();
        schedule();
        return () => {
            disposed = true;
            if (timer) window.clearTimeout(timer);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized, codesKey, quoteNonce]);

    const tags = useMemo(() => {
        const counts = {};
        for (const item of file.items) {
            for (const tag of splitTags(item.tag)) counts[tag] = (counts[tag] || 0) + 1;
        }
        return {counts, list: Object.keys(counts).sort((a, b) => a.localeCompare(b, 'zh'))};
    }, [file.items]);

    const visibleItems = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        return file.items
            .filter((item) => {
                if (activeTag && !splitTags(item.tag).includes(activeTag)) return false;
                if (kw) {
                    const hay = `${item.name || ''} ${item.code || ''}`.toLowerCase();
                    if (!hay.includes(kw)) return false;
                }
                return true;
            })
            .sort((a, b) => {
                if ((a.enabled !== false) !== (b.enabled !== false)) return a.enabled === false ? 1 : -1;
                return (a.name || '').localeCompare(b.name || '', 'zh') || (a.code || '').localeCompare(b.code || '');
            });
    }, [file.items, keyword, activeTag]);

    const saveStock = async (item) => {
        const current = fileRef.current;
        const existing = current.items.find((row) => row.id === item.id);
        const items = existing
            ? current.items.map((row) => (row.id === item.id ? item : row))
            : [...current.items, item];
        const {synced} = await persist({...current, items});
        setEditor(null);
        setMessage(synced
            ? (existing ? '已保存修改' : '已添加自选股')
            : '已保存到本机（待联网同步）');
    };

    const deleteStock = async (item) => {
        const items = fileRef.current.items.filter((row) => row.id !== item.id);
        const {synced} = await persist({...fileRef.current, items});
        setConfirm(null);
        setMessage(synced ? '已删除自选股' : '已在本机删除（待联网同步）');
    };

    const refresh = () => {
        load(true);
        setQuoteNonce((n) => n + 1);
    };

    const exportCsv = () => {
        const csv = '\uFEFF' + buildStockCsv(visibleItems, prices);
        const blob = new Blob([csv], {type: 'text/csv;charset=utf-8'});
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        const today = new Date();
        link.href = url;
        link.download = `鱼池-${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}.csv`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    const priceOf = (item) => (item?.code ? prices[item.code] || null : null);

    const renderSignal = (item) => {
        const pd = priceOf(item);
        const rank = getSignalRank(item, item.code ? pd?.price : null);
        if (rank == null) return <span className="stock-nodata">—</span>;
        return (
            <Chip
                size="small"
                color={SIGNAL_COLORS[rank] || 'default'}
                label={SIGNAL_CFG[rank].label}
                className="stock-signal"
            />
        );
    };

    const renderPrice = (item) => {
        if (!item.code) return <Chip size="small" label="代码待确认" className="stock-status-chip"/>;
        const pd = priceOf(item);
        const price = pd?.price;
        if (price == null || price === 0) return <span className="stock-nodata">加载中…</span>;
        const cls = pd?.prevClose != null && price > pd.prevClose
            ? 'up'
            : (pd?.prevClose != null && price < pd.prevClose ? 'down' : 'neutral');
        let today = <span className="stock-nodata">—</span>;
        if (pd?.preOpen) today = <span className="stock-nodata">未开盘</span>;
        else if (pd?.changePct != null && Number.isFinite(Number(pd.changePct))) {
            const pct = Number(pd.changePct);
            const chgCls = pct > 0 ? 'up' : (pct < 0 ? 'down' : 'neutral');
            today = <span className={chgCls}>{pct > 0 ? '+' : ''}{pct.toFixed(2)}%</span>;
        }
        return (
            <span className="stock-price">
                <b className={cls}>{Number(price).toFixed(2)}</b>
                <small>{today}</small>
            </span>
        );
    };

    const renderDiff = (item, refValue) => {
        if (refValue == null) return <span className="stock-nodata">—</span>;
        const price = priceOf(item)?.price;
        if (!item.code) return <span className="stock-nodata">—</span>;
        if (price == null || price <= 0) return <span className="stock-nodata">…</span>;
        const pct = diffPct(price, refValue);
        if (pct == null) return <span className="stock-nodata">—</span>;
        const cls = pct > 0 ? 'up' : (pct < 0 ? 'down' : 'neutral');
        return <small className={cls}>{pct > 0 ? '+' : ''}{pct.toFixed(2)}%</small>;
    };

    const dividendOf = (item) => {
        if (item.dividendYield != null) return item.dividendYield;
        return priceOf(item)?.dividendYield ?? null;
    };

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>鱼池</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                </div>
            </div>
        );
    }

    const clockText = `${pad(clock.getHours())}:${pad(clock.getMinutes())}:${pad(clock.getSeconds())}`;
    const updateText = lastUpdate
        ? `${pad(lastUpdate.getHours())}:${pad(lastUpdate.getMinutes())}:${pad(lastUpdate.getSeconds())}`
        : '—';
    const marketOpen = isMarketOpen(clock);
    const actionItem = actionMenu
        ? (file.items.find((row) => row.id === actionMenu.id) || null)
        : null;

    return (
        <div className="page-pad stock-page">
            <div className="page-header stock-header">
                <div className="stock-header-main">
                    <div>
                        <h2>鱼池</h2>
                        <p className="muted stock-header-desc">
                            自选股与持仓记录保存在百度网盘 <code>{STOCKS_SIDECAR}</code>，行情实时获取，仅供个人记录参考。
                        </p>
                    </div>
                </div>
                <div className="stock-header-actions">
                    <Button variant="outlined" size="small" onClick={refresh} disabled={loading}>
                        {loading ? '刷新中…' : '刷新'}
                    </Button>
                    <Button variant="outlined" size="small" onClick={exportCsv} disabled={!visibleItems.length}>导出</Button>
                    <Button variant="contained" size="small" onClick={() => setEditor({item: null})}>添加</Button>
                </div>
            </div>

            <div className="stock-toolbar">
                <TextField
                    className="jt-input stock-search"
                    type="search"
                    value={keyword}
                    onChange={(event) => setKeyword(event.target.value || '')}
                    placeholder="搜索名称或代码"
                    slotProps={{htmlInput: {'aria-label': '搜索名称或代码'}}}
                />
                <div className="stock-tag-filter">
                    <Chip
                        clickable
                        variant={activeTag ? 'outlined' : 'filled'}
                        color={activeTag ? 'default' : 'primary'}
                        size="small"
                        label={<>全部<span className="stock-chip-count">{file.items.length}</span></>}
                        className="stock-tag-chip"
                        role="button"
                        tabIndex={0}
                        aria-pressed={!activeTag}
                        onClick={() => setActiveTag('')}
                        onKeyDown={triggerOnKey(() => setActiveTag(''))}
                    />
                    {tags.list.map((tag) => {
                        const active = activeTag === tag;
                        const toggle = () => setActiveTag(active ? '' : tag);
                        return (
                            <Chip
                                key={tag}
                                clickable
                                variant={active ? 'filled' : 'outlined'}
                                color={active ? 'primary' : 'default'}
                                size="small"
                                label={<>{tag}<span className="stock-chip-count">{tags.counts[tag] || 0}</span></>}
                                className="stock-tag-chip"
                                role="button"
                                tabIndex={0}
                                aria-pressed={active}
                                onClick={toggle}
                                onKeyDown={triggerOnKey(toggle)}
                            />
                        );
                    })}
                </div>
            </div>

            <div className="stock-meta muted small">
                <span>共 <b>{visibleItems.length}</b> / {file.items.length} 支</span>
                <span>时间 <b>{clockText}</b></span>
                <span>行情 <b>{updateText}</b>{marketOpen ? '（交易时段自动刷新）' : ''}</span>
            </div>

            {offline ? <div className="banner warn" role="status">离线缓存模式：鱼池数据来自本机缓存，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {syncWarning ? <div className="banner warn" role="status">{syncWarning}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}

            {loading && file.items.length === 0 ? (
                <div className="list-state list-state-card">
                    <CircularProgress size={26} aria-label="正在加载鱼池"/>
                    <span>正在加载鱼池…</span>
                </div>
            ) : visibleItems.length === 0 ? (
                <div className="list-state list-state-card">
                    <TrendingUpIcon className="list-state-icon" aria-hidden="true"/>
                    <div className="list-state-title">{file.items.length ? '没有符合条件的自选股' : '还没有自选股'}</div>
                    <div className="muted small">
                        {file.items.length ? '更换搜索关键词或清空标签筛选' : '添加股票后可在交易时段查看实时行情与信号'}
                    </div>
                    {file.items.length ? (
                        <Button variant="outlined" size="small" onClick={() => { setKeyword(''); setActiveTag(''); }}>清空筛选</Button>
                    ) : (
                        <Button variant="contained" size="small" onClick={() => setEditor({item: null})}>添加自选股</Button>
                    )}
                </div>
            ) : (
                <>
                    <Card variant="outlined" className="stock-table-wrap jt-stock-card">
                        <table className="stock-table">
                            <thead>
                            <tr>
                                <th className="col-name">名称</th>
                                <th className="col-code">代码</th>
                                <th className="col-signal">信号</th>
                                <th className="col-tags">标签</th>
                                <th className="num col-price">现价</th>
                                <th className="num">入场</th>
                                <th className="num">重仓</th>
                                <th className="num">止盈 1</th>
                                <th className="num">止盈 2</th>
                                <th className="num">年初</th>
                                <th className="num">股息率</th>
                                <th className="num">市盈率</th>
                                <th className="num">市净率</th>
                                <th className="col-shareholder">控股股东</th>
                                <th className="col-controller">实控人</th>
                                <th className="num">昨日</th>
                                <th className="col-updated">更新</th>
                                <th className="col-actions">操作</th>
                            </tr>
                            </thead>
                            <tbody>
                            {visibleItems.map((item) => {
                                const pd = priceOf(item);
                                const div = dividendOf(item);
                                const disabled = item.enabled === false;
                                return (
                                    <tr key={item.id} className={disabled ? 'is-disabled' : ''}>
                                        <td className="col-name">
                                            <div className="stock-name">{item.name || '—'}</div>
                                            {disabled ? <Chip size="small" label="停用" className="stock-status-chip"/> : null}
                                        </td>
                                        <td className="mono col-code">
                                            {item.code
                                                ? item.code.replace(/^(sh|sz|bj)/i, '')
                                                : <Chip size="small" color="warning" label="待确认" className="stock-status-chip"/>}
                                        </td>
                                        <td className="col-signal">{renderSignal(item)}</td>
                                        <td className="col-tags">
                                            <div className="stock-tags">
                                                {splitTags(item.tag).map((tag) => (
                                                    <Chip
                                                        key={tag}
                                                        clickable
                                                        variant={activeTag === tag ? 'filled' : 'outlined'}
                                                        color={activeTag === tag ? 'primary' : 'default'}
                                                        size="small"
                                                        label={tag}
                                                        className="stock-tag-chip is-small"
                                                        role="button"
                                                        tabIndex={0}
                                                        onClick={() => setActiveTag(tag)}
                                                        onKeyDown={triggerOnKey(() => setActiveTag(tag))}
                                                    />
                                                ))}
                                            </div>
                                        </td>
                                        <td className="num col-price">{renderPrice(item)}</td>
                                        <td className="num">{fmtNum(item.entryPrice) || '—'}{renderDiff(item, item.entryPrice)}</td>
                                        <td className="num">{fmtNum(item.heavyPrice) || '—'}{renderDiff(item, item.heavyPrice)}</td>
                                        <td className="num tp">{fmtNum(item.tp1) || '—'}{item.tp1 && pd?.price >= item.tp1 ? ' ✓' : ''}</td>
                                        <td className="num tp">{fmtNum(item.tp2) || '—'}{item.tp2 && pd?.price >= item.tp2 ? ' ✓' : ''}</td>
                                        <td className="num">{fmtNum(item.yearInit) || '—'}</td>
                                        <td className="num">{div != null ? `${fmtNum(div)}%` : '—'}</td>
                                        <td className="num">{fmtNum(pd?.pe) || '—'}</td>
                                        <td className="num">{fmtNum(pd?.pb) || '—'}</td>
                                        <td className="text-cell col-shareholder">{item.controllingShareholder || '—'}</td>
                                        <td className="text-cell col-controller">{item.actualController || '—'}</td>
                                        <td className={`num ${item.prevChg > 0 ? 'up' : (item.prevChg < 0 ? 'down' : '')}`}>
                                            {item.prevChg != null ? `${item.prevChg > 0 ? '+' : ''}${Number(item.prevChg).toFixed(2)}%` : '—'}
                                        </td>
                                        <td className="small-cell col-updated">{item.updDate || '—'}</td>
                                        <td className="col-actions">
                                            <div className="stock-row-actions">
                                                <IconButton
                                                    size="small"
                                                    color="inherit"
                                                    className="jt-more-btn"
                                                    aria-label={`${item.name || item.code || '自选股'} 的更多操作`}
                                                    onClick={(event) => {
                                                        const id = item.id;
                                                        setActionMenu((prev) => (prev?.id === id
                                                            ? null
                                                            : {id, anchorEl: event.currentTarget}));
                                                    }}
                                                >
                                                    <MoreHorizIcon/>
                                                </IconButton>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                            </tbody>
                        </table>
                    </Card>
                    <div className="stock-cards">
                        {visibleItems.map((item) => {
                            const pd = priceOf(item);
                            const div = dividendOf(item);
                            return (
                                <Card
                                    key={item.id}
                                    variant="outlined"
                                    className={`stock-card jt-stock-card${item.enabled === false ? ' is-disabled' : ''}`}
                                >
                                    <div className="stock-card-head">
                                        <div>
                                            <div className="stock-name">{item.name || '—'}</div>
                                            <div className="muted small mono">
                                                {item.code || '代码待确认'}{item.enabled === false ? ' · 停用' : ''}
                                            </div>
                                        </div>
                                        <div className="stock-card-price">{renderPrice(item)}</div>
                                    </div>
                                    <div className="stock-card-tags">
                                        {renderSignal(item)}
                                        {splitTags(item.tag).map((tag) => (
                                            <Chip
                                                key={tag}
                                                clickable
                                                variant={activeTag === tag ? 'filled' : 'outlined'}
                                                color={activeTag === tag ? 'primary' : 'default'}
                                                size="small"
                                                label={tag}
                                                className="stock-tag-chip is-small"
                                                role="button"
                                                tabIndex={0}
                                                onClick={() => setActiveTag(tag)}
                                                onKeyDown={triggerOnKey(() => setActiveTag(tag))}
                                            />
                                        ))}
                                    </div>
                                    <div className="stock-card-grid">
                                        <div><span>入场</span><b>{fmtNum(item.entryPrice) || '—'}</b>{renderDiff(item, item.entryPrice)}</div>
                                        <div><span>重仓</span><b>{fmtNum(item.heavyPrice) || '—'}</b>{renderDiff(item, item.heavyPrice)}</div>
                                        <div><span>止盈 1</span><b>{fmtNum(item.tp1) || '—'}</b></div>
                                        <div><span>止盈 2</span><b>{fmtNum(item.tp2) || '—'}</b></div>
                                        <div><span>年初</span><b>{fmtNum(item.yearInit) || '—'}</b></div>
                                        <div><span>股息率</span><b>{div != null ? `${fmtNum(div)}%` : '—'}</b></div>
                                        <div><span>市盈率</span><b>{fmtNum(pd?.pe) || '—'}</b></div>
                                        <div><span>市净率</span><b>{fmtNum(pd?.pb) || '—'}</b></div>
                                        <div><span>昨日</span><b>{item.prevChg != null ? `${item.prevChg > 0 ? '+' : ''}${Number(item.prevChg).toFixed(2)}%` : '—'}</b></div>
                                        <div><span>更新</span><b>{item.updDate || '—'}</b></div>
                                    </div>
                                    {item.controllingShareholder ? (
                                        <div className="stock-card-text"><span>控股股东</span>{item.controllingShareholder}</div>
                                    ) : null}
                                    {item.actualController ? (
                                        <div className="stock-card-text"><span>实控人</span>{item.actualController}</div>
                                    ) : null}
                                    <div className="stock-card-actions">
                                        <IconButton
                                            size="small"
                                            color="inherit"
                                            className="jt-more-btn"
                                            aria-label={`${item.name || item.code || '自选股'} 的更多操作`}
                                            onClick={(event) => {
                                                const id = item.id;
                                                setActionMenu((prev) => (prev?.id === id
                                                    ? null
                                                    : {id, anchorEl: event.currentTarget}));
                                            }}
                                        >
                                            <MoreHorizIcon/>
                                        </IconButton>
                                    </div>
                                </Card>
                            );
                        })}
                    </div>
                </>
            )}

            <Menu
                anchorEl={actionMenu?.anchorEl || null}
                open={!!actionItem}
                onClose={() => setActionMenu(null)}
            >
                {actionItem ? (
                    <MenuItem disabled dense>{actionItem.name || actionItem.code || '自选股'}</MenuItem>
                ) : null}
                <MenuItem
                    onClick={() => {
                        const item = actionItem;
                        setActionMenu(null);
                        if (item) setEditor({item});
                    }}
                >
                    编辑
                </MenuItem>
                <MenuItem
                    sx={{color: 'error.main'}}
                    onClick={() => {
                        const item = actionItem;
                        setActionMenu(null);
                        if (item) setConfirm({item});
                    }}
                >
                    删除
                </MenuItem>
                <Divider/>
                <MenuItem onClick={() => setActionMenu(null)}>取消</MenuItem>
            </Menu>

            <div className="stock-footer muted small">
                交易时段（09:15–11:30 / 13:00–15:00）自动刷新行情，非交易时段显示收盘价。本页面仅供个人持仓记录参考，不构成任何投资建议。
            </div>

            <StockEditorModal
                open={!!editor}
                item={editor?.item || null}
                existingTags={tags.list}
                onClose={() => setEditor(null)}
                onSave={saveStock}
            />

            <ConfirmModal
                open={!!confirm}
                title="删除自选股"
                message={confirm ? `确定删除「${confirm.item.name || ''}${confirm.item.code ? `（${confirm.item.code}）` : ''}」？` : ''}
                confirmText="删除"
                danger
                onCancel={() => setConfirm(null)}
                onConfirm={() => confirm && deleteStock(confirm.item)}
            />
        </div>
    );
}
