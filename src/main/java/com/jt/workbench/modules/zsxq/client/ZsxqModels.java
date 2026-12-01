package com.jt.workbench.modules.zsxq.client;

import java.util.List;

/**
 * 知识星球只读接口的最小模型。
 *
 * <p>所有 ID 一律使用 {@link String}：知识星球的话题/评论 ID 是 17 位以上的整数，
 * 超过 JavaScript/双精度浮点的安全整数范围（2^53），任何经过 {@code Double} 的中转都会丢精度。
 * 这里直接按字符串接收，避免“列表里是 ...420、真实帖子是 ...422”的问题。</p>
 */
public final class ZsxqModels {

    /** 问答帖话题类型（知识星球 API `type` 字段值）。 */
    public static final String TYPE_QA = "q&a";

    /** 日志里的正文/描述最多保留的字符数，避免把整篇帖子打进任务日志。 */
    private static final int LOG_TEXT_LIMIT = 120;

    private ZsxqModels() {
    }

    /** 日志展示用短文本：压掉换行、截断过长正文，null 安全。 */
    private static String brief(String text) {
        if (text == null) return "null";
        String s = text.replace('\r', ' ').replace('\n', ' ').trim();
        return s.length() <= LOG_TEXT_LIMIT ? s : s.substring(0, LOG_TEXT_LIMIT) + "…";
    }

    public static class Group {
        public String groupId;
        public String name;
        public User owner;

        public String getGroupId() {
            return groupId;
        }

        public String getName() {
            return name;
        }

        public User getOwner() {
            return owner;
        }

        @Override
        public String toString() {
            return "Group{groupId=" + groupId + ", name=" + name + ", owner=" + owner + "}";
        }
    }

    public static class User {
        public String userId;
        public String name;

        public String getUserId() {
            return userId;
        }

        public String getName() {
            return name;
        }

        @Override
        public String toString() {
            return "User{userId=" + userId + ", name=" + name + "}";
        }
    }

    public static class Column {
        public String columnId;
        public String name;
        public String description;
        public String coverUrl;
        public Integer topicsCount;
        public Statistics statistics;

        public String getColumnId() {
            return columnId;
        }

        public String getName() {
            return name;
        }

        public String getDescription() {
            return description;
        }

        public String getCoverUrl() {
            return coverUrl;
        }

        /** 专栏话题数：新版接口放在 statistics.topics_count，兼容旧的顶层字段。 */
        public int topicsCount() {
            if (statistics != null && statistics.topicsCount != null) return statistics.topicsCount;
            return topicsCount == null ? 0 : topicsCount;
        }

        @Override
        public String toString() {
            return "Column{columnId=" + columnId + ", name=" + name
                    + ", topicsCount=" + topicsCount()
                    + ", description=" + brief(description)
                    + ", coverUrl=" + brief(coverUrl) + "}";
        }
    }

    public static class Statistics {
        public Integer topicsCount;

        @Override
        public String toString() {
            return "Statistics{topicsCount=" + topicsCount + "}";
        }
    }

    public static class Topic {
        public String topicId;
        public String topicUid;
        public String type;
        public String createTime;
        public String title;
        public String content;
        public User owner;
        public Article article;
        public TalkContent talk;
        public Integer likesCount;
        public Integer commentsCount;
        public Integer rewardsCount;
        public Integer readingCount;
        public Boolean digested;
        public Boolean sticky;
        /** 问答帖（type=q&a）提问信息；非问答帖为空。 */
        public QaQuestion question;
        /** 问答帖（type=q&a）回答信息；未回答或非问答帖为空。 */
        public QaAnswer answer;
        /** 问答帖是否已回答；非问答帖为空。 */
        public Boolean answered;
        /** 问答帖被提问人；部分接口放在话题顶层（question.questionee 优先）。 */
        public User questionee;
        /** 当前登录用户对该话题的状态（点赞/收藏等）；列表接口会返回。 */
        public UserSpecific userSpecific;

        public String getTopicId() {
            return topicId;
        }

        public String getTopicUid() {
            return topicUid;
        }

        public String getType() {
            return type;
        }

        public String getCreateTime() {
            return createTime;
        }

