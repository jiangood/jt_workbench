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
            ShortTrade.STATUS_WATCHING, ShortTrade.STATUS_BOUGHT,
            ShortTrade.STATUS_SOLD, ShortTrade.STATUS_DROPPED);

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

    @HasPermission("short:read")
    @GetMapping("info/{id}")
    public AjaxResult info(@PathVariable String id) {
        ShortTrade item = repository.findById(id).orElse(null);
        return item != null ? new AjaxResult().ok().data(item) : new AjaxResult();
    }

    /** 各状态数量，用于页面顶部的观察池概览。 */
    @HasPermission("short:read")
    @GetMapping("stats")
    public AjaxResult stats() {
        Map<String, Long> counts = new LinkedHashMap<>();
        Arrays.asList(ShortTrade.STATUS_WATCHING, ShortTrade.STATUS_BOUGHT,
                ShortTrade.STATUS_SOLD, ShortTrade.STATUS_DROPPED)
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
    @PostMapping("create")
    public AjaxResult create(@RequestBody ShortTrade input) {
        if (input == null) return AjaxResult.err("参数错误");
        String check = validate(input);
        if (check != null) return AjaxResult.err(check);
        input.setId(null);
        normalize(input);
        return new AjaxResult().ok().data(repository.save(input));
    }

    @HasPermission("short:manage")
    @PostMapping("update")
    public AjaxResult update(@RequestBody ShortTrade input) {
        if (input == null || input.getId() == null) return AjaxResult.err("参数错误");
        ShortTrade old = repository.findById(input.getId()).orElse(null);
        if (old == null) return AjaxResult.err("记录不存在");
        String check = validate(input);
        if (check != null) return AjaxResult.err(check);

        old.setCode(input.getCode());
        old.setName(input.getName());
        old.setSignalDate(input.getSignalDate());
        old.setLimitPrice(input.getLimitPrice());
        old.setStartPrice(input.getStartPrice());
        old.setPrevLow(input.getPrevLow());
        old.setStatus(input.getStatus());
        old.setBuyPrice(input.getBuyPrice());
        old.setBuyDate(input.getBuyDate());
        old.setSellPrice(input.getSellPrice());
        old.setSellDate(input.getSellDate());
        old.setShares(input.getShares());
        old.setNote(input.getNote());
        normalize(old);
        return new AjaxResult().ok().data(repository.save(old));
    }

    @HasPermission("short:manage")
    @PostMapping("delete")
    public AjaxResult delete(@RequestBody IdReq req) {
        String id = req == null ? null : blankToNull(req.getId());
        if (id == null) return AjaxResult.err("参数错误");
        if (repository.existsById(id)) repository.deleteById(id);
        return new AjaxResult();
    }

    private String validate(ShortTrade input) {
        if (blankToNull(input.getCode()) == null) return "请填写代码";
        if (!input.getCode().trim().toLowerCase().matches("^(sh|sz|bj)\\d{6}$")) return "代码格式应为 sh600000 / sz000001 / bj430047";
        if (blankToNull(input.getName()) == null) return "请填写名称";
        if (blankToNull(input.getSignalDate()) == null) return "请选择涨停日";
        if (input.getStartPrice() == null || input.getStartPrice() <= 0) return "请填写起涨点";
        return null;
    }

    private static void normalize(ShortTrade item) {
        item.setCode(item.getCode().trim().toLowerCase());
        item.setName(item.getName().trim());
        item.setSignalDate(item.getSignalDate().trim());
        item.setStatus(STATUSES.contains(item.getStatus()) ? item.getStatus() : ShortTrade.STATUS_WATCHING);
        if (item.getSource() == null || item.getSource().isBlank()) item.setSource("MANUAL");
        if (item.getNote() != null) item.setNote(item.getNote().trim());
    }

    private static String blankToNull(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
