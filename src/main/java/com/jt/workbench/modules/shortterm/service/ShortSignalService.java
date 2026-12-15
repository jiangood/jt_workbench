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
 * <p>按 2026-12-09 主题及评论（江南化工案例）：不是底部形态，是盘整突破；
 * 首板放量涨停并突破平台后，2~7 个交易日内回踩起涨点尽量低一点买入（不追高）；
 * 卖出按 3~4 根阳线冲高约 +25% 或到期，跌破涨停前一根 K 线最低点止损。仅作提示，不涉及实际交易。</p>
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

    /** 单个信号的即时统计：是否已回踩、是否满足入场过滤、模拟入场价、阳线数、MA60。 */
    private record SignalStat(boolean touched, boolean valid, double entryPrice, int yang, double ma60,
                              int daysAfterSignal, double minLowAfter, double avgVolAfter, double signalVol,
                              double prevClose) {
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

            // 已触及起涨点：按模拟入场价给出卖点提示（T+1 后）
            if (t.getPrevLow() != null && price <= t.getPrevLow()) {
                alerts.add(alert(t, "STOP", "error", price,
                        String.format("%s 跌破止损位 %.2f（现价 %.2f），若已买入应止损", t.getName(), t.getPrevLow(), price)));
            } else if (price >= stat.entryPrice() * 1.25) {
                alerts.add(alert(t, "SELL", "warning", price,
                        String.format("%s 较买点 %+.1f%%，达到 +25%% 目标，卖点提示", t.getName(),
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
                int priorDays = Math.max(0, lastCompleted - idx);
                double minLowAfter = Double.MAX_VALUE;
                double sumVolAfter = 0;
                for (int i = idx + 1; i <= lastCompleted; i++) {
                    minLowAfter = Math.min(minLowAfter, number(arr.get(i).path("low").asDouble()));
                    sumVolAfter += number(arr.get(i).path("volume").asDouble());
                }
                double avgVolAfter = priorDays > 0 ? sumVolAfter / priorDays : 0;
                double signalVol = number(arr.get(idx).path("volume").asDouble());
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
                boolean touched = false;
                boolean valid = false;
                if (touchIdx > 0) {
                    touched = true;
                    entryPrice = Math.min(number(arr.get(touchIdx).path("open").asDouble()), t.getStartPrice());
                    valid = entryFiltersPass(t, arr, idx, touchIdx, entryPrice);
                    if (valid) {
                        String entryDay = arr.get(touchIdx).path("day").asText("");
                        for (int i = touchIdx; i < size; i++) {
                            if (arr.get(i).path("day").asText("").compareTo(today) > 0) continue;
                            if (arr.get(i).path("day").asText("").compareTo(entryDay) >= 0
                                    && number(arr.get(i).path("close").asDouble()) > number(arr.get(i).path("open").asDouble())) {
                                yang++;
                            }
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
                        new SignalStat(touched, valid, entryPrice, yang, ma60,
                                priorDays, minLowAfter, avgVolAfter, signalVol, prevClose));
            } catch (Exception ignored) {
                // 单只失败不影响其他标的
            }
        }
        statsCache = out;
        statsCachedAt = now;
        return out;
    }

    /** 与回测一致的入场过滤：2~7 日回踩起涨点，回踩前已靠近起涨点且量能不过度萎缩。 */
    private boolean entryFiltersPass(ShortTrade t, JsonNode arr, int idx, int entryIdx, double entryPrice) {
        if (entryIdx - idx < 2) return false;
        double start = t.getStartPrice();
        double stop = t.getPrevLow();
        if (start <= 0 || stop <= 0) return false;
        double minLow = Double.MAX_VALUE;
        double sumVol = 0;
        int midDays = 0;
        for (int k = idx + 1; k < entryIdx; k++) {
            minLow = Math.min(minLow, number(arr.get(k).path("low").asDouble()));
            sumVol += number(arr.get(k).path("volume").asDouble());
            midDays++;
        }
        if (midDays < 1) return false;
        if ((minLow / start - 1) * 100 > 4.6386) return false;
        double signalVol = number(arr.get(idx).path("volume").asDouble());
        if (signalVol <= 0 || (sumVol / midDays) / signalVol * 100 < 62.5325) return false;
        double open = number(arr.get(entryIdx).path("open").asDouble());
        if ((open / stop - 1) * 100 < 1.9157) return false;
        if (entryPrice <= stop) return false;
        if ((entryPrice - stop) / entryPrice * 100 < 0.2639) return false;
        double[] ir = indexRetStats(arr.get(idx).path("day").asText(""));
        if (ir != null && (ir[0] < -0.5418 || ir[1] < -4.673)) return false;
        return true;
    }

    /** 盘中当日起涨点买点是否满足过滤（用昨日及之前 K 线 + 今日行情 open）。 */
    private boolean buyReady(ShortTrade t, SignalStat stat, Map<String, Object> q, double price) {
        if (stat.daysAfterSignal() < 1) return false;
        double start = t.getStartPrice();
        double stop = t.getPrevLow() == null ? 0 : t.getPrevLow();
        if (start <= 0 || stop <= 0) return false;
        if (stat.signalVol() <= 0 || stat.avgVolAfter() / stat.signalVol() * 100 < 62.5325) return false;
        if ((stat.minLowAfter() / start - 1) * 100 > 4.6386) return false;
        double open = number(q.get("open"));
        if (open <= 0) open = price;
        if ((open / stop - 1) * 100 < 1.9157) return false;
        double entryPrice = Math.min(open, start);
        if (entryPrice <= stop) return false;
        if ((entryPrice - stop) / entryPrice * 100 < 0.2639) return false;
        double[] ir = indexRetStats(t.getSignalDate());
        if (ir != null && (ir[0] < -0.5418 || ir[1] < -4.673)) return false;
        return true;
    }

    private volatile long idxStatsAt = 0;
    private volatile Map<String, double[]> idxStatsCache = Map.of();

    private double[] indexRetStats(String day) {
        long now = System.currentTimeMillis();
        if (idxStatsCache.isEmpty() || now - idxStatsAt > 1_800_000L) {
            try {
                String body = get(String.format(KLINE_URL, "sh000001").replace("datalen=90", "datalen=700"));
                if (body != null && !body.isBlank()) {
                    JsonNode arr = objectMapper.readTree(body);
                    Map<String, double[]> m = new HashMap<>();
                    for (int i = 0; i < arr.size(); i++) {
                        double c = number(arr.get(i).path("close").asDouble());
                        double r1 = i >= 1 && number(arr.get(i - 1).path("close").asDouble()) > 0
                                ? (c / number(arr.get(i - 1).path("close").asDouble()) - 1) * 100 : 0;
                        double r20 = i >= 20 && number(arr.get(i - 20).path("close").asDouble()) > 0
                                ? (c / number(arr.get(i - 20).path("close").asDouble()) - 1) * 100 : 0;
                        m.put(arr.get(i).path("day").asText(""), new double[]{r1, r20});
                    }
                    if (!m.isEmpty()) {
                        idxStatsCache = m;
                        idxStatsAt = now;
                    }
                }
            } catch (Exception ignored) {
            }
        }
        return idxStatsCache.get(day);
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