        /** 页面/长文章列表里的标题（普通话题通常为空）。 */
        public String getTitle() {
            return title;
        }

        /** 页面/长文章列表里的正文或摘要（普通话题通常为空）。 */
        public String getContent() {
            return content;
        }

        /** 部分接口把作者放在话题顶层（专栏文章列表）。 */
        public User getOwner() {
            return owner;
        }

        /** 部分接口把长文章信息放在话题顶层。 */
        public Article getArticle() {
            return article;
        }

        public TalkContent getTalk() {
            return talk;
        }

        public Integer getLikesCount() {
            return likesCount;
        }

        public Integer getCommentsCount() {
            return commentsCount;
        }

        public Integer getRewardsCount() {
            return rewardsCount;
        }

        public Integer getReadingCount() {
            return readingCount;
        }

        public Boolean getDigested() {
            return digested;
        }

        public Boolean getSticky() {
            return sticky;
        }

        /** 问答帖（type=q&a）提问信息。 */
        public QaQuestion getQuestion() {
            return question;
        }

        /** 问答帖（type=q&a）回答信息。 */
        public QaAnswer getAnswer() {
            return answer;
        }

        /** 问答帖是否已回答。 */
        public Boolean getAnswered() {
            return answered;
        }

        /** 问答帖被提问人（话题顶层；question.questionee 优先）。 */
        public User getQuestionee() {
            return questionee;
        }

        /** 是否为问答帖（type=q&a，不区分大小写）。 */
        public boolean isQa() {
            return TYPE_QA.equalsIgnoreCase(type == null ? "" : type.trim());
        }

        public UserSpecific getUserSpecific() {
            return userSpecific;
        }

        @Override
        public String toString() {
            return "Topic{topicId=" + topicId + ", type=" + type + ", createTime=" + createTime
                    + ", title=" + brief(title)
                    + ", likesCount=" + likesCount + ", commentsCount=" + commentsCount
                    + ", readingCount=" + readingCount + ", digested=" + digested + ", sticky=" + sticky
                    + ", answered=" + answered
                    + ", owner=" + owner + ", article=" + article + ", talk=" + talk
                    + (isQa() ? ", question=" + question + ", answer=" + answer : "") + "}";
        }
    }

    /**
     * 问答帖（type=q&a）提问。
     *
     * <p>字段以知识星球真实 API 为准；未知字段忽略，缺省容忍。
     * 被提问人 {@code questionee} 可能缺失（任何人可见/自己可见等场景）。</p>
     */
    public static class QaQuestion {
        /** 提问人。 */
        public User owner;
        /** 被提问人；无指定对象时为空。 */
        public User questionee;
        /** 提问内容（与普通话题相同的文本/富文本格式）。 */
        public String text;
        /** 提问图片。 */
        public List<Image> images;
        /** 提问时间（ISO 字符串，保留源值）。 */
        public String createTime;

        public User getOwner() {
            return owner;
        }

        public User getQuestionee() {
            return questionee;
        }

        public String getText() {
            return text;
        }

        public List<Image> getImages() {
            return images;
        }

        public String getCreateTime() {
            return createTime;
        }

        @Override
        public String toString() {
            return "QaQuestion{owner=" + owner + ", questionee=" + questionee
                    + ", images=" + (images == null ? 0 : images.size())
                    + ", text=" + brief(text) + "}";
        }
    }

    /** 问答帖（type=q&a）回答。 */
    public static class QaAnswer {
        /** 回答人（通常是被提问人或星主）。 */
        public User owner;
        /** 回答内容。 */
        public String text;
        /** 回答图片。 */
        public List<Image> images;
        /** 回答时间（ISO 字符串，保留源值）。 */
        public String createTime;

        public User getOwner() {
            return owner;
        }

        public String getText() {
            return text;
        }

        public List<Image> getImages() {
            return images;
        }

        public String getCreateTime() {
            return createTime;
        }

        @Override
        public String toString() {
            return "QaAnswer{owner=" + owner
                    + ", images=" + (images == null ? 0 : images.size())
                    + ", text=" + brief(text) + "}";
        }
    }

    /** 当前登录用户对话题的状态（列表接口返回的 {@code user_specific}）。 */
    public static class UserSpecific {
        public Boolean liked;
        public Boolean subscribed;

