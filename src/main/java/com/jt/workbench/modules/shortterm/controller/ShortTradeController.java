package com.jt.workbench.modules.shortterm.controller;

import com.jt.workbench.modules.shortterm.entity.ShortTrade;
import com.jt.workbench.modules.shortterm.repo.ShortTradeRepository;
import com.jt.workbench.modules.shortterm.service.ShortQuoteService;
import com.jt.workbench.modules.shortterm.service.ShortScanService;
import com.jt.workbench.modules.shortterm.service.ShortSignalService;
import io.github.jiangood.openadmin.framework.perm.HasPermission;
import io.github.jiangood.openadmin.util.dto.AjaxResult;
import io.github.jiangood.openadmin.util.dto.IdReq;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;
import org.springframework.data.web.PageableDefault;
import org.springframework.web.bind.annotation.*;

import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeParseException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 短线形态工作台：候选池增删改查 + 专用行情。
 *
 * <p>与「鱼池」（stock）完全独立：单独的表 {@code short_trade}、单独的权限码
 * {@code short:read}/{@code short:manage}，不修改既有股票接口与数据。</p>
 */
@RestController
@RequestMapping("admin/short")
public class ShortTradeController {

    private static final Set<String> STATUSES = Set.of(
            ShortTrade.STATUS_WATCHING, ShortTrade.STATUS_DROPPED);

    @Autowired
    private ShortTradeRepository repository;

    @Autowired
    private ShortQuoteService quoteService;

    @Autowired
    private ShortScanService scanService;

    @Autowired
    private ShortSignalService signalService;

    @HasPermission("short:read")
    @PostMapping("page")
    public AjaxResult page(@PageableDefault(sort = "signalDate", direction = Sort.Direction.DESC, size = 50) Pageable pageable,
                           @RequestParam(required = false) String status,
                           @RequestParam(required = false) String keyword) {
        Page<ShortTrade> page = repository.search(blankToNull(status), blankToNull(keyword), pageable);
        return new AjaxResult().ok().data(page);
    }

    /** 各状态数量，用于页面顶部的观察池概览。 */
    @HasPermission("short:read")
    @GetMapping("stats")
    public AjaxResult stats() {
        Map<String, Long> counts = new LinkedHashMap<>();
        Arrays.asList(ShortTrade.STATUS_WATCHING, ShortTrade.STATUS_DROPPED)
                .forEach(status -> counts.put(status, 0L));
        repository.findAll().forEach(item -> {
            String status = STATUSES.contains(item.getStatus()) ? item.getStatus() : ShortTrade.STATUS_WATCHING;
            counts.merge(status, 1L, Long::sum);
        });
        return new AjaxResult().ok().data(counts);
    }

    /** 批量行情：仅接受 sh/sz/bj + 6 位代码，非法代码忽略。 */
    @HasPermission("short:read")
    @GetMapping("quote")
    public AjaxResult quote(@RequestParam(required = false) String codes) {
        List<String> list = codes == null || codes.isBlank()
                ? List.of() : Arrays.stream(codes.split(",")).map(String::trim).toList();
        return new AjaxResult().ok().data(Map.of("quotes", quoteService.quotes(list)));
    }

    /** 盘中买卖点信号（回踩买点、跌破止损、阳线数量、目标涨幅）。 */
    @HasPermission("short:read")
    @GetMapping("signals")
    public AjaxResult signals() {
        return new AjaxResult().ok().data(signalService.signals());
    }

