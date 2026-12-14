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
 * 盘中买卖点提示：全部按当前行情 + 日 K 即时计算，不保存持仓状态。
 *
 * <p>买点：观察中的信号回踩到起涨点；卖点：信号已触及起涨点后，相对起涨点 +10%、
 * 出现 3 根以上阳线、或跌破止损位。仅作提示，不涉及实际交易。</p>
 */
@Service
public class ShortSignalService {

    private static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final String KLINE_URL = "https://quotes.sina.cn/cn/api/json_v2.php/"
            + "CN_MarketDataService.getKLineData?symbol=%s&scale=240&ma=no&datalen=90";
    private static final int ENTRY_WINDOW = 7;

    @Autowired
    private ShortTradeRepository repository;

    @Autowired
    private ShortQuoteService quoteService;

    @Autowired
    private ObjectMapper objectMapper;

    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(6)).build();

    private volatile long statsCachedAt = 0;
    private volatile Map<String, SignalStat> statsCache = Map.of();

    /** 单个信号的即时统计：是否已回踩、模拟入场价、阳线数、MA60。 */
    private record SignalStat(boolean touched, double entryPrice, int yang, double ma60) {
    }

    public Map<String, Object> signals() {
        List<ShortTrade> active = repository.findAll().stream()
                .filter(t -> ShortTrade.STATUS_WATCHING.equals(t.getStatus()))
                .collect(Collectors.toList());
        List<String> codes = active.stream().map(ShortTrade::getCode).filter(c -> c != null && !c.isBlank()).toList();
        Map<String, Map<String, Object>> quotes = quoteService.quotes(codes).stream()
                .collect(Collectors.toMap(q -> String.valueOf(q.get("code")), q -> q, (a, b) -> a));

        Map<String, SignalStat> stats = stats(active);

        List<Map<String, Object>> alerts = new ArrayList<>();
        for (ShortTrade t : active) {
            Map<String, Object> q = quotes.get(t.getCode());
            if (q == null) continue;
            double price = number(q.get("price"));
            if (price <= 0 || t.getStartPrice() == null) continue;

            SignalStat stat = stats.get(t.getCode() + "@" + t.getSignalDate());
            boolean touched = stat != null && stat.touched();

            if (!touched) {
                if (price <= t.getStartPrice()) {
                    alerts.add(alert(t, "BUY", "success", price,
                            String.format("%s 回到起涨点 %.2f（现价 %.2f），买点提示", t.getName(), t.getStartPrice(), price)));
                }
                continue;
            }

            // 已触及起涨点：按模拟入场价给出卖点提示
            if (t.getPrevLow() != null && price <= t.getPrevLow()) {
                alerts.add(alert(t, "STOP", "error", price,
                        String.format("%s 跌破止损位 %.2f（现价 %.2f），若已买入应止损", t.getName(), t.getPrevLow(), price)));
            } else if (price >= stat.entryPrice() * 1.10) {
                alerts.add(alert(t, "SELL", "warning", price,
                        String.format("%s 较起涨点 %+.1f%%，达到 10%% 目标，卖点提示", t.getName(),
                                (price - stat.entryPrice()) / stat.entryPrice() * 100)));
            } else if (stat.yang() >= 3) {
                alerts.add(alert(t, "SELL", "warning", price,
                        String.format("%s 触发后已出现 %d 根阳线，按规则 3~4 根阳线卖出", t.getName(), stat.yang())));
            } else if (stat.ma60() > 0) {
                double bias = (price - stat.ma60()) / stat.ma60() * 100;
                if (bias >= 30) {
                    alerts.add(alert(t, "BIAS", "warning", price,
                            String.format("%s 60 日乖离率 %+.1f%%，处于高位，参考减仓", t.getName(), bias)));
                }
            }
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("alerts", alerts);
        out.put("updatedAt", java.time.LocalDateTime.now(SHANGHAI).format(TS));
        out.put("quoted", quotes.size());
        return out;
    }

    private Map<String, SignalStat> stats(List<ShortTrade> active) {
        long now = System.currentTimeMillis();
        if (now - statsCachedAt < 300_000 && !statsCache.isEmpty()) return statsCache;

        Map<String, SignalStat> out = new HashMap<>();
        String today = LocalDate.now(SHANGHAI).toString();
        for (ShortTrade t : active) {
            if (t.getSignalDate() == null || t.getStartPrice() == null) continue;
            String body = get(String.format(KLINE_URL, URLEncoder.encode(t.getCode(), StandardCharsets.UTF_8)));
            if (body == null || body.isBlank()) continue;
            try {
                JsonNode arr = objectMapper.readTree(body);
                int size = arr.size();
                int idx = -1;
                for (int i = size - 1; i >= 0; i--) {
                    if (today.equals(arr.get(i).path("day").asText(""))
                            || t.getSignalDate().equals(arr.get(i).path("day").asText(""))) {
                        if (t.getSignalDate().equals(arr.get(i).path("day").asText(""))) {
                            idx = i;
                            break;
                        }
                    }
                }
                if (idx < 0) continue;

                int touchIdx = -1;
                for (int i = idx + 1; i <= Math.min(size - 1, idx + ENTRY_WINDOW); i++) {
                    if (number(arr.get(i).path("low").asDouble()) <= t.getStartPrice()) {
                        touchIdx = i;
                        break;
                    }
                }

                int yang = 0;
                double entryPrice = 0;
                if (touchIdx > 0) {
                    entryPrice = Math.min(number(arr.get(touchIdx).path("open").asDouble()), t.getStartPrice());
                    String entryDay = arr.get(touchIdx).path("day").asText("");
                    for (int i = touchIdx; i < size; i++) {
                        if (arr.get(i).path("day").asText("").compareTo(today) > 0) continue;
                        if (arr.get(i).path("day").asText("").compareTo(entryDay) >= 0
                                && number(arr.get(i).path("close").asDouble()) > number(arr.get(i).path("open").asDouble())) {
                            yang++;
                        }
                    }
                }

                double sum60 = 0;
                int n60 = 0;
                for (int i = Math.max(0, size - 60); i < size; i++) {
                    sum60 += number(arr.get(i).path("close").asDouble());
                    n60++;
                }
                double ma60 = n60 > 0 ? sum60 / n60 : 0;
                out.put(t.getCode() + "@" + t.getSignalDate(), new SignalStat(touchIdx > 0, entryPrice, yang, ma60));
            } catch (Exception ignored) {
                // 单只失败不影响其他标的
            }
        }
        statsCache = out;
        statsCachedAt = now;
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

    private static double number(Object v) {
        if (v instanceof Number n) return n.doubleValue();
        try {
            return Double.parseDouble(String.valueOf(v));
        } catch (Exception e) {
            return 0;
        }
    }
}