        public Boolean getLiked() {
            return liked;
        }

        /** 是否已收藏到知识星球。 */
        public Boolean getSubscribed() {
            return subscribed;
        }

        @Override
        public String toString() {
            return "UserSpecific{liked=" + liked + ", subscribed=" + subscribed + "}";
        }
    }

    public static class TalkContent {
        public User owner;
        public String text;
        public List<Image> images;
        /** 话题附件（星球文件）；下载链接需按 file_id 另行换取。 */
        public List<TopicFile> files;
        /** 长文章：正文需另行获取，这里通常只有标题与原文链接。 */
        public Article article;

        public User getOwner() {
            return owner;
        }

        public String getText() {
            return text;
        }

        public List<Image> getImages() {
            return images;
        }

        public List<TopicFile> getFiles() {
            return files;
        }

        public Article getArticle() {
            return article;
        }

        @Override
        public String toString() {
            return "TalkContent{owner=" + owner + ", images=" + (images == null ? 0 : images.size())
                    + ", files=" + (files == null ? 0 : files.size())
                    + ", article=" + article + ", text=" + brief(text) + "}";
        }
    }

    /**
     * 话题附件元数据（API 的 {@code talk.files}）。
     *
     * <p>列表接口即可拿到；真正的下载地址需要用 {@code file_id} 调
     * {@code /v2/files/{file_id}/download_url} 换取，因此只保存元数据，下载按需进行。</p>
     */
    public static class TopicFile {
        public String fileId;
        public String name;
        public String hash;
        public Long size;
        public String createTime;
        public Integer downloadCount;

        public String getFileId() {
            return fileId;
        }

        public String getName() {
            return name;
        }

        public String getHash() {
            return hash;
        }

        public Long getSize() {
            return size;
        }

        public String getCreateTime() {
            return createTime;
        }

        public Integer getDownloadCount() {
            return downloadCount;
        }

        @Override
        public String toString() {
            return "TopicFile{fileId=" + fileId + ", name=" + brief(name) + ", size=" + size + "}";
        }
    }

    /** 文件下载地址响应：{@code resp_data.download_url}。 */
    public static class FileDownloadUrl {
        public String downloadUrl;

        public String getDownloadUrl() {
            return downloadUrl;
        }

        @Override
        public String toString() {
            return "FileDownloadUrl{downloadUrl=" + brief(downloadUrl) + "}";
        }
    }

    /** 知识星球长文章（article）元数据；正文在 articles.zsxq.com，需要登录后另行获取。 */
    public static class Article {
        public String articleId;
        public String title;
        public String articleUrl;
        /** 详情接口里长文的原文地址。 */
        public String inlineArticleUrl;
        public String summary;
        public String content;
        /** 部分详情接口把长文正文放在 article_content。 */
        public String articleContent;

        public String getArticleId() {
            return articleId;
        }

        public String getTitle() {
            return title;
        }

        public String getArticleUrl() {
            return articleUrl;
        }

        public String getInlineArticleUrl() {
            return inlineArticleUrl;
        }

        public String getSummary() {
            return summary;
        }

        public String getContent() {
            if (content != null && !content.isBlank()) return content;
            return articleContent;
        }

        /** 取可点击的原文地址：优先 article_url，其次 inline_article_url，并补全协议。 */
        public String url() {
            String url = safeUrl(articleUrl);
            return url.isEmpty() ? safeUrl(inlineArticleUrl) : url;
        }

        /** 完整正文页地址：优先 inline_article_url，其次 article_url。 */
        public String contentUrl() {
            String url = safeUrl(inlineArticleUrl);
            return url.isEmpty() ? safeUrl(articleUrl) : url;
        }

        private static String safeUrl(String value) {
            String url = value == null ? "" : value.trim();
            if (url.isEmpty()) return "";
            if (url.startsWith("//")) return "https:" + url;
            if (url.startsWith("articles.zsxq.com") || url.startsWith("file.zsxq.com")) return "https://" + url;
            return url;
        }

        @Override
        public String toString() {
            return "Article{articleId=" + articleId + ", title=" + brief(title)
                    + ", url=" + brief(url()) + "}";
        }
    }

