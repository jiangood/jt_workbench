package com.jt.workbench.modules.stock.dto;

import com.jt.workbench.modules.stock.entity.StockWatch;
import io.github.jiangood.openadmin.util.excel.ExcelColumn;
import lombok.Data;

/**
 * 鱼池导出 Excel 的行数据。
 * 只导出用户维护的持仓/计划字段，实时价格、昨日涨跌、相对价差等行情相关字段不导出。
 */
@Data
public class StockExportRow {

    @ExcelColumn(value = "代码", seq = 10)
    private String code;

    @ExcelColumn(value = "名称", seq = 20)
    private String name;

    @ExcelColumn(value = "分组", seq = 30)
    private String groupName;

    @ExcelColumn(value = "控股股东", seq = 35)
    private String controllingShareholder;

    @ExcelColumn(value = "实际控制人", seq = 36)
    private String actualController;

    @ExcelColumn(value = "入场价", seq = 40)
    private Double entryPrice;

    @ExcelColumn(value = "重仓价", seq = 50)
    private Double heavyPrice;

    @ExcelColumn(value = "止盈1", seq = 60)
    private Double tp1;

    @ExcelColumn(value = "止盈2", seq = 70)
    private Double tp2;

    @ExcelColumn(value = "年初价", seq = 80)
    private Double yearInit;

    @ExcelColumn(value = "股息率(%)", seq = 85)
    private Double dividendYield;

    @ExcelColumn(value = "更新日期", seq = 90)
    private String updDate;

    @ExcelColumn(value = "状态", seq = 100)
    private String enabled;

    public static StockExportRow of(StockWatch s) {
        return of(s, null);
    }

    /** autoDividendYield：行情源自动股息率，仅在手工值缺失时使用。 */
    public static StockExportRow of(StockWatch s, Double autoDividendYield) {
        StockExportRow row = new StockExportRow();
        row.setCode(s.getCode());
        row.setName(s.getName());
        row.setGroupName(s.getGroupName());
        row.setControllingShareholder(s.getControllingShareholder());
        row.setActualController(s.getActualController());
        row.setEntryPrice(s.getEntryPrice());
        row.setHeavyPrice(s.getHeavyPrice());
        row.setTp1(s.getTp1());
        row.setTp2(s.getTp2());
        row.setYearInit(s.getYearInit());
        row.setDividendYield(s.getDividendYield() != null ? s.getDividendYield() : autoDividendYield);
        row.setUpdDate(s.getUpdDate());
        row.setEnabled(Boolean.FALSE.equals(s.getEnabled()) ? "停用" : "启用");
        return row;
    }
}
