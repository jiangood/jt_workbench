package com.jt.workbench.modules.shortterm.service;

import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.Charset;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 短线形态页面专用行情：按给定代码批量取新浪实时行情。
 *
 * <p>与「鱼池」的行情接口相互独立，不读写 stock_watch，也不影响既有股票功能；
 * 行情源异常时返回空列表，由前端降级显示。</p>
 */
@Service
public class ShortQuoteService {

    private static final Charset GBK = Charset.forName("GBK");
    private static final Pattern CODE = Pattern.compile("^(sh|sz|bj)\\d{6}$");
    private static final Pattern SINA_LINE = Pattern.compile("var hq_str_([a-z]{2}\\d{6})=\"([^\"]*)\";");
    private static final int MAX_CODES = 200;

    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    /** 规范化并去重代码；非法代码直接丢弃。 */
    public List<String> normalize(List<String> codes) {
        Set<String> out = new LinkedHashSet<>();
        if (codes == null) return List.of();
        for (String raw : codes) {
            if (raw == null) continue;
            String code = raw.trim().toLowerCase();
            if (CODE.matcher(code).matches()) out.add(code);
            if (out.size() >= MAX_CODES) break;
        }
        return new ArrayList<>(out);
    }

    public List<Map<String, Object>> quotes(List<String> codes) {
        List<String> valid = normalize(codes);
        if (valid.isEmpty()) return List.of();

        List<Map<String, Object>> quotes = new ArrayList<>();
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create("https://hq.sinajs.cn/list=" + String.join(",", valid)))
                    .timeout(Duration.ofSeconds(10))
                    .header("Referer", "https://finance.sina.com.cn")
                    .header("User-Agent", "Mozilla/5.0")
                    .GET()
                    .build();
            HttpResponse<byte[]> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofByteArray());
            if (resp.statusCode() != 200) return quotes;

            String body = new String(resp.body(), GBK);
            Matcher m = SINA_LINE.matcher(body);
            while (m.find()) {
                String[] f = m.group(2).split(",", -1);
                if (f.length < 32) continue;
                double prevClose = parseDouble(f[2]);
                double rawPrice = parseDouble(f[3]);
                boolean preOpen = !(rawPrice > 0);
                double price = preOpen ? prevClose : rawPrice;
                double changePct = (preOpen || prevClose <= 0) ? 0 : (price - prevClose) / prevClose * 100.0;

                Map<String, Object> q = new LinkedHashMap<>();
                q.put("code", m.group(1));
                q.put("name", f[0]);
                q.put("price", round(price));
                q.put("prevClose", round(prevClose));
                q.put("open", round(parseDouble(f[1])));
                q.put("high", round(parseDouble(f[4])));
                q.put("low", round(parseDouble(f[5])));
                q.put("changePct", round(changePct));
                q.put("preOpen", preOpen);
                q.put("time", ((f[30] == null ? "" : f[30]) + " " + (f[31] == null ? "" : f[31])).trim());
                quotes.add(q);
            }
        } catch (Exception ignored) {
            // 行情源不可用时返回已解析部分（通常为空），页面按无行情降级
        }
        return quotes;
    }

    private static double parseDouble(String s) {
        try {
            return Double.parseDouble(s.trim());
        } catch (Exception e) {
            return 0;
        }
    }

    private static Double round(double v) {
        if (!Double.isFinite(v) || v == 0) return v == 0 ? 0d : null;
        return Math.round(v * 10000d) / 10000d;
    }
}
