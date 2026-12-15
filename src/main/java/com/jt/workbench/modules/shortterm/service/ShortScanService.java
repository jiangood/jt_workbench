package com.jt.workbench.modules.shortterm.service;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.jt.workbench.modules.shortterm.entity.ShortTrade;
import com.jt.workbench.modules.shortterm.entity.ShortKlineCache;
import com.jt.workbench.modules.shortterm.repo.ShortKlineCacheRepository;
import com.jt.workbench.modules.shortterm.repo.ShortTradeRepository;
import jakarta.annotation.PreDestroy;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.util.Base64;

/**
 * 收盘后自动扫描：按 2026-12-09 星主「短线形态」主题及评论（江南化工案例）实现。
 *
 * <p>形态：30 个交易日短期盘整（箱体≤19.3%、趋势≤8%）→ 放量首板涨停并突破平台 →
 * 2~7 个交易日内回踩起涨点（涨停前收盘价）买入（回踩前低点已接近起涨点、回踩期间均量≥涨停日62.5%、
 * 回踩日开盘离止损位≥1.92%）→ 目标 +25%（对应三四根阳线冲高）或最长持有 10 个交易日 →
 * 跌破涨停前一根 K 线最低点止损。信号日辅以前 60 日涨幅、MA20 乖离、上证当日/20 日表现过滤；
 * 资金按 4 等份滚动回测，扣除单笔 0.12% 交易成本。</p>
 */
@Slf4j
@Service
public class ShortScanService {

    private static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final String MARKET_URL = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            + "Market_Center.getHQNodeData?page=%d&num=100&sort=changepercent&asc=0&node=hs_a&symbol=&_s_r_a=page";
    private static final String KLINE_URL = "https://quotes.sina.cn/cn/api/json_v2.php/"
            + "CN_MarketDataService.getKLineData?symbol=%s&scale=240&ma=no&datalen=%d";
    private static final String ZT_POOL_URL = "https://push2ex.eastmoney.com/getTopicZTPool?"
            + "ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=%d&pagesize=200&sort=fbt%%3Aasc&date=%s";

    /** 盘整观察窗口：信号日前 30 个交易日（对应最新主题“短期盘整”）。 */
    private static final int CONSOLIDATION_DAYS = 30;
    /** 箱体振幅上限：（区间最高 − 最低）÷ 最低；最终按 round1 后 ≤19.3% 过滤。 */
    private static final double BOX_MAX = 0.20;
    private static final double BOX_FILTER_MAX_PCT = 19.3;
    /** 箱体趋势上限：30 日收盘价线性回归斜率归一化后的绝对值。 */
    private static final double TREND_MAX = 8.0;
    /** 放量倍数：涨停日成交量 / 前 5 日均量。 */
    private static final double VOLUME_RATIO = 1.5;
    /** 信号日过滤：前 60 日涨幅上限（%）。 */
    private static final double PRIOR60_MAX = 18.9751;
    /** 信号日过滤：前收盘相对 MA20 乖离上限（%）。 */
    private static final double BIAS20_MAX = 8.2914;
    /** 信号日过滤：信号日上证指数涨跌幅下限（%）。 */
    private static final double S_IDX_RET1_MIN = -0.5418;
    /** 信号日过滤：信号日前 20 日上证指数涨幅下限（%）。 */
    private static final double S_IDX_RET20_MIN = -4.673;
    /** 入场过滤：回踩前数日最低价相对起涨点的最大上浮（%）。 */
    private static final double MID_MIN_LOW_MAX = 4.6386;
    /** 入场过滤：回踩期间均量 / 涨停日成交量下限（%）。 */
    private static final double MID_VOL_AVG_MIN = 62.5325;
    /** 入场过滤：回踩日开盘相对止损位的最小涨幅（%）。 */
    private static final double ENTRY_OPEN_VS_STOP_MIN = 1.9157;
    /** 入场过滤：买入价相对止损位的最小空间（%）。 */
    private static final double RISK_PCT_MIN = 0.2639;
    /** 行情请求间隔（毫秒），仅用于避免触发数据源限频。 */
    private static final long REQUEST_PAUSE_MS = 120;
    /** 回测入场窗口：信号后 N 个交易日内回踩起涨点视为触发。 */
    private static final int ENTRY_WINDOW = 7;
    /** 目标涨幅与最长持有交易日（对应“三四根阳线之后卖掉”）。 */
    private static final double TARGET_PCT = 25.0;
    private static final int MAX_HOLD_DAYS = 10;
    /** 回测组合交易成本（佣金+印花税等，单边合计）。 */
    private static final double TRADE_FEE = 0.0012;

    /** 形态判定参数（保留结构便于后续实验，当前统一使用 12-09 作者版）。 */
    private record Rule(double boxMax, double trendMax, double posMax, double volumeMin, boolean sellYang3) {
    }

    private static final Rule RULE_DEFAULT = new Rule(BOX_MAX, TREND_MAX, 1.0, VOLUME_RATIO, false);

    @Autowired
    private ShortTradeRepository repository;

    @Autowired
    private ShortKlineCacheRepository klineCacheRepository;

