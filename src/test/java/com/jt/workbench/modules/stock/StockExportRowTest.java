package com.jt.workbench.modules.stock;

import com.jt.workbench.modules.stock.dto.StockExportRow;
import com.jt.workbench.modules.stock.entity.StockWatch;
import io.github.jiangood.openadmin.util.excel.ExcelTool;
import org.apache.poi.xssf.usermodel.XSSFRow;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class StockExportRowTest {

    @Test
    void exportsMaintainedColumnsWithoutMarketFields() throws Exception {
        StockWatch s = new StockWatch();
        s.setCode("sh600000");
        s.setName("浦发银行");
        s.setTag("银行,2年翻倍");
        s.setControllingShareholder("上海国际集团有限公司");
        s.setActualController("上海市国资委");
        s.setEntryPrice(10.5);
        s.setHeavyPrice(9.8);
        s.setTp1(12d);
        s.setTp2(13d);
        s.setYearInit(9d);
        s.setDividendYield(3.5);
        s.setPrevChg(1.23);
        s.setUpdDate("2026-12-04");
        s.setEnabled(false);

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ExcelTool.exportExcel(StockExportRow.class, List.of(StockExportRow.of(s)), out);

        try (XSSFWorkbook wb = new XSSFWorkbook(new ByteArrayInputStream(out.toByteArray()))) {
            XSSFSheet sheet = wb.getSheetAt(0);
            List<String> headers = new ArrayList<>();
            sheet.getRow(0).forEach(cell -> headers.add(cell.getStringCellValue()));
            assertEquals(List.of("代码", "名称", "标签", "控股股东", "实际控制人", "入场价", "重仓价", "止盈1", "止盈2", "年初价", "股息率(%)", "更新日期", "状态"), headers);

            XSSFRow row = sheet.getRow(1);
            assertEquals("sh600000", row.getCell(0).getStringCellValue());
            assertEquals("浦发银行", row.getCell(1).getStringCellValue());
            assertEquals("银行,2年翻倍", row.getCell(2).getStringCellValue());
            assertEquals("上海国际集团有限公司", row.getCell(3).getStringCellValue());
            assertEquals("上海市国资委", row.getCell(4).getStringCellValue());
            assertEquals(10.5d, row.getCell(5).getNumericCellValue(), 0.0001d);
            assertEquals(9.8d, row.getCell(6).getNumericCellValue(), 0.0001d);
            assertEquals(3.5d, row.getCell(10).getNumericCellValue(), 0.0001d);
            assertEquals("2026-12-04", row.getCell(11).getStringCellValue());
            assertEquals("停用", row.getCell(12).getStringCellValue());
        }
    }

    @Test
    void dividendYieldFallsBackToMarketValueOnlyWhenManualValueMissing() {
        StockWatch manual = new StockWatch();
        manual.setCode("sh600000");
        manual.setDividendYield(3.5);
        assertEquals(3.5d, StockExportRow.of(manual, 5.0).getDividendYield(), 0.0001d);

        StockWatch auto = new StockWatch();
        auto.setCode("sh601398");
        assertEquals(5.0d, StockExportRow.of(auto, 5.0).getDividendYield(), 0.0001d);
        assertNull(StockExportRow.of(auto).getDividendYield());
    }
}
