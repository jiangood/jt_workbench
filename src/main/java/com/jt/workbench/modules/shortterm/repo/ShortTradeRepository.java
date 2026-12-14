package com.jt.workbench.modules.shortterm.repo;

import com.jt.workbench.modules.shortterm.entity.ShortTrade;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

/** 短线形态候选仓库。 */
public interface ShortTradeRepository extends JpaRepository<ShortTrade, String> {

    @Query("""
            select t from ShortTrade t
            where (:status is null or t.status = :status)
              and (:keyword is null
                   or lower(coalesce(t.code, '')) like lower(concat('%', :keyword, '%'))
                   or lower(coalesce(t.name, '')) like lower(concat('%', :keyword, '%')))
            order by t.signalDate desc, t.createTime desc
            """)
    Page<ShortTrade> search(@Param("status") String status,
                            @Param("keyword") String keyword,
                            Pageable pageable);

    boolean existsByCodeAndSignalDate(String code, String signalDate);
}