    @Value("${short.kline-cache-hours:12}")
    private long klineCacheHours;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private ShortQuoteService quoteService;

    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(8))
            .build();
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "short-scan");
        t.setDaemon(true);
        return t;
    });
    private final AtomicBoolean running = new AtomicBoolean(false);

    private volatile ScanState state = ScanState.idle();
    private volatile BacktestState backtestState = BacktestState.idle();
    private volatile FullBacktestState fullBacktestState = FullBacktestState.idle();

    public record ScanState(boolean running, String startedAt, String finishedAt,
                            int limitUp, int matched, int added, String message) {
        static ScanState idle() {
            return new ScanState(false, null, null, 0, 0, 0, "尚未扫描");
        }
    }

    public record TradeRow(String signalDate, String code, String name, double limitPrice,
                           double startPrice, double prevLow, double volumeRatio,
                           String entryDate, Double entryPrice,
                           String exitDate, Double exitPrice, String exitReason, Double returnPct, Integer holdDays) {
    }

    public record BacktestSummary(String from, String to, int days, int signals, int entries,
                                  double entryRate, int wins, double winRate, double avgReturn,
                                  int stops, double profitFactor, double avgHoldDays, double annualReturn) {
    }

    public record BacktestState(boolean running, String startedAt, String finishedAt, int progress,
                                int total, String message, BacktestSummary summary, List<TradeRow> trades) {
        static BacktestState idle() {
            return new BacktestState(false, null, null, 0, 0, "尚未回测", null, List.of());
        }
    }

    public record FullBacktestState(boolean running, String startedAt, String finishedAt, int processed,
                                    int total, int failed, String message, BacktestSummary summary,
                                    List<TradeRow> trades) {
        static FullBacktestState idle() {
            return new FullBacktestState(false, null, null, 0, 0, 0, "尚未回测", null, List.of());
        }
    }

    private record Symbol(String symbol, String name, double floatShares) {
    }

    public ScanState status() {
        return state;
    }

    /** 触发一次扫描；已在运行时直接返回当前状态。 */
    public ScanState startAsync() {
        if (!running.compareAndSet(false, true)) return state;
        state = new ScanState(true, now(), null, 0, 0, 0, "扫描中…");
        executor.submit(this::executeScan);
        return state;
    }

    /** 同步执行一次扫描（定时任务使用），最多占用一个 Quartz 线程。 */
    public ScanState runNow() {
        if (!running.compareAndSet(false, true)) return state;
        state = new ScanState(true, now(), null, 0, 0, 0, "扫描中…");
        executeScan();
        return state;
    }

    private void executeScan() {
        try {
            doScan();
        } catch (Exception e) {
            log.warn("短线形态扫描失败", e);
            state = new ScanState(false, state.startedAt(), now(), state.limitUp(), state.matched(), state.added(),
                    "扫描失败：" + friendly(e));
        } finally {
            running.set(false);
        }
    }

    /** 倒查结果：某日入选形态的候选与后续走势。 */
    public record LookupRow(String code, String name, String signalDate, double limitPrice,
                            double startPrice, double prevLow, double volumeRatio,
                            double box40, double trend40, double bias60,
                            boolean touchedStart, Double maxGainPct, boolean stopped,
                            String entryDate, Double entryPrice, String exitDate, Double exitPrice,
                            String exitReason, Double returnPct, Integer holdDays) {
    }

    /**
     * 倒查指定日期的首板形态：用东方财富涨停池取当日首板，再用日 K 复核同一套条件，
     * 并统计之后 10 个交易日内是否回踩起涨点、最大涨幅、是否跌破止损。
     */
    public List<LookupRow> lookup(LocalDate date) throws Exception {
        Map<String, Symbol> meta = marketMeta();
        List<PoolRow> pool = fetchZtPool(date);
        List<LookupRow> out = new ArrayList<>();
        for (PoolRow p : pool) {
            if (p.lbc() != 1) continue;
            if (p.name() != null && p.name().toUpperCase(Locale.ROOT).contains("ST")) continue;
            List<Bar> bars = fetchBars(p.symbol(), 260);
            int idx = indexOfDay(bars, date.toString());
            if (idx < CONSOLIDATION_DAYS + 6) {
                pause();
                continue;
            }
            Symbol info = meta.get(p.symbol());
            double floatShares = info != null ? info.floatShares() : 0;
            LookupRow row = toLookupRow(p.symbol(), p.name(), floatShares, bars, idx, date);
            pause();
            if (row != null) out.add(row);
        }
        return out;
    }

    /** 按个股倒查：指定代码与日期，复核形态并给出随后走势（不依赖涨停池）。 */
    public LookupRow lookupStock(String code, LocalDate date) throws Exception {
        String symbol = normalizeSymbol(code);
        if (symbol == null) throw new IllegalArgumentException("代码格式应为 sh600000 / sz000001 / bj430047");
        List<Bar> bars = fetchBars(symbol, 260);
        int idx = indexOfDay(bars, date.toString());
        if (idx < 0) throw new IllegalArgumentException("该日期没有交易数据（停牌或非交易日）");
        if (idx < CONSOLIDATION_DAYS + 6) throw new IllegalArgumentException("该日期之前的历史数据不足，无法判断盘整");
        String displayName = null;
        List<Map<String, Object>> quotes = quoteService.quotes(List.of(symbol));
        if (!quotes.isEmpty() && quotes.get(0).get("name") != null) {
            displayName = String.valueOf(quotes.get(0).get("name"));
        }
        Symbol info = marketMeta().get(symbol);
        double floatShares = info != null ? info.floatShares() : 0;
        return toLookupRow(symbol, displayName, floatShares, bars, idx, date);
    }

    private volatile long calendarCachedAt = 0;
    private volatile List<String> calendarCache = List.of();

    /** 最近交易日的日期列表（以上证指数日 K 为准），用于按交易日计算回调天数。 */
    public List<String> tradingDays(int days) {
        long now = System.currentTimeMillis();
        List<String> cached = calendarCache;
        if (!cached.isEmpty() && now - calendarCachedAt < 3_600_000L) {
            return tail(cached, days);
        }
        try {
            List<Bar> index = fetchBars("sh000001", 120);
            List<String> list = new ArrayList<>();
            for (Bar b : index) list.add(b.day());
            if (!list.isEmpty()) {
                calendarCache = list;
                calendarCachedAt = now;
                return tail(list, days);
            }
        } catch (Exception e) {
            log.warn("获取交易日历失败：{}", e.getMessage());
        }
        return tail(cached, days);
    }

    private static List<String> tail(List<String> list, int days) {
        if (list.isEmpty()) return List.of();
        int from = Math.max(0, list.size() - Math.max(1, days));
        return new ArrayList<>(list.subList(from, list.size()));
    }

    private final Map<String, CachedSeries> seriesCache = new java.util.concurrent.ConcurrentHashMap<>();

    private record CachedSeries(long at, List<Map<String, Object>> bars) {
    }

    /** 批量迷你走势：每只股票最近 N 个交易日的收盘价，5 分钟内复用缓存。 */
    public Map<String, Object> klineBatch(List<String> codes, int days) {
        int want = Math.max(10, Math.min(days, 60));
        Map<String, Object> out = new java.util.LinkedHashMap<>();
        if (codes == null) return out;
        long now = System.currentTimeMillis();
        for (String raw : codes) {
            String symbol = normalizeSymbol(raw);
            if (symbol == null) continue;
            CachedSeries cached = seriesCache.get(symbol);
            if (cached == null || now - cached.at() > 300_000L) {
                try {
                    // 多取 40 根给 MA40 预热，再截取最近 60 个点缓存
                    List<Bar> all = fetchBars(symbol, 100);
                    if (all.size() < 45) {
                        pause();
                        continue;
                    }
                    List<Map<String, Object>> points = new ArrayList<>();
                    for (int i = 0; i < all.size(); i++) {
                        if (all.size() - i > 60) continue;
                        Map<String, Object> p = new java.util.LinkedHashMap<>();
                        p.put("day", all.get(i).day());
                        p.put("close", all.get(i).close());
                        p.put("ma40", i >= 39 ? round2(ma(all, i, 40)) : null);
                        points.add(p);
                    }
                    cached = new CachedSeries(now, points);
                    seriesCache.put(symbol, cached);
                    pause();
                } catch (Exception e) {
                    continue;
                }
            }
            List<?> points = cached.bars();
            int from = Math.max(0, points.size() - want);
            out.put(symbol, points.subList(from, points.size()));
        }
        return out;
    }

    /** K 线数据：最近 N 个交易日（多取 60 根用于 MA60 预热），附带 MA40/MA60。 */
    public Map<String, Object> kline(String code, int days) throws Exception {
        String symbol = normalizeSymbol(code);
        if (symbol == null) throw new IllegalArgumentException("代码格式应为 sh600000 / sz000001 / bj430047");
        int want = Math.max(20, Math.min(days, 300));
        List<Bar> all = fetchBars(symbol, Math.min(want + 60, 500));
        if (all.isEmpty()) throw new IllegalArgumentException("没有取到行情数据");

        int from = Math.max(0, all.size() - want);
        List<Map<String, Object>> bars = new ArrayList<>();
        List<Double> ma40 = new ArrayList<>();
        List<Double> ma60 = new ArrayList<>();
        for (int i = from; i < all.size(); i++) {
            Bar b = all.get(i);
            Map<String, Object> item = new java.util.LinkedHashMap<>();
            item.put("day", b.day());
            item.put("open", b.open());
            item.put("high", b.high());
            item.put("low", b.low());
            item.put("close", b.close());
            item.put("volume", b.volume());
            bars.add(item);
            ma40.add(i >= 39 ? round2(ma(all, i, 40)) : null);
            ma60.add(i >= 59 ? round2(ma(all, i, 60)) : null);
        }
        String name = symbol;
        List<Map<String, Object>> quotes = quoteService.quotes(List.of(symbol));
        if (!quotes.isEmpty() && quotes.get(0).get("name") != null) {
            name = String.valueOf(quotes.get(0).get("name"));
        }
        Map<String, Object> out = new java.util.LinkedHashMap<>();
        out.put("code", symbol);
        out.put("name", name);
        out.put("bars", bars);
        out.put("ma40", ma40);
        out.put("ma60", ma60);
        return out;
    }

    /**
     * 过期清理：观察中的信号若 7 个交易日内没有回踩到起涨点，标记为已放弃。
     *
     * <p>星主原话是「迅速回调，一般 3、5、7 天」；窗口走完还没回踩，说明不符合形态，不应继续占着观察池，
     * 否则几周后价格回落还会被误判成买点。</p>
     */
    public int expireStale() {
        int changed = 0;
        for (ShortTrade t : repository.findAll()) {
            if (!ShortTrade.STATUS_WATCHING.equals(t.getStatus())) continue;
            if (t.getCode() == null || t.getSignalDate() == null || t.getStartPrice() == null) continue;
            try {
                List<Bar> bars = fetchBars(t.getCode(), 300);
                int idx = indexOfDay(bars, t.getSignalDate());
                if (idx < 1) {
                    pause();
                    continue;
                }
                // 规则变更后重筛：按现行条件复核信号当天的形态
                Row row = new Row(t.getCode(), t.getName(), bars.get(idx).close(), bars.get(idx - 1).close(),
                        floatSharesOf(t.getCode()));
                Candidate c = evaluate(row, bars.subList(0, idx + 1), LocalDate.parse(t.getSignalDate()));
                if (c == null) {
                    t.setStatus(ShortTrade.STATUS_DROPPED);
                    String note = t.getNote() == null ? "" : t.getNote();
                    if (!note.contains("不再符合现行规则")) {
                        t.setNote((note.isBlank() ? "" : note + "；") + "按现行规则不再符合，已放弃");
                    }
                    repository.save(t);
                    changed++;
                    pause();
                    continue;
                }

                // 回调窗口还没走完的，先保留，等窗口结束再判断是否过期
                if (idx + ENTRY_WINDOW >= bars.size()) {
                    pause();
                    continue;
                }

                boolean touched = false;
                for (int i = idx + 1; i <= idx + ENTRY_WINDOW; i++) {
                    if (bars.get(i).low() <= t.getStartPrice()) {
                        touched = true;
                        break;
                    }
                }
                pause();
                if (touched) continue;
                t.setStatus(ShortTrade.STATUS_DROPPED);
                String note = t.getNote() == null ? "" : t.getNote();
                if (!note.contains("超时未回踩")) {
                    t.setNote((note.isBlank() ? "" : note + "；") + "7 个交易日内未回踩起涨点，已过期");
                }
                repository.save(t);
                changed++;
            } catch (Exception e) {
                log.warn("过期清理失败 {}：{}", t.getCode(), e.getMessage());
            }
        }
        return changed;
    }

    public FullBacktestState fullBacktestStatus() {
        return fullBacktestState;
    }

    /** 全市场回测：遍历全部 A 股日 K，适合跨月/跨年区间（比涨停池回测慢得多）。 */
    public FullBacktestState startFullBacktest(LocalDate from, LocalDate to, int limit, List<String> codes, boolean strict, String variant) {
        if (!running.compareAndSet(false, true)) return fullBacktestState;
        fullBacktestState = new FullBacktestState(true, now(), null, 0, 0, 0, "回测中…", null, List.of());
        executor.submit(() -> {
            try {
                doFullBacktest(from, to, limit, codes, RULE_DEFAULT);
            } catch (Exception e) {
                log.warn("全市场回测失败", e);
                fullBacktestState = new FullBacktestState(false, fullBacktestState.startedAt(), now(),
                        fullBacktestState.processed(), fullBacktestState.total(), fullBacktestState.failed(),
                        "回测失败：" + friendly(e), null, List.of());
            } finally {
                running.set(false);
            }
        });
        return fullBacktestState;
    }

    private void doFullBacktest(LocalDate from, LocalDate to, int limit, List<String> codes, Rule rule) throws Exception {
        List<Symbol> symbols;
        if (codes != null && !codes.isEmpty()) {
            Map<String, Symbol> meta = marketMeta();
            symbols = new ArrayList<>();
            for (String raw : codes) {
                String symbol = normalizeSymbol(raw);
                if (symbol != null) {
                    Symbol info = meta.get(symbol);
                    symbols.add(new Symbol(symbol, info != null ? info.name() : symbol,
                            info != null ? info.floatShares() : 0));
                }
            }
        } else {
            symbols = fetchAllSymbols();
            if (limit > 0 && symbols.size() > limit) symbols = symbols.subList(0, limit);
        }
        int total = symbols.size();
        fullBacktestState = new FullBacktestState(true, fullBacktestState.startedAt(), null, 0, total, 0,
                "回测中…", null, List.of());

        List<TradeRow> all = java.util.Collections.synchronizedList(new ArrayList<>());
        java.util.concurrent.atomic.AtomicInteger done = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger failed = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(4);
        List<java.util.concurrent.Future<?>> futures = new ArrayList<>();
        for (Symbol symbol : symbols) {
            futures.add(pool.submit(() -> {
                try {
                    List<Bar> bars = fetchBarsRange(symbol.symbol(), from.minusDays(120), to);
                    if (bars.isEmpty()) failed.incrementAndGet();
                    else all.addAll(scanSymbol(symbol, bars, from, to, rule));
                } catch (Exception ignored) {
                    // 单只失败跳过
                } finally {
                    int n = done.incrementAndGet();
                    if (n % 100 == 0 || n == total) {
                        fullBacktestState = new FullBacktestState(true, fullBacktestState.startedAt(), null,
                                n, total, failed.get(), "回测中…", null, List.of());
                    }
                }
            }));
        }
        pool.shutdown();
        pool.awaitTermination(2, java.util.concurrent.TimeUnit.HOURS);
        for (var f : futures) f.get();

        int days = tradingDaysBetween(from, to);
        BacktestSummary summary = summarize(from, to, days, all);
        List<TradeRow> trades = new ArrayList<>(all);
        trades.sort(Comparator.comparing(TradeRow::signalDate).reversed());
        if (trades.size() > 2000) trades = new ArrayList<>(trades.subList(0, 2000));
        fullBacktestState = new FullBacktestState(false, fullBacktestState.startedAt(), now(), total, total,
                failed.get(), failed.get() > 0 ? "回测完成（" + failed.get() + " 只行情获取失败）" : "回测完成",
                summary, trades);
    }

    private List<TradeRow> scanSymbol(Symbol symbol, List<Bar> bars, LocalDate from, LocalDate to, Rule rule) {
        List<TradeRow> trades = new ArrayList<>();
        for (int i = CONSOLIDATION_DAYS + 5; i < bars.size(); i++) {
            String day = bars.get(i).day();
            if (day.compareTo(from.toString()) < 0) continue;
            if (day.compareTo(to.toString()) > 0) break;
            Row row = new Row(symbol.symbol(), symbol.name(), bars.get(i).close(), bars.get(i - 1).close(),
                    symbol.floatShares());
            Candidate c = evaluate(row, bars.subList(0, i + 1), LocalDate.parse(day), rule);
            if (c == null) continue;
            TradeRow trade = simulateTrade(c, bars, i, LocalDate.parse(day), symbol.symbol(), symbol.name(), rule);
            if (trade != null) trades.add(trade);
        }
        return trades;
    }

    private volatile long marketMetaCachedAt = 0;
    private volatile Map<String, Symbol> marketMetaCache = Map.of();

    /** 全市场代码（沪深，含名称与按流通市值/现价估算的流通股本）。 */
    private List<Symbol> fetchAllSymbols() throws Exception {
        List<Symbol> out = new ArrayList<>();
        Map<String, Symbol> meta = new java.util.LinkedHashMap<>();
        for (int page = 1; page <= 80; page++) {
            String body = get(String.format(MARKET_URL, page));
            if (body == null || body.isBlank()) break;
            JsonNode arr = objectMapper.readTree(body);
            if (arr == null || !arr.isArray() || arr.isEmpty()) break;
            for (JsonNode n : arr) {
                String symbol = n.path("symbol").asText("");
                if (!symbol.startsWith("sh") && !symbol.startsWith("sz")) continue;
                double nmc = parse(n.path("nmc").asText("0"));
                double price = parse(n.path("trade").asText("0"));
                double floatShares = nmc > 0 && price > 0 ? nmc * 10000.0 / price : 0;
                Symbol sym = new Symbol(symbol, n.path("name").asText(""), floatShares);
                out.add(sym);
                meta.put(symbol, sym);
            }
            pause();
        }
        if (!meta.isEmpty()) {
            marketMetaCache = meta;
            marketMetaCachedAt = System.currentTimeMillis();
        }
        return out;
    }

    private Map<String, Symbol> marketMeta() throws Exception {
        if (!marketMetaCache.isEmpty() && System.currentTimeMillis() - marketMetaCachedAt < 3_600_000L) {
            return marketMetaCache;
        }
        fetchAllSymbols();
        return marketMetaCache;
    }

    /** 全市场回测用的日 K：优先读数据库缓存（gzip JSON），过期或缺失时从新浪拉取并写入缓存。 */
    private List<Bar> fetchBarsRange(String symbol, LocalDate beg, LocalDate end) throws Exception {
        List<Bar> cached = loadCachedBars(symbol);
        if (cached != null && !cached.isEmpty()) return cached;
        List<Bar> all = fetchBars(symbol, 700);
        pause();
        if (!all.isEmpty()) saveCachedBars(symbol, all);
        return all;
    }

    private List<Bar> loadCachedBars(String symbol) {
        ShortKlineCache cached = klineCacheRepository.findById(symbol).orElse(null);
        if (cached == null || cached.getFetchedAt() == null) return null;
        if (System.currentTimeMillis() - cached.getFetchedAt() > klineCacheHours * 3_600_000L) return null;
        try {
            byte[] raw = gunzip(Base64.getDecoder().decode(cached.getPayload()));
            String text = new String(raw, StandardCharsets.UTF_8);
            List<Bar> bars = new ArrayList<>();
            for (String line : text.split("\n")) {
                if (line.isBlank()) continue;
                String[] f = line.split(",");
                if (f.length < 6) continue;
                bars.add(new Bar(f[0], parse(f[1]), parse(f[2]), parse(f[3]), parse(f[4]), parse(f[5])));
            }
            return bars.isEmpty() ? null : bars;
        } catch (Exception e) {
            log.warn("读取日K缓存失败 {}：{}", symbol, e.getMessage());
            return null;
        }
    }

    private void saveCachedBars(String symbol, List<Bar> bars) {
        try {
            StringBuilder sb = new StringBuilder(bars.size() * 48);
            for (Bar b : bars) {
                sb.append(b.day()).append(',').append(b.open()).append(',').append(b.high()).append(',')
                        .append(b.low()).append(',').append(b.close()).append(',').append(b.volume()).append('\n');
            }
            byte[] gz = gzip(sb.toString().getBytes(StandardCharsets.UTF_8));
            ShortKlineCache entity = klineCacheRepository.findById(symbol).orElseGet(ShortKlineCache::new);
            entity.setSymbol(symbol);
            entity.setFetchedAt(System.currentTimeMillis());
            entity.setPayload(Base64.getEncoder().encodeToString(gz));
            klineCacheRepository.save(entity);
        } catch (Exception e) {
            log.warn("写入日K缓存失败 {}：{}", symbol, e.getMessage());
        }
    }

    private static byte[] gzip(byte[] data) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (GZIPOutputStream gz = new GZIPOutputStream(out)) {
            gz.write(data);
        }
        return out.toByteArray();
    }

    private static byte[] gunzip(byte[] data) throws Exception {
        try (GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(data))) {
            return in.readAllBytes();
        }
    }

    public BacktestState backtestStatus() {
        return backtestState;
    }

    /** 异步回测：逐日找信号，按「回踩起涨点买入、目标 +25% 或持有 10 日卖出、跌破前低止损」模拟（T+1）。 */
    public BacktestState startBacktest(LocalDate from, LocalDate to) {
        if (!running.compareAndSet(false, true)) return backtestState;
        backtestState = new BacktestState(true, now(), null, 0, 0, "回测中…", null, List.of());
        executor.submit(() -> {
            try {
                doBacktest(from, to);
            } catch (Exception e) {
                log.warn("短线回测失败", e);
                backtestState = new BacktestState(false, backtestState.startedAt(), now(),
                        backtestState.progress(), backtestState.total(), "回测失败：" + friendly(e), null, List.of());
            } finally {
                running.set(false);
            }
        });
        return backtestState;
    }

    private void doBacktest(LocalDate from, LocalDate to) throws Exception {
        List<String> days = tradingDays(from, to);
        List<TradeRow> trades = new ArrayList<>();
        Map<String, List<Bar>> barCache = new java.util.HashMap<>();
        int dayIndex = 0;
        for (String day : days) {
            dayIndex++;
            LocalDate date = LocalDate.parse(day);
            List<PoolRow> pool = fetchZtPool(date);
            for (PoolRow p : pool) {
                if (p.lbc() != 1) continue;
                if (p.name() != null && p.name().toUpperCase(Locale.ROOT).contains("ST")) continue;
                List<Bar> bars = barCache.get(p.symbol());
                if (bars == null) {
                    bars = fetchBars(p.symbol(), 300);
                    barCache.put(p.symbol(), bars);
                    pause();
                }
                int idx = indexOfDay(bars, day);
                if (idx < CONSOLIDATION_DAYS + 6) continue;
                TradeRow t = simulate(p.symbol(), p.name(), bars, idx, date);
                if (t != null) trades.add(t);
            }
            backtestState = new BacktestState(true, backtestState.startedAt(), null,
                    dayIndex, days.size(), "回测中…", null, List.of());
            pause();
        }

        BacktestSummary summary = summarize(from, to, days.size(), trades);
        trades.sort(Comparator.comparing(TradeRow::signalDate).reversed());
        backtestState = new BacktestState(false, backtestState.startedAt(), now(),
                days.size(), days.size(), "回测完成", summary, trades);
    }

    private int tradingDaysBetween(LocalDate from, LocalDate to) {
        try {
            List<Bar> index = fetchBars("sh000001", 700);
            int count = 0;
            for (Bar b : index) {
                if (b.day().compareTo(from.toString()) >= 0 && b.day().compareTo(to.toString()) <= 0) count++;
            }
            return count;
        } catch (Exception e) {
            return 0;
        }
    }

    private List<String> tradingDays(LocalDate from, LocalDate to) throws Exception {
        List<Bar> index = fetchBars("sh000001", 160);
        List<String> days = new ArrayList<>();
        for (Bar b : index) {
            if (b.day().compareTo(from.toString()) >= 0 && b.day().compareTo(to.toString()) <= 0) {
                days.add(b.day());
            }
        }
        return days;
    }

    /** 对单个信号模拟交易；不符合形态返回 null。 */
    private TradeRow simulate(String symbol, String name, List<Bar> bars, int idx, LocalDate date) {
        Row row = new Row(symbol, name, bars.get(idx).close(), bars.get(idx - 1).close(),
                floatSharesOf(symbol));
        Candidate c = evaluate(row, bars.subList(0, idx + 1), date);
        if (c == null) return null;
        return simulateTrade(c, bars, idx, date, symbol, name, RULE_DEFAULT);
    }

    private double floatSharesOf(String symbol) {
        try {
            Symbol info = marketMeta().get(symbol);
            return info != null ? info.floatShares() : 0;
        } catch (Exception e) {
            return 0;
        }
    }

    private TradeRow simulateTrade(Candidate c, List<Bar> bars, int idx, LocalDate date, String symbol, String name) {
        return simulateTrade(c, bars, idx, date, symbol, name, RULE_DEFAULT);
    }

    private TradeRow simulateTrade(Candidate c, List<Bar> bars, int idx, LocalDate date, String symbol, String name, Rule rule) {
        double start = c.prev().close();
        double stop = c.prev().low();
        int end = Math.min(bars.size() - 1, idx + ENTRY_WINDOW);

        int entryIdx = -1;
        double entryPrice = 0;
        for (int i = idx + 1; i <= end; i++) {
            Bar b = bars.get(i);
            if (b.low() <= start) {
                entryIdx = i;
                entryPrice = Math.min(b.open(), start);
                break;
            }
        }
        TradeRow noEntry = new TradeRow(date.toString(), symbol, name, round2(c.bar().close()), round2(start),
                round2(stop), round(c.volumeRatio(), 4), null, null, null, null, "未触发", null, null);
        if (entryIdx < 0) return noEntry;

        if (!entryFiltersPass(c, bars, idx, entryIdx, entryPrice)) {
            return new TradeRow(date.toString(), symbol, name, round2(c.bar().close()), round2(start),
                    round2(stop), round(c.volumeRatio(), 4), null, null, null, null, "未满足入场条件", null, null);
        }

        // A 股 T+1：买入当日不能卖出，从下一交易日起检查止损/目标。
        int nlimit = Math.min(bars.size() - 1, entryIdx + MAX_HOLD_DAYS);
        int exitIdx = -1;
        double exitPrice = 0;
        String reason = null;
        for (int j = entryIdx + 1; j <= nlimit; j++) {
            Bar b = bars.get(j);
            if (j == entryIdx + 1 && bars.get(entryIdx).close() < stop) {
                exitIdx = j;
                exitPrice = b.open();
                reason = "止损";
                break;
            }
            if (b.low() <= stop) {
                exitIdx = j;
                exitPrice = Math.min(b.open(), stop);
                reason = "止损";
                break;
            }
            double target = entryPrice * (1 + TARGET_PCT / 100);
            if (b.high() >= target) {
                exitIdx = j;
                exitPrice = Math.max(b.open(), target);
                reason = "目标";
                break;
            }
            if (j == nlimit) {
                exitIdx = j;
                exitPrice = b.close();
                reason = "到期";
            }
        }
        if (exitIdx < 0) {
            exitIdx = bars.size() - 1;
            exitPrice = bars.get(exitIdx).close();
            reason = "未平仓";
        }
        double ret = (exitPrice - entryPrice) / entryPrice * 100;
        int hold = exitIdx - entryIdx + 1;
        return new TradeRow(date.toString(), symbol, name, round2(c.bar().close()), round2(start), round2(stop),
                round(c.volumeRatio(), 4), bars.get(entryIdx).day(), round2(entryPrice),
                bars.get(exitIdx).day(), round2(exitPrice), reason, Math.round(ret * 100) / 100.0, hold);
    }

    /** 入场过滤：2~7 日回踩起涨点，回踩前已接近起涨点且量能不过度萎缩，开盘不过分贴近止损位。 */
    private boolean entryFiltersPass(Candidate c, List<Bar> bars, int idx, int entryIdx, double entryPrice) {
        if (entryIdx - idx < 2) return false;
        double start = c.prev().close();
        double stop = c.prev().low();
        if (start <= 0 || stop <= 0) return false;
        double minLow = Double.MAX_VALUE;
        double sumVol = 0;
        int midDays = 0;
        for (int k = idx + 1; k < entryIdx; k++) {
            minLow = Math.min(minLow, bars.get(k).low());
            sumVol += bars.get(k).volume();
            midDays++;
        }
        if (midDays < 1) return false;
        if ((minLow / start - 1) * 100 > MID_MIN_LOW_MAX) return false;
        double sigVol = bars.get(idx).volume();
        double avgVol = sumVol / midDays;
        if (sigVol <= 0 || avgVol / sigVol * 100 < MID_VOL_AVG_MIN) return false;
        Bar entryDay = bars.get(entryIdx);
        if ((entryDay.open() / stop - 1) * 100 < ENTRY_OPEN_VS_STOP_MIN) return false;
        if (entryPrice <= stop) return false;
        if ((entryPrice - stop) / entryPrice * 100 < RISK_PCT_MIN) return false;
        double[] idxStats = indexRetStats(bars.get(idx).day());
        if (idxStats != null) {
            if (idxStats[0] < S_IDX_RET1_MIN) return false;
            if (idxStats[1] < S_IDX_RET20_MIN) return false;
        }
        return true;
    }

    private volatile long idxStatsAt = 0;
    private volatile Map<String, double[]> idxStatsCache = Map.of();

    /** 上证指数每日 {当日涨跌幅, 前20日涨幅}（%），用于信号日大盘环境过滤。 */
    private double[] indexRetStats(String day) {
        long now = System.currentTimeMillis();
        if (idxStatsCache.isEmpty() || now - idxStatsAt > 1_800_000L) {
            try {
                List<Bar> idx = fetchBars("sh000001", 700);
                Map<String, double[]> m = new java.util.HashMap<>();
                for (int i = 0; i < idx.size(); i++) {
                    double c = idx.get(i).close();
                    double r1 = i >= 1 && idx.get(i - 1).close() > 0 ? (c / idx.get(i - 1).close() - 1) * 100 : 0;
                    double r20 = i >= 20 && idx.get(i - 20).close() > 0 ? (c / idx.get(i - 20).close() - 1) * 100 : 0;
                    m.put(idx.get(i).day(), new double[]{r1, r20});
                }
                if (!m.isEmpty()) {
                    idxStatsCache = m;
                    idxStatsAt = now;
                }
            } catch (Exception ignored) {
            }
        }
        return idxStatsCache.get(day);
    }

    private BacktestSummary summarize(LocalDate from, LocalDate to, int days, List<TradeRow> trades) {
        int signals = trades.size();
        List<TradeRow> entered = trades.stream().filter(t -> t.returnPct() != null).toList();
        int entries = entered.size();
        int wins = (int) entered.stream().filter(t -> t.returnPct() > 0).count();
        int stops = (int) entered.stream().filter(t -> "止损".equals(t.exitReason())).count();
        double avg = entered.stream().mapToDouble(TradeRow::returnPct).average().orElse(0);
        double avgHold = entered.stream().filter(t -> t.holdDays() != null)
                .mapToInt(TradeRow::holdDays).average().orElse(0);
        double winSum = entered.stream().filter(t -> t.returnPct() > 0).mapToDouble(TradeRow::returnPct).sum();
        double lossSum = entered.stream().filter(t -> t.returnPct() < 0).mapToDouble(t -> -t.returnPct()).sum();
        double pf = lossSum > 0 ? winSum / lossSum : (winSum > 0 ? 99 : 0);
        double annual = annualReturn(from, to, entered);
        return new BacktestSummary(from.toString(), to.toString(), days, signals, entries,
                signals > 0 ? Math.round(entries * 1000.0 / signals) / 10.0 : 0,
                wins, entries > 0 ? Math.round(wins * 1000.0 / entries) / 10.0 : 0,
                Math.round(avg * 100) / 100.0, stops, Math.round(pf * 100) / 100.0,
                Math.round(avgHold * 10) / 10.0, annual);
    }

    /** 资金分 4 等份滚动：同日多信号按放量倍数优先，退出后的下一交易日才释放仓位；返回年化收益率%。 */
    private double annualReturn(LocalDate from, LocalDate to, List<TradeRow> entered) {
        List<TradeRow> list = new ArrayList<>();
        for (TradeRow t : entered) {
            if (t.entryDate() == null || t.exitDate() == null || t.returnPct() == null) continue;
            try {
                LocalDate e = LocalDate.parse(t.entryDate());
                LocalDate x = LocalDate.parse(t.exitDate());
                if (!e.isBefore(from) && !e.isAfter(to) && !x.isAfter(to)) list.add(t);
            } catch (Exception ignored) {
            }
        }
        if (list.isEmpty()) return 0;
        list.sort(Comparator.comparing(TradeRow::entryDate).thenComparing(Comparator.comparingDouble(TradeRow::volumeRatio).reversed()));
        double[] slot = {0.25, 0.25, 0.25, 0.25};
        String[] busyUntil = {"", "", "", ""};
        int i = 0;
        while (i < list.size()) {
            String day = list.get(i).entryDate();
            int j = i;
            while (j < list.size() && day.equals(list.get(j).entryDate())) j++;
            // 当日候选已按 volumeRatio 降序
            List<Integer> free = new ArrayList<>();
            for (int k = 0; k < 4; k++) if (busyUntil[k].compareTo(day) < 0) free.add(k);
            int f = 0;
            for (int k = i; k < j && f < free.size(); k++) {
                TradeRow t = list.get(k);
                int slotIdx = free.get(f++);
                slot[slotIdx] *= (1 + t.returnPct() / 100.0 - TRADE_FEE);
                busyUntil[slotIdx] = t.exitDate();
            }
            i = j;
        }
        double equity = slot[0] + slot[1] + slot[2] + slot[3];
        long calDays = java.time.temporal.ChronoUnit.DAYS.between(from, to) + 1;
        if (calDays <= 0 || equity <= 0) return 0;
        double annual = (Math.pow(equity, 365.0 / calDays) - 1) * 100;
        return Math.round(annual * 10) / 10.0;
    }

    /** 形态复核 + 之后 10 个交易日的回踩/涨幅/止损统计。 */
    private LookupRow toLookupRow(String symbol, String name, double floatShares, List<Bar> bars, int idx, LocalDate date) {
        Row row = new Row(symbol, name, bars.get(idx).close(), bars.get(idx - 1).close(), floatShares);
        double ma60 = ma(bars, idx, 60);
        double bias60 = ma60 > 0 ? (bars.get(idx).close() - ma60) / ma60 * 100 : 0;
        Candidate c = evaluate(row, bars.subList(0, idx + 1), date);
        if (c == null) return null;

        boolean touched = false;
        boolean stopped = false;
        double maxHigh = 0;
        for (int i = idx + 1; i < Math.min(bars.size(), idx + 11); i++) {
            Bar b = bars.get(i);
            if (b.low() <= c.prev().close()) touched = true;
            if (b.low() <= c.prev().low()) stopped = true;
            maxHigh = Math.max(maxHigh, b.high());
        }
        Double maxGain = touched && c.prev().close() > 0
                ? (maxHigh - c.prev().close()) / c.prev().close() * 100 : null;

        TradeRow trade = simulateTrade(c, bars, idx, date, symbol, name == null ? symbol : name);
        return new LookupRow(symbol, name == null ? symbol : name, date.toString(),
                round2(c.bar().close()), round2(c.prev().close()), round2(c.prev().low()),
                Math.round(c.volumeRatio() * 10) / 10.0,
                c.boxPct(), c.trend40(), round1(bias60),
                touched, maxGain == null ? null : Math.round(maxGain * 10) / 10.0, stopped,
                trade.entryDate(), trade.entryPrice(), trade.exitDate(), trade.exitPrice(),
                trade.exitReason(), trade.returnPct(), trade.holdDays());
    }

    private static String normalizeSymbol(String code) {
        if (code == null) return null;
        String v = code.trim().toLowerCase();
        if (v.matches("^(sh|sz|bj)\\d{6}$")) return v;
        if (v.matches("\\d{6}")) {
            if (v.startsWith("6")) return "sh" + v;
            if (v.startsWith("0") || v.startsWith("3")) return "sz" + v;
            if (v.startsWith("4") || v.startsWith("8")) return "bj" + v;
        }
        return null;
    }

    private int indexOfDay(List<Bar> bars, String day) {
        for (int i = bars.size() - 1; i >= 0; i--) {
            if (bars.get(i).day().equals(day)) return i;
        }
        return -1;
    }

    private List<PoolRow> fetchZtPool(LocalDate date) throws Exception {
        // 涨停池分页可能返回重复记录，按代码去重
        Map<String, PoolRow> unique = new java.util.LinkedHashMap<>();
        String ymd = date.toString().replace("-", "");
        for (int page = 0; page < 5; page++) {
            String body = get(String.format(ZT_POOL_URL, page, ymd));
            if (body == null || body.isBlank()) break;
            JsonNode root = objectMapper.readTree(body);
            JsonNode pool = root.path("data").path("pool");
            if (!pool.isArray() || pool.isEmpty()) break;
            for (JsonNode n : pool) {
                String code = n.path("c").asText("");
                if (code.isBlank()) continue;
                int market = n.path("m").asInt(0);
                String symbol = (market == 1 ? "sh" : "sz") + code;
                unique.putIfAbsent(symbol, new PoolRow(symbol, n.path("n").asText(""),
                        n.path("lbc").asInt(0)));
            }
            if (pool.size() < 200) break;
        }
        return new ArrayList<>(unique.values());
    }

    private void doScan() throws Exception {
        LocalDate today = LocalDate.now(SHANGHAI);
        List<Row> limitUps = fetchLimitUps();
        int limitUp = limitUps.size();

        List<Candidate> candidates = new ArrayList<>();
        for (Row row : limitUps) {
            List<Bar> bars = fetchBars(row.symbol(), CONSOLIDATION_DAYS + 20);
            Candidate c = evaluate(row, bars, today);
            if (c != null) candidates.add(c);
            pause();
        }

        candidates.sort(Comparator.comparingDouble(Candidate::volumeRatio).reversed());
        int added = 0;
        for (Candidate c : candidates) {
            if (repository.existsByCodeAndSignalDate(c.row().symbol(), c.bar().day())) continue;
            repository.save(c.toEntity());
            added++;
        }

        int expired = expireStale();
        state = new ScanState(false, state.startedAt(), now(), limitUp, candidates.size(), added,
                String.format("涨停 %d 只，符合形态 %d 只，新增 %d 只，过期清理 %d 只",
                        limitUp, candidates.size(), added, expired));
    }

    /** 全市场列表里筛出当日涨停（按板块/ST 的涨停幅度计算）。 */
    private List<Row> fetchLimitUps() throws Exception {
        List<Row> out = new ArrayList<>();
        Map<String, Symbol> meta = new java.util.LinkedHashMap<>();
        for (int page = 1; page <= 80; page++) {
            String body = get(String.format(MARKET_URL, page));
            if (body == null || body.isBlank()) break;
            JsonNode arr = objectMapper.readTree(body);
            if (arr == null || !arr.isArray() || arr.isEmpty()) break;
            for (JsonNode n : arr) {
                Row row = Row.from(n);
                if (row == null) continue;
                meta.put(row.symbol(), new Symbol(row.symbol(), row.name(), row.floatShares()));
                // 不做 ST（星主规则未提，但 ST 涨停幅度 5%、风险更高）
                if (row.name().toUpperCase(Locale.ROOT).contains("ST")) continue;
                double limit = round2(row.prevClose() * (1 + limitPct(row.symbol())));
                if (Math.abs(row.close() - limit) <= 0.011) out.add(row);
            }
            pause();
        }
        if (!meta.isEmpty()) {
            marketMetaCache = meta;
            marketMetaCachedAt = System.currentTimeMillis();
        }
        return out;
    }

    private Candidate evaluate(Row row, List<Bar> bars, LocalDate today) {
        return evaluate(row, bars, today, RULE_DEFAULT);
    }

    /** 结构过滤：涨停首板、放量、30 日短期盘整、突破平台，以及信号日位置/乖离过滤。 */
    private Candidate evaluate(Row row, List<Bar> bars, LocalDate today, Rule rule) {
        if (bars.size() < CONSOLIDATION_DAYS + 6) return null;
        Bar todayBar = bars.get(bars.size() - 1);
        if (!todayBar.day().equals(today.toString())) return null;

        int n = bars.size();
        Bar prev = bars.get(n - 2);
        Bar prevPrev = bars.get(n - 3);
        double pct = limitPct(row.symbol());

        // 首板：今日必须涨停收盘，且前一日未涨停
        double limitPrice = round2(prev.close() * (1 + pct));
        if (Math.abs(todayBar.close() - limitPrice) > 0.011) return null;
        if (prev.close() >= round2(prevPrev.close() * (1 + pct)) - 0.005) return null;

        // 放量：涨停日成交量 >= 前 5 日均量的 N 倍
        double turnover = row.floatShares() > 0 ? todayBar.volume() / row.floatShares() * 100 : 0;
        double avg5 = 0;
        for (int i = n - 6; i <= n - 2; i++) avg5 += bars.get(i).volume();
        avg5 /= 5;
        if (avg5 <= 0 || todayBar.volume() < avg5 * rule.volumeMin()) return null;

        // 盘整：信号日前 40 个交易日维持箱体，振幅不超过 20%
        if (n - 2 - CONSOLIDATION_DAYS < 0) return null;
        int from = n - 1 - CONSOLIDATION_DAYS;
        double boxHi = Double.MIN_VALUE;
        double boxLo = Double.MAX_VALUE;
        double platformHigh = 0;
        for (int i = from; i <= n - 2; i++) {
            boxHi = Math.max(boxHi, bars.get(i).high());
            boxLo = Math.min(boxLo, bars.get(i).low());
            platformHigh = Math.max(platformHigh, bars.get(i).close());
        }
        if (boxLo <= 0 || (boxHi - boxLo) / boxLo > rule.boxMax()) return null;
        double boxPctNow = (boxHi - boxLo) / boxLo * 100;
        if (round1(boxPctNow) > BOX_FILTER_MAX_PCT) return null;

        // 箱体是否水平：30 日收盘价线性回归趋势，排除单边下跌/上涨通道
        double trend40 = trendPct(bars, from, n - 2);
        if (Math.abs(trend40) > rule.trendMax()) return null;

        // 信号日过滤：前 60 日涨幅上限、MA20 乖离上限
        int si = n - 1;
        double prevCloseNow = bars.get(n - 2).close();
        if (si >= 61) {
            double base60 = bars.get(si - 61).close();
            if (base60 > 0 && (prevCloseNow / base60 - 1) * 100 > PRIOR60_MAX) return null;
        }
        if (si < 20) return null;
        double avg20c = 0;
        for (int k = si - 20; k <= si - 1; k++) avg20c += bars.get(k).close();
        avg20c /= 20;
        if (avg20c > 0 && (prevCloseNow / avg20c - 1) * 100 > BIAS20_MAX) return null;

        // 低位：收盘价在 250 日区间中的位置（严格版启用）
        if (rule.posMax() < 1.0) {
            if (n - 2 < 250) return null;
            int posFrom = n - 1 - 250;
            double hi250 = Double.MIN_VALUE;
            double lo250 = Double.MAX_VALUE;
            for (int i = posFrom; i <= n - 2; i++) {
                hi250 = Math.max(hi250, bars.get(i).high());
                lo250 = Math.min(lo250, bars.get(i).low());
            }
            if (hi250 <= lo250) return null;
            double pos = (prev.close() - lo250) / (hi250 - lo250);
            if (pos > rule.posMax()) return null;
        }

        // 突破平台：涨停收盘站上箱体最高收盘价
        if (todayBar.close() < platformHigh) return null;

        double volumeRatioActual = todayBar.volume() / avg5;
        double boxPct = (boxHi - boxLo) / boxLo * 100;
        return new Candidate(row, todayBar, prev, platformHigh, volumeRatioActual, round1(boxPct), round1(trend40), turnover);
    }

    private List<Bar> fetchBars(String symbol, int len) throws Exception {
        String url = String.format(KLINE_URL, URLEncoder.encode(symbol, StandardCharsets.UTF_8), len);
        String body = get(url);
        if (body == null || body.isBlank()) return List.of();
        JsonNode arr = objectMapper.readTree(body);
        if (arr == null || !arr.isArray()) return List.of();
        List<Bar> bars = new ArrayList<>(arr.size());
        for (JsonNode n : arr) {
            Bar bar = Bar.from(n);
            if (bar != null) bars.add(bar);
        }
        return bars;
    }

    private String get(String url) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(12))
                    .header("Referer", "https://finance.sina.com.cn")
                    .header("User-Agent", "Mozilla/5.0")
                    .GET()
                    .build();
            HttpResponse<byte[]> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofByteArray());
            if (resp.statusCode() != 200) return null;
            return new String(resp.body(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    private void pause() {
        if (REQUEST_PAUSE_MS <= 0) return;
        try {
            Thread.sleep(REQUEST_PAUSE_MS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    /** 涨停幅度：创业板/科创板 20%，北交所 30%，其余 10%（ST 已在列表阶段排除）。 */
    private static double limitPct(String symbol) {
        String code = symbol.length() > 2 ? symbol.substring(2) : symbol;
        if (symbol.startsWith("bj") || code.startsWith("4") || code.startsWith("8")) return 0.30;
        if (code.startsWith("300") || code.startsWith("301") || code.startsWith("688")) return 0.20;
        return 0.10;
    }

    /** 均线：以 end 为终点、window 日均值。 */
    private static double ma(List<Bar> bars, int end, int window) {
        double sum = 0;
        for (int i = end - window + 1; i <= end; i++) sum += bars.get(i).close();
        return sum / window;
    }

    /** 收盘价线性回归趋势：把区间斜率归一到均值上的百分比。 */
    private static double trendPct(List<Bar> bars, int from, int to) {
        int n = to - from + 1;
        if (n < 2) return 0;
        double sx = 0;
        double sy = 0;
        double sxx = 0;
        double sxy = 0;
        for (int i = 0; i < n; i++) {
            double x = i;
            double y = bars.get(from + i).close();
            sx += x;
            sy += y;
            sxx += x * x;
            sxy += x * y;
        }
        double denom = n * sxx - sx * sx;
        if (denom == 0) return 0;
        double slope = (n * sxy - sx * sy) / denom;
        double mean = sy / n;
        return mean == 0 ? 0 : slope * n / mean * 100;
    }

    private static double round1(double v) {
        return Math.round(v * 10d) / 10d;
    }

    private static double round2(double v) {
        return Math.round(v * 100d) / 100d;
    }

    private static double round(double v, int decimals) {
        double p = Math.pow(10, decimals);
        return Math.round(v * p) / p;
    }

    private static String now() {
        return java.time.LocalDateTime.now(SHANGHAI).format(TS);
    }

    private static String friendly(Exception e) {
        String msg = e.getMessage();
        return msg == null || msg.isBlank() ? e.getClass().getSimpleName() : msg;
    }

    @PreDestroy
    public void shutdown() {
        executor.shutdownNow();
    }

    private record PoolRow(String symbol, String name, int lbc) {
    }

    private record Row(String symbol, String name, double close, double prevClose, double floatShares) {
        static Row from(JsonNode n) {
            try {
                String symbol = n.path("symbol").asText("");
                if (symbol.isBlank()) return null;
                double nmc = parse(n.path("nmc").asText("0"));
                double price = parse(n.path("trade").asText("0"));
                double shares = nmc > 0 && price > 0 ? nmc * 10000.0 / price : 0;
                return new Row(symbol,
                        n.path("name").asText(""),
                        price,
                        parse(n.path("settlement").asText("0")),
                        shares);
            } catch (Exception e) {
                return null;
            }
        }
    }

    private record Bar(String day, double open, double high, double low, double close, double volume) {
        static Bar from(JsonNode n) {
            try {
                String day = n.path("day").asText("");
                if (day.isBlank()) return null;
                return new Bar(day,
                        parse(n.path("open").asText("0")),
                        parse(n.path("high").asText("0")),
                        parse(n.path("low").asText("0")),
                        parse(n.path("close").asText("0")),
                        parse(n.path("volume").asText("0")));
            } catch (Exception e) {
                return null;
            }
        }
    }

    private record Candidate(Row row, Bar bar, Bar prev, double platformHigh, double volumeRatio,
                             double boxPct, double trend40, double turnover) {
        ShortTrade toEntity() {
            ShortTrade t = new ShortTrade();
            t.setCode(row.symbol());
            t.setName(row.name());
            t.setSignalDate(bar.day());
            t.setLimitPrice(round2(bar.close()));
            t.setStartPrice(round2(prev.close()));
            t.setPrevLow(round2(prev.low()));
            t.setStatus(ShortTrade.STATUS_WATCHING);
            t.setSource("AUTO");
            t.setNote(String.format(Locale.ROOT,
                    "自动扫描：%d日箱体 %.1f%%、趋势 %+.1f%%，放量 %.1f 倍，突破平台 %.2f",
                    CONSOLIDATION_DAYS, boxPct, trend40, volumeRatio, platformHigh));
            return t;
        }
    }

    private static double parse(String s) {
        try {
            return Double.parseDouble(s);
        } catch (Exception e) {
            return 0;
        }
    }
}
