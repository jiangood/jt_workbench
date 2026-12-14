package com.jt.workbench.modules.shortterm.service;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.jt.workbench.modules.shortterm.entity.ShortTrade;
import com.jt.workbench.modules.shortterm.repo.ShortTradeRepository;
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
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * 盘中信号：回踩到起涨点、跌破止损位、出现 3 根以上阳线或达到目标涨幅。
 *
 * <p>只做简单比较与展示，不写库；阳线根数按买入日之后的日 K 统计，
 * 5 分钟内复用缓存，避免页面轮询频繁请求行情源。</p>
 */
@Service
public class ShortSignalService {

    private static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final String KLINE_URL = "https://quotes.sina.cn/cn/api/json_v2.php/"
            + "CN_MarketDataService.getKLineData?symbol=%s&scale=240&ma=no&datalen=80";

    @Autowired
    private ShortTradeRepository repository;

    @Autowired
    private ShortQuoteService quoteService;

    @Autowired
    private ShortScanService scanService;

    @Autowired
    private ObjectMapper objectMapper;

    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(6)).build();

    private volatile long candlesCachedAt = 0;
    private volatile Map<String, CandleStat> candlesCache = Map.of();

    /** 买入后的阳线根数与 MA60（用于乖离率）。 */
    private record CandleStat(int yang, double ma60) {
    }

    public Map<String, Object> signals() {
        List<ShortTrade> active = repository.findAll().stream()
                .filter(t -> ShortTrade.STATUS_WATCHING.equals(t.getStatus()) || ShortTrade.STATUS_BOUGHT.equals(t.getStatus()))
                .collect(Collectors.toList());
        List<String> codes = active.stream().map(ShortTrade::getCode).filter(c -> c != null && !c.isBlank()).toList();
        Map<String, Map<String, Object>> quotes = quoteService.quotes(codes).stream()
                .collect(Collectors.toMap(q -> String.valueOf(q.get("code")), q -> q, (a, b) -> a));

        Map<String, CandleStat> candles = candleStats(active);

        List<Map<String, Object>> alerts = new ArrayList<>();
        for (ShortTrade t : active) {
            Map<String, Object> q = quotes.get(t.getCode());
            if (q == null) continue;
            double price = number(q.get("price"));
            if (price <= 0) continue;

            if (ShortTrade.STATUS_WATCHING.equals(t.getStatus())) {
                // 保险：超过回调窗口（7 个交易日）的旧信号不再提示（正常应已被过期清理标记为放弃）
                if (tradingDaysSince(t.getSignalDate()) > 7) continue;
                if (t.getStartPrice() != null && price <= t.getStartPrice()) {
                    alerts.add(alert(t, "BUY", "success", price,
                            String.format("%s 回到起涨点 %.2f（现价 %.2f），可考虑买入", t.getName(), t.getStartPrice(), price)));
                }
            } else {
                if (t.getPrevLow() != null && price <= t.getPrevLow()) {
                    alerts.add(alert(t, "STOP", "error", price,
                            String.format("%s 跌破止损位 %.2f（现价 %.2f），按规则止损", t.getName(), t.getPrevLow(), price)));
                } else {
                    CandleStat stat = candles.get(t.getCode());
                    int yang = stat == null ? 0 : stat.yang();
                    boolean target = t.getBuyPrice() != null && t.getBuyPrice() > 0 && price >= t.getBuyPrice() * 1.10;
                    boolean sellAlert = false;
                    if (target) {
                        alerts.add(alert(t, "SELL", "warning", price,
                                String.format("%s 较买入价 %+.1f%%，达到 10%% 目标，考虑卖出", t.getName(),
                                        (price - t.getBuyPrice()) / t.getBuyPrice() * 100)));
                        sellAlert = true;
                    } else if (yang >= 3) {
                        alerts.add(alert(t, "SELL", "warning", price,
                                String.format("%s 买入后已出现 %d 根阳线，按规则 3~4 根阳线卖出", t.getName(), yang)));
                        sellAlert = true;
                    }
                    // 60 日均线乖离率（星球里提到的 30%/50% 高位参考）
                    if (!sellAlert && stat != null && stat.ma60() > 0) {
                        double bias = (price - stat.ma60()) / stat.ma60() * 100;
                        if (bias >= 30) {
                            alerts.add(alert(t, "BIAS", "warning", price,
                                    String.format("%s 60 日乖离率 %+.1f%%，处于高位，参考减仓", t.getName(), bias)));
                        }
                    }
                }
            }
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("alerts", alerts);
        out.put("updatedAt", java.time.LocalDateTime.now(SHANGHAI).format(TS));
        out.put("quoted", quotes.size());
        return out;
    }

    private Map<String, CandleStat> candleStats(List<ShortTrade> active) {
        long now = System.currentTimeMillis();
        if (now - candlesCachedAt < 300_000) return candlesCache;

        Map<String, CandleStat> out = new HashMap<>();
        String today = LocalDate.now(SHANGHAI).toString();
        for (ShortTrade t : active) {
            if (!ShortTrade.STATUS_BOUGHT.equals(t.getStatus()) || t.getBuyDate() == null) continue;
            String body = get(String.format(KLINE_URL, URLEncoder.encode(t.getCode(), StandardCharsets.UTF_8)));
            if (body == null || body.isBlank()) continue;
            try {
                JsonNode arr = objectMapper.readTree(body);
                int count = 0;
                int size = arr.size();
                double sum60 = 0;
                int n60 = 0;
                for (int i = 0; i < size; i++) {
                    JsonNode n = arr.get(i);
                    String day = n.path("day").asText("");
                    double open = number(n.path("open").asDouble());
                    double close = number(n.path("close").asDouble());
                    if (day.compareTo(t.getBuyDate()) >= 0 && day.compareTo(today) <= 0 && close > open) count++;
                    if (i >= size - 60) {
                        sum60 += close;
                        n60++;
                    }
                }
                double ma60 = n60 > 0 ? sum60 / n60 : 0;
                out.put(t.getCode(), new CandleStat(count, ma60));
            } catch (Exception ignored) {
                // 单只失败不影响其他标的
            }
        }
        candlesCache = out;
        candlesCachedAt = now;
        return out;
    }

    private String get(String url) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(10))
                    .header("Referer", "https://finance.sina.com.cn")
                    .header("User-Agent", "Mozilla/5.0")
                    .GET()
                    .build();
            HttpResponse<byte[]> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofByteArray());
            return resp.statusCode() == 200 ? new String(resp.body(), StandardCharsets.UTF_8) : null;
        } catch (Exception e) {
            return null;
        }
    }

    private static Map<String, Object> alert(ShortTrade t, String type, String level, double price, String text) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", t.getId());
        m.put("code", t.getCode());
        m.put("name", t.getName());
        m.put("type", type);
        m.put("level", level);
        m.put("price", price);
        m.put("text", text);
        return m;
    }

    /** 信号日之后已经过的交易日数（信号日当天为 0）。 */
    private long tradingDaysSince(String date) {
        if (date == null) return 0;
        return scanService.tradingDays(120).stream().filter(d -> d.compareTo(date) > 0).count();
    }

    private static double number(Object v) {
        if (v instanceof Number n) return n.doubleValue();
        try {
            return Double.parseDouble(String.valueOf(v));
        } catch (Exception e) {
            return 0;
        }
    }
}
