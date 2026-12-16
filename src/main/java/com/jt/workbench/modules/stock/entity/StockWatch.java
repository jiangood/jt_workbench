package com.jt.workbench.modules.stock.entity;

import io.github.jiangood.openadmin.framework.data.BaseEntity;
import jakarta.persistence.*;
import lombok.Data;

@Entity
@Table(name = "stock_watch")
@Data
public class StockWatch extends BaseEntity {

    /** 证券代码，如 sh600000 / sz000001 / bj430047；为空表示待确认 */
    private String code;

    private String name;

    /** 标签：逗号分隔，可同时属于多个分组（如“2年翻倍,挣钱辛苦”） */
    @Column(length = 512)
    private String tag;

    /** 控股股东 */
    private String controllingShareholder;

    /** 实际控制人 */
    private String actualController;

    /** 入场价 */
    private Double entryPrice;

    /** 重仓价 */
    private Double heavyPrice;

    /** 止盈价 1 */
    private Double tp1;

    /** 止盈价 2 */
    private Double tp2;

    /** 年初价 */
    private Double yearInit;

    /** 股息率(%)，手工维护；留空时页面与导出使用行情源自动值 */
    private Double dividendYield;

    /** 昨日涨跌幅(%)，手工维护 */
    private Double prevChg;

    /** 更新日期，如 2026-03-05 */
    private String updDate;

    private Boolean enabled = true;
}