    /** 倒查：复算某个历史交易日的首板形态，并给出随后 10 个交易日的走势。 */
    @HasPermission("short:read")
    @PostMapping("lookup")
    public AjaxResult lookup(@RequestParam String date) {
        try {
            LocalDate day = LocalDate.parse(date);
            if (day.isAfter(LocalDate.now(ZoneId.of("Asia/Shanghai")))) {
                return AjaxResult.err("不能倒查未来日期");
            }
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("date", date);
            data.put("rows", scanService.lookup(day));
            return new AjaxResult().ok().data(data);
        } catch (DateTimeParseException e) {
            return AjaxResult.err("日期格式应为 yyyy-MM-dd");
        } catch (Exception e) {
            return AjaxResult.err("倒查失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    /** 按个股倒查：给定代码与日期，用日 K 复核形态并统计随后走势。 */
    @HasPermission("short:read")
    @PostMapping("lookup-stock")
    public AjaxResult lookupStock(@RequestParam String code, @RequestParam String date) {
        try {
            LocalDate day = LocalDate.parse(date);
            if (day.isAfter(LocalDate.now(ZoneId.of("Asia/Shanghai")))) {
                return AjaxResult.err("不能倒查未来日期");
            }
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("code", code);
            data.put("date", date);
            data.put("row", scanService.lookupStock(code, day));
            return new AjaxResult().ok().data(data);
        } catch (DateTimeParseException e) {
            return AjaxResult.err("日期格式应为 yyyy-MM-dd");
        } catch (IllegalArgumentException e) {
            return AjaxResult.err(e.getMessage());
        } catch (Exception e) {
            return AjaxResult.err("倒查失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    /** 批量迷你走势（表格单元格用）。 */
    @HasPermission("short:read")
    @GetMapping("kline-batch")
    public AjaxResult klineBatch(@RequestParam(required = false) String codes,
                                 @RequestParam(defaultValue = "40") int days) {
        List<String> list = codes == null || codes.isBlank()
                ? List.of() : Arrays.stream(codes.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
        return new AjaxResult().ok().data(scanService.klineBatch(list, days));
    }

    /** 最近交易日列表，前端按交易日计算“第 N 天”。 */
    @HasPermission("short:read")
    @GetMapping("calendar")
    public AjaxResult calendar(@RequestParam(defaultValue = "90") int days) {
        return new AjaxResult().ok().data(scanService.tradingDays(Math.max(10, Math.min(days, 300))));
    }

    /** K 线数据（含 MA40/MA60），用于页面内嵌图表。 */
    @HasPermission("short:read")
    @GetMapping("kline")
    public AjaxResult kline(@RequestParam String code, @RequestParam(defaultValue = "120") int days) {
        try {
            return new AjaxResult().ok().data(scanService.kline(code, days));
        } catch (IllegalArgumentException e) {
            return AjaxResult.err(e.getMessage());
        } catch (Exception e) {
            return AjaxResult.err("行情获取失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    /** 手动清理过期信号（7 个交易日未回踩起涨点）。 */
    @HasPermission("short:manage")
    @PostMapping("expire")
    public AjaxResult expire() {
        return new AjaxResult().ok().data(Map.of("expired", scanService.expireStale()));
    }

    /** 全市场回测（异步）：遍历全部 A 股日 K，适合跨月区间。 */
    @HasPermission("short:read")
    @PostMapping("backtest-full")
    public AjaxResult backtestFull(@RequestParam String from, @RequestParam String to,
                                   @RequestParam(defaultValue = "0") int limit,
                                   @RequestParam(required = false) String codes,
                                   @RequestParam(defaultValue = "false") boolean strict,
                                   @RequestParam(required = false) String variant) {
        try {
            LocalDate start = LocalDate.parse(from);
            LocalDate end = LocalDate.parse(to);
            if (start.isAfter(end)) return AjaxResult.err("开始日期不能晚于结束日期");
            if (end.isAfter(LocalDate.now(ZoneId.of("Asia/Shanghai")))) return AjaxResult.err("结束日期不能是未来");
            List<String> codeList = codes == null || codes.isBlank()
                    ? List.of() : Arrays.stream(codes.split(",")).map(String::trim).filter(x -> !x.isEmpty()).toList();
            return new AjaxResult().ok().data(scanService.startFullBacktest(start, end, limit, codeList, strict, variant));
        } catch (DateTimeParseException e) {
            return AjaxResult.err("日期格式应为 yyyy-MM-dd");
        } catch (Exception e) {
            return AjaxResult.err("回测失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    @HasPermission("short:read")
    @GetMapping("backtest-full-status")
    public AjaxResult backtestFullStatus() {
        return new AjaxResult().ok().data(scanService.fullBacktestStatus());
    }

    /** 开始区间回测（异步）：逐日找首板形态并模拟买卖。 */
    @HasPermission("short:read")
    @PostMapping("backtest")
    public AjaxResult backtest(@RequestParam String from, @RequestParam String to) {
        try {
            LocalDate start = LocalDate.parse(from);
            LocalDate end = LocalDate.parse(to);
            if (start.isAfter(end)) return AjaxResult.err("开始日期不能晚于结束日期");
            if (end.isAfter(LocalDate.now(ZoneId.of("Asia/Shanghai")))) return AjaxResult.err("结束日期不能是未来");
            if (start.plusDays(180).isBefore(end)) return AjaxResult.err("回测区间最长 180 天");
            return new AjaxResult().ok().data(scanService.startBacktest(start, end));
        } catch (DateTimeParseException e) {
            return AjaxResult.err("日期格式应为 yyyy-MM-dd");
        } catch (Exception e) {
            return AjaxResult.err("回测失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    @HasPermission("short:read")
    @GetMapping("backtest-status")
    public AjaxResult backtestStatus() {
        return new AjaxResult().ok().data(scanService.backtestStatus());
    }

    /** 触发一次收盘后自动扫描（异步，立即返回当前状态）。 */
    @HasPermission("short:manage")
    @PostMapping("scan")
    public AjaxResult scan() {
        return new AjaxResult().ok().data(scanService.startAsync());
    }

    /** 扫描进度 / 上次结果。 */
    @HasPermission("short:read")
    @GetMapping("scan-status")
    public AjaxResult scanStatus() {
        return new AjaxResult().ok().data(scanService.status());
    }

    @HasPermission("short:manage")
    @PostMapping("delete")
    public AjaxResult delete(@RequestBody IdReq req) {
        String id = req == null ? null : blankToNull(req.getId());
        if (id == null) return AjaxResult.err("参数错误");
        if (repository.existsById(id)) repository.deleteById(id);
        return new AjaxResult();
    }

    private static String blankToNull(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
