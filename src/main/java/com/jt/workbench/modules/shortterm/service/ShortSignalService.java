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
            + "CN_MarketDataService.getKLineData?symbol=%s&scale=240&ma=no&datalen=30";

    @Autowired
    private ShortTradeRepository repository;

    @Autowired
    private ShortQuoteService quoteService;

    @Autowired
    private ObjectMapper objectMapper;

    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(6)).build();

    private volatile long candlesCachedAt = 0;
    private volatile Map<String, Integer> candlesCache = Map.of();

    public Map<String, Object> signals() {
        List<ShortTrade> active = repository.findAll().stream()
                .filter(t -> ShortTrade.STATUS_WATCHING.equals(t.getStatus()) || ShortTrade.STATUS_BOUGHT.equals(t.getStatus()))
                .collect(Collectors.toList());
        List<String> codes = active.stream().map(ShortTrade::getCode).filter(c -> c != null && !c.isBlank()).toList();
        Map<String, Map<String, Object>> quotes = quoteService.quotes(codes).stream()
                .collect(Collectors.toMap(q -> String.valueOf(q.get("code")), q -> q, (a, b) -> a));

        Map<String, Integer> candles = candleCounts(active);

        List<Map<String, Object>> alerts = new ArrayList<>();
        for (ShortTrade t : active) {
            Map<String, Object> q = quotes.get(t.getCode());
            if (q == null) continue;
            double price = number(q.get("price"));
            if (price <= 0) continue;

            if (ShortTrade.STATUS_WATCHING.equals(t.getStatus())) {
                // 保险：超过回调窗口的旧信号不再提示（正常应已被过期清理标记为放弃）
                if (daysSince(t.getSignalDate()) > 12) continue;
                if (t.getStartPrice() != null && price <= t.getStartPrice()) {
                    alerts.add(alert(t, "BUY", "success", price,
                            String.format("%s 回到起涨点 %.2f（现价 %.2f），可考虑买入", t.getName(), t.getStartPrice(), price)));
                }
            } else {
                if (t.getPrevLow() != null && price <= t.getPrevLow()) {
                    alerts.add(alert(t, "STOP", "error", price,
                            String.format("%s 跌破止损位 %.2f（现价 %.2f），按规则止损", t.getName(), t.getPrevLow(), price)));
                } else {
                    int yang = candles.getOrDefault(t.getCode(), 0);
                    boolean target = t.getBuyPrice() != null && t.getBuyPrice() > 0 && price >= t.getBuyPrice() * 1.10;
                    if (target) {
                        alerts.add(alert(t, "SELL", "warning", price,
                                String.format("%s 较买入价 %+.1f%%，达到 10%% 目标，考虑卖出", t.getName(),
                                        (price - t.getBuyPrice()) / t.getBuyPrice() * 100)));
                    } else if (yang >= 3) {
                        alerts.add(alert(t, "SELL", "warning", price,
                                String.format("%s 买入后已出现 %d 根阳线，按规则 3~4 根阳线卖出", t.getName(), yang)));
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

    private Map<String, Integer> candleCounts(List<ShortTrade> active) {
        long now = System.currentTimeMillis();
        if (now - candlesCachedAt < 300_000) return candlesCache;

        Map<String, Integer> out = new HashMap<>();
        String today = LocalDate.now(SHANGHAI).toString();
        for (ShortTrade t : active) {
            if (!ShortTrade.STATUS_BOUGHT.equals(t.getStatus()) || t.getBuyDate() == null) continue;
            String body = get(String.format(KLINE_URL, URLEncoder.encode(t.getCode(), StandardCharsets.UTF_8)));
            if (body == null || body.isBlank()) continue;
            try {
                JsonNode arr = objectMapper.readTree(body);
                int count = 0;
                for (JsonNode n : arr) {
                    String day = n.path("day").asText("");
                    if (day.compareTo(t.getBuyDate()) < 0 || day.compareTo(today) > 0) continue;
                    double open = number(n.path("open").asDouble());
                    double close = number(n.path("close").asDouble());
                    if (close > open) count++;
                }
                out.put(t.getCode(), count);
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

    private static long daysSince(String date) {
        try {
            return Math.max(0, java.time.temporal.ChronoUnit.DAYS.between(
                    LocalDate.parse(date), LocalDate.now(SHANGHAI)));
        } catch (Exception e) {
            return 0;
        }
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
