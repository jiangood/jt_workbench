package com.jt.workbench.modules.shortterm.repo;

import com.jt.workbench.modules.shortterm.entity.ShortKlineCache;
import org.springframework.data.jpa.repository.JpaRepository;

/** 全市场回测日 K 缓存仓库。 */
public interface ShortKlineCacheRepository extends JpaRepository<ShortKlineCache, String> {
}
