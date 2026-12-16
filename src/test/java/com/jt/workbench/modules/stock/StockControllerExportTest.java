package com.jt.workbench.modules.stock;

import com.jt.workbench.modules.stock.controller.StockController;
import com.jt.workbench.modules.stock.entity.StockWatch;
import com.jt.workbench.modules.stock.repo.StockWatchRepository;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class StockControllerExportTest {

    @Test
    void exportFiltersRowsAndWritesXlsx() throws Exception {
        StockWatch bank = watch("sh600000", "浦发银行", "银行");
        StockWatch liquor = watch("sz000858", "五粮液", "白酒");

        StockWatchRepository repo = mock(StockWatchRepository.class);
        when(repo.findAll(any(org.springframework.data.domain.Sort.class))).thenReturn(List.of(bank, liquor));

        StockController controller = new StockController();
        ReflectionTestUtils.setField(controller, "stockWatchRepository", repo);

        MockHttpServletResponse response = new MockHttpServletResponse();
        controller.export("银行", null, response);

        assertEquals("application/vnd.ms-excel;charset=utf-8", response.getContentType());
        String disposition = response.getHeader("Content-Disposition");
        assertTrue(disposition != null && disposition.contains(".xlsx"));

        try (XSSFWorkbook wb = new XSSFWorkbook(new ByteArrayInputStream(response.getContentAsByteArray()))) {
            XSSFSheet sheet = wb.getSheetAt(0);
            assertEquals(1, sheet.getLastRowNum());
            assertEquals("sh600000", sheet.getRow(1).getCell(0).getStringCellValue());
        }
    }

    @Test
    void exportAppliesKeywordOnNameOrCode() throws Exception {
        StockWatch bank = watch("sh600000", "浦发银行", "银行");
        StockWatch liquor = watch("sz000858", "五粮液", "白酒");

        StockWatchRepository repo = mock(StockWatchRepository.class);
        when(repo.findAll(any(org.springframework.data.domain.Sort.class))).thenReturn(List.of(bank, liquor));

        StockController controller = new StockController();
        ReflectionTestUtils.setField(controller, "stockWatchRepository", repo);

        MockHttpServletResponse byCode = new MockHttpServletResponse();
        controller.export(null, "000858", byCode);
        try (XSSFWorkbook wb = new XSSFWorkbook(new ByteArrayInputStream(byCode.getContentAsByteArray()))) {
            XSSFSheet sheet = wb.getSheetAt(0);
            assertEquals(1, sheet.getLastRowNum());
            assertEquals("sz000858", sheet.getRow(1).getCell(0).getStringCellValue());
        }

        MockHttpServletResponse byName = new MockHttpServletResponse();
        controller.export(null, "浦发", byName);
        try (XSSFWorkbook wb = new XSSFWorkbook(new ByteArrayInputStream(byName.getContentAsByteArray()))) {
            XSSFSheet sheet = wb.getSheetAt(0);
            assertEquals(1, sheet.getLastRowNum());
            assertEquals("sh600000", sheet.getRow(1).getCell(0).getStringCellValue());
        }
    }

    @Test
    void exportMatchesExactTagAmongMultipleTags() throws Exception {
        StockWatch bank = watch("sh600000", "浦发银行", "银行,2年翻倍（26年3月）");
        StockWatch liquor = watch("sz000858", "五粮液", "白酒");

        StockWatchRepository repo = mock(StockWatchRepository.class);
        when(repo.findAll(any(org.springframework.data.domain.Sort.class))).thenReturn(List.of(bank, liquor));

        StockController controller = new StockController();
        ReflectionTestUtils.setField(controller, "stockWatchRepository", repo);

        MockHttpServletResponse response = new MockHttpServletResponse();
        controller.export("2年翻倍（26年3月）", null, response);
        try (XSSFWorkbook wb = new XSSFWorkbook(new ByteArrayInputStream(response.getContentAsByteArray()))) {
            XSSFSheet sheet = wb.getSheetAt(0);
            assertEquals(1, sheet.getLastRowNum());
            assertEquals("sh600000", sheet.getRow(1).getCell(0).getStringCellValue());
        }
    }

    private static StockWatch watch(String code, String name, String tag) {
        StockWatch s = new StockWatch();
        s.setCode(code);
        s.setName(name);
        s.setTag(tag);
        s.setEntryPrice(10d);
        s.setEnabled(true);
        return s;
    }
}
