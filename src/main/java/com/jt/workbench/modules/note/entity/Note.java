package com.jt.workbench.modules.note.entity;

import io.github.jiangood.openadmin.framework.data.BaseEntity;
import io.github.jiangood.openadmin.framework.file.FileField;
import jakarta.persistence.*;
import lombok.Data;

import java.util.List;

@Entity
@Table(name = "note")
@Data
public class Note extends BaseEntity {

    private String title;

    /**
     * 正文的纯文本索引列（不是独立可编辑的正文，前端没有对应输入框）。
     *
     * <p>由 {@link #contentHtml} 在保存时经 {@code NoteHtml.toPlainText} 派生，只用于列表摘要
     * 与关键字搜索，避免每次查询都解析 HTML。加密笔记必须与 contentHtml 一起进密文：
     * 否则这里会残留可直接阅读的正文全文。</p>
     */
    @Column(columnDefinition = "TEXT")
    private String content;

    /**
     * 富文本正文（HTML），正文的唯一编辑入口（编辑页「正文」字段）。
     *
     * <p>其中引用的图片会由框架标记为笔记关联文件；保存时派生 {@link #content} 作为索引列。</p>
     */
    @Lob
    @FileField(html = true)
    private String contentHtml;

    /** 附件：逗号分隔的 objectName 列表（框架 FieldUploadFile 约定） */
    @Lob
    @FileField
    private String attachments;

    private String folderId;

    private Integer readState = 0; // 0未读 1阅读中 2已读

    private Integer category; // 分类自由文本

    /** 来源类型：目前仅 zsxq（由知识星球话题转来的笔记），手工新建为空 */
    private String sourceType;

    /** 来源话题 ID，用于避免同一帖子重复转笔记 */
    private String sourceTopicId;

    /** 来源链接（原文地址） */
    @Column(length = 1024)
    private String sourceUrl;

    /** 是否加密笔记：加密后正文（content/contentHtml）只存在于 encryptedData 中 */
    private Boolean encrypted = Boolean.FALSE;

    /** 正文加密载荷（AES-GCM，密码派生密钥），密码本身不落库 */
    @Lob
    private String encryptedData;

    /** 提交用：解锁或校验当前密码（不落库） */
    @Transient
    private String password;

    /** 提交用：设置或修改加密密码，留空表示沿用原密码（不落库） */
    @Transient
    private String newPassword;

    /** 详情展示用：目录名称（不落库） */
    @Transient
    private String folderName;

    /** 详情展示用：附件元数据（不落库） */
    @Transient
    private List<NoteAttachment> attachmentFiles;
}