    public static class Image {
        public String imageId;
        public String type;
        public ImageSize original;
        public ImageSize thumbnail;
        public ImageSize large;

        public String getImageId() {
            return imageId;
        }

        public String getType() {
            return type;
        }

        public ImageSize getOriginal() {
            return original;
        }

        public ImageSize getThumbnail() {
            return thumbnail;
        }

        public ImageSize getLarge() {
            return large;
        }

        /** 优先取原图，其次大图/缩略图；没有地址时返回空串。 */
        public String primaryUrl() {
            if (original != null && original.getUrl() != null && !original.getUrl().isBlank()) {
                return original.getUrl().trim();
            }
            if (large != null && large.getUrl() != null && !large.getUrl().isBlank()) {
                return large.getUrl().trim();
            }
            if (thumbnail != null && thumbnail.getUrl() != null && !thumbnail.getUrl().isBlank()) {
                return thumbnail.getUrl().trim();
            }
            return "";
        }

        @Override
        public String toString() {
            return "Image{imageId=" + imageId + ", type=" + type + ", original=" + original + "}";
        }
    }

    public static class ImageSize {
        public String url;
        public Integer width;
        public Integer height;

        public String getUrl() {
            return url;
        }

        public Integer getWidth() {
            return width;
        }

        public Integer getHeight() {
            return height;
        }

        @Override
        public String toString() {
            return "ImageSize{" + width + "x" + height + ", url=" + url + "}";
        }
    }

    public static class Comment {
        public String commentId;
        public User owner;
        public String text;
        public String createTime;
        public Integer likesCount;
        /** 是否置顶评论（评论列表接口的 with_sticky=true 会单独返回置顶评论）。 */
        public Boolean sticky;
        /** 被回复人：楼中楼回复记录此字段，顶层评论为空。 */
        public User repliee;
        /** 父评论 ID：楼中楼回复所属的顶层评论。 */
        public String parentCommentId;
        /** 评论图片（图片评论的正文 text 可能为空）。 */
        public List<Image> images;
        /** 楼中楼回复；评论列表接口把回复内嵌在顶层评论里。 */
        public List<Comment> repliedComments;

        public String getCommentId() {
            return commentId;
        }

        public User getOwner() {
            return owner;
        }

        public String getText() {
            return text;
        }

        public String getCreateTime() {
            return createTime;
        }

        public Integer getLikesCount() {
            return likesCount;
        }

        public Boolean getSticky() {
            return sticky;
        }

        public User getRepliee() {
            return repliee;
        }

        public String getParentCommentId() {
            return parentCommentId;
        }

        public List<Image> getImages() {
            return images;
        }

        public List<Comment> getRepliedComments() {
            return repliedComments;
        }

        @Override
        public String toString() {
            return "Comment{commentId=" + commentId + ", owner=" + owner + ", createTime=" + createTime
                    + ", likesCount=" + likesCount + ", images=" + (images == null ? 0 : images.size())
                    + ", replies=" + (repliedComments == null ? 0 : repliedComments.size())
                    + ", text=" + brief(text) + "}";
        }
    }

    // ---------- resp_data 外壳 ----------

    public static class GroupPage {
        public List<Group> groups;

        @Override
        public String toString() {
            return "GroupPage{groups=" + (groups == null ? 0 : groups.size()) + "}";
        }
    }

    public static class TopicPage {
        public List<Topic> topics;

        @Override
        public String toString() {
            return "TopicPage{topics=" + (topics == null ? 0 : topics.size()) + "}";
        }
    }

    public static class CommentPage {
        public List<Comment> comments;
        /** 置顶评论（with_sticky=true 时单独返回）。 */
        public List<Comment> stickyComments;

        @Override
        public String toString() {
            return "CommentPage{comments=" + (comments == null ? 0 : comments.size())
                    + ", sticky=" + (stickyComments == null ? 0 : stickyComments.size()) + "}";
        }
    }

    public static class ColumnPage {
        public List<Column> columns;

        @Override
        public String toString() {
            return "ColumnPage{columns=" + (columns == null ? 0 : columns.size()) + "}";
        }
    }

    public static class TopicDetail {
        public Topic topic;

        @Override
        public String toString() {
            return "TopicDetail{topic=" + topic + "}";
        }
    }
}
