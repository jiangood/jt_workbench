package com.jt.workbench.modules.zsxq.repo;

import com.jt.workbench.modules.zsxq.dto.ZsxqLatestTopic;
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
     * <p>“只看星主”命中星主发帖，或评论区含星主发言的帖子（{@code hasOwnerComment}）。</p>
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
                   or t.author = (select g.owner from ZsxqGroup g where g.id = t.groupId)
                   or coalesce(t.hasOwnerComment, false) = true)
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

    /** 首页卡片轻量版：只取摘要与时间，避免把 articleContent / images 等 CLOB 一起查出来。 */
    @Query("""
            select new com.jt.workbench.modules.zsxq.dto.ZsxqLatestTopic(
                t.id, t.digest, t.lastCommentTime, t.sourceCreateTime)
            from ZsxqTopic t
            where (t.columnId is null or t.columnId = '')
              and (t.visible is null or t.visible = true)
            order by t.lastCommentTime desc, t.sourceCreateTime desc
            """)
    java.util.List<ZsxqLatestTopic> findLatestMainTopics(Pageable pageable);

    /** 星球话题（不含专栏文章与软删除）总数。 */
    @Query("select count(t) from ZsxqTopic t where (t.columnId is null or t.columnId = '') "
            + "and (t.visible is null or t.visible = true)")
    long countMainTopics();

    /** 同步幂等：按星球原始帖子 ID 查找 */
    java.util.Optional<ZsxqTopic> findByTopicId(String topicId);
}
