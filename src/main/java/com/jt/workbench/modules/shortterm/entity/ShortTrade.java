package com.jt.workbench.modules.shortterm.entity;

import io.github.jiangood.openadmin.framework.data.BaseEntity;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import lombok.Data;

/**
 * 短线形态候选：长期盘整后首个放量涨停，等回踩起涨点买入，3~4 根阳线卖出。
 *
 * <p>只保存录入的原始数据与交易状态；距起涨点、目标价、止损幅度等派生指标
 * 全部由前端按当前行情即时计算，服务端不做行情相关的业务判断。</p>
 */
@Entity
@Table(name = "short_trade")
@Data
public class ShortTrade extends BaseEntity {

    /** 观察中 */
    public static final String STATUS_WATCHING = "WATCHING";
    /** 已买入 */
    public static final String STATUS_BOUGHT = "BOUGHT";
    /** 已卖出 */
    public static final String STATUS_SOLD = "SOLD";
    /** 已放弃 */
    public static final String STATUS_DROPPED = "DROPPED";

    /** 证券代码，如 sh600000 / sz000001 / bj430047 */
    private String code;

    private String name;

    /** 涨停日（yyyy-MM-dd），首个放量涨停当天 */
    private String signalDate;

    /** 涨停收盘价 */
    private Double limitPrice;

    /** 起涨点：涨停前横盘平台的位置，也是回踩买入参考价 */
    private Double startPrice;

    /** 涨停前一根 K 线的最低点，跌破即止损 */
    private Double prevLow;

    /** WATCHING / BOUGHT / SOLD / DROPPED */
    private String status = STATUS_WATCHING;

    /** 来源：MANUAL 手工录入 / AUTO 收盘后自动扫描 */
    private String source = "MANUAL";

    private Double buyPrice;

    private String buyDate;

    private Double sellPrice;

    private String sellDate;

    /** 买入股数（可选） */
    private Integer shares;

    @Column(columnDefinition = "TEXT")
    private String note;
}
