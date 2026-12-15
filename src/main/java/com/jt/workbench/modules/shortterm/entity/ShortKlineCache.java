package com.jt.workbench.modules.shortterm.entity;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Lob;
import jakarta.persistence.Table;
import lombok.Data;

/**
 * 全市场回测用的日 K 缓存（每只股票一行）。
 *
 * <p>payload 为 gzip + base64 的 CSV 日 K，避免 5000+ 只股票反复请求行情源；
 * 覆盖回测所需交易日时直接复用，缺失较新交易日后重新拉取（默认至少 12 小时内有效）。</p>
 */
@Entity
@Table(name = "short_kline_cache")
@Data
public class ShortKlineCache {

    /** 证券代码，如 sz002226 */
    @Id
    @Column(length = 32)
    private String symbol;

    /** 拉取时间（epoch 毫秒） */
    private Long fetchedAt;

    @Lob
    private String payload;
}
