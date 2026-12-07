package com.jt.workbench.modules.zsxq.repo;

import com.jt.workbench.modules.zsxq.dto.ZsxqTocItem;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.List;

public interface ZsxqTopicRepository extends JpaRepository<ZsxqTopic, String> {

    /**
     * 关键字匹配摘要、标题和专栏正文，可按专栏过滤、只看星主。
     *
     * <p>不指定 {@code columnId} 时只返回星球话题，排除归档到专栏的文章
     * （专栏内容只在专栏页展示，避免混入主信息流）。</p>
     *
     * <p>正文列映射为 CLOB，需先转换为字符串再调用 {@code lower()}；
     * 否则 Hibernate 7 会在启动校验仓库查询时因参数类型不匹配而失败。</p>
     */
    @Query("""
            select t from ZsxqTopic t
            where (:keyword is null
                   or lower(coalesce(t.digest, '')) like lower(concat('%', :keyword, '%'))
                   or lower(coalesce(t.articleTitle, '')) like lower(concat('%', :keyword, '%'))
                   or lower(cast(coalesce(t.articleContent, '') as string)) like lower(concat('%', :keyword, '%')))
              and (:columnId is null or t.columnId = :columnId)
              and (:columnId is not null or t.columnId is null or t.columnId = '')
              and (t.visible is null or t.visible = true)
              and (:ownerOnly = false
                   or t.authorId = (select g.ownerId from ZsxqGroup g where g.id = t.groupId)
                   or t.author = (select g.owner from ZsxqGroup g where g.id = t.groupId))
            """)
    Page<ZsxqTopic> search(@Param("keyword") String keyword,
                           @Param("columnId") String columnId,
                           @Param("ownerOnly") boolean ownerOnly,
                           Pageable pageable);

    /** 专栏目录：只返回标题/时间，按发布时间正序，避免带出正文。 */
    @Query("""
            select new com.jt.workbench.modules.zsxq.dto.ZsxqTocItem(
                t.id, t.articleTitle, t.sourceCreateTime)
            from ZsxqTopic t
            where t.columnId = :columnId
              and (t.visible is null or t.visible = true)
            order by t.sourceCreateTime asc, t.id asc
            """)
    List<ZsxqTocItem> findColumnToc(@Param("columnId") String columnId);

    /** 星球话题（不含专栏文章与软删除）分页：首页卡片等只读展示用。 */
    @Query("select t from ZsxqTopic t where (t.columnId is null or t.columnId = '') "
            + "and (t.visible is null or t.visible = true)")
    Page<ZsxqTopic> findMainTopics(Pageable pageable);

    /** 星球话题（不含专栏文章与软删除）总数。 */
    @Query("select count(t) from ZsxqTopic t where (t.columnId is null or t.columnId = '') "
            + "and (t.visible is null or t.visible = true)")
    long countMainTopics();

    /** 同步幂等：按星球原始帖子 ID 查找 */
    java.util.Optional<ZsxqTopic> findByTopicId(String topicId);

    // ---------- 虚拟书籍：专栏内容版本 ----------

    /** 专栏可见文章数，用于虚拟书籍版本判断 */
    @Query("select count(t) from ZsxqTopic t "
            + "where t.columnId = :columnId and (t.visible is null or t.visible = true)")
    long countColumnTopics(@Param("columnId") String columnId);

    /** 专栏最近一次内容更新时间；无文章时返回 null */
    @Query("select max(t.updateTime) from ZsxqTopic t "
            + "where t.columnId = :columnId and (t.visible is null or t.visible = true)")
    java.time.LocalDateTime maxColumnUpdateTime(@Param("columnId") String columnId);

    // ---------- 虚拟书籍：只看星主 ----------

    /** 星主信息流目录：排除专栏文章、只看星主，按发布时间正序；标题缺失时取摘要首段 */
    @Query("""
            select new com.jt.workbench.modules.zsxq.dto.ZsxqTocItem(
                t.id,
                coalesce(t.articleTitle, substring(t.digest, 1, 80)),
                t.sourceCreateTime)
            from ZsxqTopic t
            where t.groupId = :groupId
              and (t.columnId is null or t.columnId = '')
              and (t.visible is null or t.visible = true)
              and (t.authorId = (select g.ownerId from ZsxqGroup g where g.id = :groupId)
                   or t.author = (select g.owner from ZsxqGroup g where g.id = :groupId))
            order by t.sourceCreateTime asc, t.id asc
            """)
    List<ZsxqTocItem> findOwnerToc(@Param("groupId") String groupId);

    @Query("""
            select count(t) from ZsxqTopic t
            where t.groupId = :groupId
              and (t.columnId is null or t.columnId = '')
              and (t.visible is null or t.visible = true)
              and (t.authorId = (select g.ownerId from ZsxqGroup g where g.id = :groupId)
                   or t.author = (select g.owner from ZsxqGroup g where g.id = :groupId))
            """)
    long countOwnerTopics(@Param("groupId") String groupId);

    @Query("""
            select max(t.updateTime) from ZsxqTopic t
            where t.groupId = :groupId
              and (t.columnId is null or t.columnId = '')
              and (t.visible is null or t.visible = true)
              and (t.authorId = (select g.ownerId from ZsxqGroup g where g.id = :groupId)
                   or t.author = (select g.owner from ZsxqGroup g where g.id = :groupId))
            """)
    java.time.LocalDateTime maxOwnerUpdateTime(@Param("groupId") String groupId);

    // ---------- 虚拟书籍：正文归一化回填 ----------

    @Query("select t from ZsxqTopic t "
            + "where t.contentHtml is null or t.contentHtmlVersion is null "
            + "or t.contentHtmlVersion <> :version order by t.id asc")
    Page<ZsxqTopic> findNeedingContentHtml(@Param("version") int version, Pageable pageable);
}
