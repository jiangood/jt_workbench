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
 * <p>盘整突破（不要求底部、不看大盘）：首板放量涨停后回踩起涨点尽量低买；
 * 卖出分批止盈：+32% 卖一半，剩余 +38% 或最长持有 14 个交易日；浮盈达 +8% 后止损上移至 +3% 保护。
 * 仅作提示，不涉及实际交易。</p>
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

    /** 单个信号的即时统计：是否已回踩、是否满足入场过滤、模拟入场价、阳线数、MA60、保护止损。 */
    private record SignalStat(boolean touched, boolean valid, double entryPrice, int yang, double ma60,
                              double prevClose, double protectStop) {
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
                if (price <= t.getStartPrice() && stat != null && buyReady(t, stat, q, price)) {
                    alerts.add(alert(t, "BUY", "success", price,
                            String.format("%s 回到起涨点 %.2f（现价 %.2f），买点提示（尽量低一点）", t.getName(), t.getStartPrice(), price)));
                }
                continue;
            }
            if (!stat.valid() || stat.entryPrice() <= 0) continue;

            // 已触及起涨点：按分批止盈 + 保护止损给出提示（T+1 后）
            double protectStop = stat.protectStop() > 0 ? stat.protectStop() : t.getPrevLow();
            if (price <= protectStop) {
                String label = protectStop > t.getPrevLow() + 0.001 ? "保护止盈位" : "止损位";
                alerts.add(alert(t, "STOP", "error", price,
                        String.format("%s 跌破%s %.2f（现价 %.2f），按规则卖出", t.getName(), label, protectStop, price)));
            } else if (price >= stat.entryPrice() * 1.38) {
                alerts.add(alert(t, "SELL", "warning", price,
                        String.format("%s 较买点 %+.1f%%，达到 +38%% 目标，卖出剩余仓位", t.getName(),
                                (price - stat.entryPrice()) / stat.entryPrice() * 100)));
            } else if (price >= stat.entryPrice() * 1.32) {
                alerts.add(alert(t, "SELL", "warning", price,
                        String.format("%s 较买点 %+.1f%%，达到 +32%% 目标，卖出一半仓位", t.getName(),
                                (price - stat.entryPrice()) / stat.entryPrice() * 100)));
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
            if (t.getSignalDate() == null || t.getStartPrice() == null || t.getPrevLow() == null) continue;
            String body = get(String.format(KLINE_URL, URLEncoder.encode(t.getCode(), StandardCharsets.UTF_8)));
            if (body == null || body.isBlank()) continue;
            try {
                JsonNode arr = objectMapper.readTree(body);
                int size = arr.size();
                int idx = -1;
                for (int i = size - 1; i >= 0; i--) {
                    if (t.getSignalDate().equals(arr.get(i).path("day").asText(""))) {
                        idx = i;
                        break;
                    }
                }
                if (idx < 0) continue;

                // 昨日及之前（不含今天未收盘的 K 线）的状态，用于盘中判断买点条件
                int lastCompleted = size - 1;
                while (lastCompleted > idx && today.equals(arr.get(lastCompleted).path("day").asText(""))) {
                    lastCompleted--;
                }
                double prevClose = lastCompleted > idx ? number(arr.get(lastCompleted).path("close").asDouble()) : 0;

                int touchIdx = -1;
                for (int i = idx + 1; i <= Math.min(size - 1, idx + ENTRY_WINDOW); i++) {
                    if (number(arr.get(i).path("low").asDouble()) <= t.getStartPrice()) {
                        touchIdx = i;
                        break;
                    }
                }

                int yang = 0;
                double entryPrice = 0;
                double protectStop = t.getPrevLow();
                boolean touched = false;
                boolean valid = false;
                if (touchIdx > 0) {
                    touched = true;
                    entryPrice = Math.min(number(arr.get(touchIdx).path("open").asDouble()), t.getStartPrice());
                    valid = entryFiltersPass(t, arr, idx, touchIdx, entryPrice);
                    if (valid) {
                        double maxHigh = 0;
                        String entryDay = arr.get(touchIdx).path("day").asText("");
                        for (int i = touchIdx; i < size; i++) {
                            if (arr.get(i).path("day").asText("").compareTo(today) > 0) continue;
                            double hi = number(arr.get(i).path("high").asDouble());
                            maxHigh = Math.max(maxHigh, hi);
                            if (number(arr.get(i).path("close").asDouble()) > number(arr.get(i).path("open").asDouble())) {
                                yang++;
                            }
                        }
                        if (maxHigh >= entryPrice * 1.08) {
                            protectStop = Math.max(protectStop, entryPrice * 1.03);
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
                out.put(t.getCode() + "@" + t.getSignalDate(),
                        new SignalStat(touched, valid, entryPrice, yang, ma60, prevClose, protectStop));
            } catch (Exception ignored) {
                // 单只失败不影响其他标的
            }
        }
        statsCache = out;
        statsCachedAt = now;
        return out;
    }

    /** 与回测一致的入场过滤：低开幅度、相对涨停收盘的回撤、奖励风险比。 */
    private boolean entryFiltersPass(ShortTrade t, JsonNode arr, int idx, int entryIdx, double entryPrice) {
        double start = t.getStartPrice();
        double stop = t.getPrevLow();
        if (start <= 0 || stop <= 0 || entryPrice <= stop) return false;
        double prevClose = number(arr.get(entryIdx - 1).path("close").asDouble());
        double open = number(arr.get(entryIdx).path("open").asDouble());
        if (prevClose > 0 && (open / prevClose - 1) * 100 < -2.7819) return false;
        if (t.getLimitPrice() != null && t.getLimitPrice() > 0
                && (entryPrice / t.getLimitPrice() - 1) * 100 < -11.7069) return false;
        double rewardRisk = (entryPrice * 0.10) / (entryPrice - stop);
        return rewardRisk <= 6.4333;
    }

    /** 盘中当日起涨点买点是否满足过滤（用昨日收盘 + 今日行情 open）。 */
    private boolean buyReady(ShortTrade t, SignalStat stat, Map<String, Object> q, double price) {
        double start = t.getStartPrice();
        double stop = t.getPrevLow() == null ? 0 : t.getPrevLow();
        if (start <= 0 || stop <= 0) return false;
        double prevClose = stat.prevClose();
        double open = number(q.get("open"));
        if (open <= 0) open = price;
        double entryPrice = Math.min(open, start);
        if (prevClose <= 0 || entryPrice <= stop) return false;
        if ((open / prevClose - 1) * 100 < -2.7819) return false;
        if (t.getLimitPrice() != null && t.getLimitPrice() > 0
                && (entryPrice / t.getLimitPrice() - 1) * 100 < -11.7069) return false;
        double rewardRisk = (entryPrice * 0.10) / (entryPrice - stop);
        return rewardRisk <= 6.4333;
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
