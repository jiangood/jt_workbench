package com.jt.workbench.modules.shortterm.service;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.jt.workbench.modules.shortterm.entity.ShortTrade;
import com.jt.workbench.modules.shortterm.repo.ShortTradeRepository;
import jakarta.annotation.PreDestroy;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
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
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 收盘后自动扫描：找出「长期盘整 → 首根放量涨停突破」的候选，直接写入观察池。
 *
 * <p>只实现星主原话里的四个判定：首板、放量、长期盘整、突破平台；
 * 额外只排除 ST（不做 ST 股），不再附加市值、成交额、单次数量等过滤。判定所需的最小量化口径
 * 固定写在下面常量里（长期盘整 60 日、区间振幅 35%、量比 1.5 倍），
 * 仅用于把「长期盘整 / 放量」落成可计算的条件，不作为可调参数暴露。</p>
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

    /** 盘整观察窗口（交易日）：把「长期盘整」落成可计算条件。 */
    private static final int CONSOLIDATION_DAYS = 60;
    /** 盘整区间振幅上限：窗口内最高/最低的波动范围。 */
    private static final double CONSOLIDATION_RANGE = 0.35;
    /** 放量倍数：涨停日成交量 / 前 5 日均量。 */
    private static final double VOLUME_RATIO = 1.5;
    /** 行情请求间隔（毫秒），仅用于避免触发数据源限频。 */
    private static final long REQUEST_PAUSE_MS = 120;

    @Autowired
    private ShortTradeRepository repository;

    @Autowired
    private ObjectMapper objectMapper;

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

    public record ScanState(boolean running, String startedAt, String finishedAt,
                            int limitUp, int matched, int added, String message) {
        static ScanState idle() {
            return new ScanState(false, null, null, 0, 0, 0, "尚未扫描");
        }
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
            repository.save(c.toEntity(CONSOLIDATION_DAYS, CONSOLIDATION_RANGE));
            added++;
        }

        state = new ScanState(false, state.startedAt(), now(), limitUp, candidates.size(), added,
                String.format("涨停 %d 只，符合形态 %d 只，新增 %d 只", limitUp, candidates.size(), added));
    }

    /** 全市场列表里筛出当日涨停（按板块/ST 的涨停幅度计算）。 */
    private List<Row> fetchLimitUps() throws Exception {
        List<Row> out = new ArrayList<>();
        for (int page = 1; page <= 80; page++) {
            String body = get(String.format(MARKET_URL, page));
            if (body == null || body.isBlank()) break;
            JsonNode arr = objectMapper.readTree(body);
            if (arr == null || !arr.isArray() || arr.isEmpty()) break;
            for (JsonNode n : arr) {
                Row row = Row.from(n);
                if (row == null) continue;
                // 不做 ST（星主规则未提，但 ST 涨停幅度 5%、风险更高）
                if (row.name().toUpperCase(Locale.ROOT).contains("ST")) continue;
                double limit = round2(row.prevClose() * (1 + limitPct(row.symbol())));
                if (Math.abs(row.close() - limit) <= 0.011) out.add(row);
            }
            pause();
        }
        return out;
    }

    /** 结构过滤：首板、放量、长期盘整、突破平台。 */
    private Candidate evaluate(Row row, List<Bar> bars, LocalDate today) {
        if (bars.size() < CONSOLIDATION_DAYS + 6) return null;
        Bar todayBar = bars.get(bars.size() - 1);
        if (!todayBar.day().equals(today.toString())) return null;

        int n = bars.size();
        Bar prev = bars.get(n - 2);
        Bar prevPrev = bars.get(n - 3);
        double pct = limitPct(row.symbol());

        // 首板：前一日未涨停
        if (prev.close() >= round2(prevPrev.close() * (1 + pct)) - 0.005) return null;

        // 放量：涨停日成交量 >= 前 5 日均量的 N 倍
        double avg5 = 0;
        for (int i = n - 6; i <= n - 2; i++) avg5 += bars.get(i).volume();
        avg5 /= 5;
        if (avg5 <= 0 || todayBar.volume() < avg5 * VOLUME_RATIO) return null;

        // 长期盘整：涨停前 N 日振幅不超过阈值
        int from = Math.max(0, n - 1 - CONSOLIDATION_DAYS);
        double hi = Double.MIN_VALUE;
        double lo = Double.MAX_VALUE;
        double platformHigh = 0;
        for (int i = from; i <= n - 2; i++) {
            hi = Math.max(hi, bars.get(i).high());
            lo = Math.min(lo, bars.get(i).low());
            platformHigh = Math.max(platformHigh, bars.get(i).close());
        }
        if (lo <= 0 || (hi - lo) / lo > CONSOLIDATION_RANGE) return null;

        // 突破平台：涨停收盘站上盘整区间最高收盘价
        if (todayBar.close() < platformHigh) return null;

        double volumeRatioActual = todayBar.volume() / avg5;
        return new Candidate(row, todayBar, prev, platformHigh, volumeRatioActual);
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

    private static double round2(double v) {
        return Math.round(v * 100d) / 100d;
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

    private record Row(String symbol, String name, double close, double prevClose) {
        static Row from(JsonNode n) {
            try {
                String symbol = n.path("symbol").asText("");
                if (symbol.isBlank()) return null;
                return new Row(symbol,
                        n.path("name").asText(""),
                        parse(n.path("trade").asText("0")),
                        parse(n.path("settlement").asText("0")));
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

    private record Candidate(Row row, Bar bar, Bar prev, double platformHigh, double volumeRatio) {
        ShortTrade toEntity(int days, double range) {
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
                    "自动扫描：%d日盘整振幅≤%.0f%%，放量 %.1f 倍，收盘突破平台 %.2f",
                    days, range * 100, volumeRatio, platformHigh));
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
