package com.jt.workbench.modules.note.service;

import com.jt.workbench.modules.note.dto.NoteListItem;
import com.jt.workbench.modules.note.dto.NoteSecret;
import com.jt.workbench.modules.note.entity.Note;
import com.jt.workbench.modules.note.entity.NoteAttachment;
import com.jt.workbench.modules.note.entity.NoteFolder;
import com.jt.workbench.modules.note.repo.NoteFolderRepository;
import com.jt.workbench.modules.note.repo.NoteRepository;
import com.jt.workbench.modules.note.util.NoteCrypto;
import com.jt.workbench.modules.note.util.NoteHtml;
import io.github.jiangood.openadmin.modules.system.entity.SysFile;
import io.github.jiangood.openadmin.modules.system.service.SysFileService;
import io.github.jiangood.openadmin.util.BusinessException;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * 笔记保存：维护纯文本正文，并在同一事务内确认/丢弃富文本与附件引用的临时文件。
 *
 * <p>敏感笔记使用密码加密（AES-GCM，密钥由 PBKDF2 派生）：标题、正文、附件清单与原文链接
 * 整体加密后存入 {@code encryptedData}，对应明文列置空，因此数据库中不留明文；
 * 查看、编辑、修改密码或取消加密时都必须提供密码。</p>
 */
@Service
@RequiredArgsConstructor
public class NoteService {

    /** 列表内容摘要长度（与前端表格展示长度一致，避免分页接口传输整篇正文） */
    private static final int SUMMARY_MAX_LENGTH = 80;

    private static final int PASSWORD_MIN_LENGTH = 4;
    private static final int PASSWORD_MAX_LENGTH = 128;

    private final NoteRepository noteRepository;
    private final NoteFolderRepository noteFolderRepository;
    private final SysFileService sysFileService;
    private final ObjectMapper objectMapper;

    @Transactional
    public Note create(Note input) {
        input.setId(null);
        normalize(input);
        if (input.getReadState() == null) input.setReadState(0);

        boolean encrypted = Boolean.TRUE.equals(input.getEncrypted());
        input.setEncrypted(encrypted);
        if (!encrypted) {
            input.setEncryptedData(null);
            Note saved = noteRepository.save(input);
            sysFileService.confirmTempFiles(saved);
            return clearSecrets(saved);
        }

        String password = requirePassword(firstNonBlank(input.getNewPassword(), input.getPassword()));
        // 先以明文保存以确认临时文件，随后立即加密并清空明文列；整个过程在同一事务内，明文不会提交
        Note saved = noteRepository.save(input);
        sysFileService.confirmTempFiles(saved);
        saved = noteRepository.save(lockNote(saved, password));
        return clearSecrets(saved);
    }

    @Transactional
    public Note update(Note input) {
        Note old = input == null || input.getId() == null
                ? null : noteRepository.findById(input.getId()).orElse(null);
        if (old == null) return null;

        boolean wasEncrypted = isEncrypted(old);
        String password = null;
        if (wasEncrypted) {
            password = requireInputPassword(input.getPassword());
            // 解锁旧内容后 discardTempFiles 才能找到旧图片/附件引用
            applySecret(old, readSecret(old.getEncryptedData(), password));
        }

        sysFileService.discardTempFiles(old);
        old.setTitle(input.getTitle());
        old.setFolderId(blankToNull(input.getFolderId()));
        old.setContentHtml(input.getContentHtml());
        old.setAttachments(cleanAttachments(input.getAttachments()));
        old.setSourceUrl(input.getSourceUrl());
        if (input.getReadState() != null) old.setReadState(input.getReadState());
        if (input.getCategory() != null) old.setCategory(input.getCategory());
        normalize(old);

        Boolean requested = input.getEncrypted();
        boolean targetEncrypted = requested != null ? requested : wasEncrypted;
        old.setEncrypted(targetEncrypted);

        if (targetEncrypted) {
            String targetPassword = isBlank(input.getNewPassword()) ? password : requirePassword(input.getNewPassword());
            Note saved = noteRepository.save(old);
            sysFileService.confirmTempFiles(saved);
            saved = noteRepository.save(lockNote(saved, targetPassword));
            return clearSecrets(saved);
        }

        old.setEncrypted(Boolean.FALSE);
        old.setEncryptedData(null);
        Note saved = noteRepository.save(old);
        sysFileService.confirmTempFiles(saved);
        return clearSecrets(saved);
    }

    @Transactional
    public void delete(String id) {
        Note old = id == null ? null : noteRepository.findById(id).orElse(null);
        if (old == null) return;
        // 标记正文图片与附件待清理，物理文件由临时文件清理作业删除；
        // 加密笔记无法获知附件清单，交由孤儿文件扫描兜底清理
        sysFileService.discardTempFiles(old);
        noteRepository.delete(old);
    }

    /**
     * 详情：加密笔记只返回元数据（标题等为 null），需调用 {@link #unlock(String, String)} 获取正文。
     */
    @Transactional(readOnly = true)
    public Note info(String id) {
        Note note = id == null ? null : noteRepository.findById(id).orElse(null);
        if (note == null) return null;
        // 在游离副本上脱敏，避免解密/抹除操作触碰持久化实体
        Note view = detachedCopy(note);
        if (isEncrypted(view)) {
            mask(view);
        } else {
            enrich(view);
        }
        return clearSecrets(view);
    }

    /** 用密码解锁笔记，返回带正文与附件元数据的完整内容（不回写数据库） */
    @Transactional(readOnly = true)
    public Note unlock(String id, String password) {
        Note note = id == null ? null : noteRepository.findById(id).orElse(null);
        if (note == null) return null;
        Note view = detachedCopy(note);
        if (isEncrypted(view)) {
            applySecret(view, readSecret(view.getEncryptedData(), requireInputPassword(password)));
            view.setEncryptedData(null);
        }
        enrich(view);
        return clearSecrets(view);
    }

    /** 填充目录名与附件展示元数据（info 接口使用） */
    public void enrich(Note note) {
        if (note == null) return;
        String folderId = blankToNull(note.getFolderId());
        if (folderId == null) {
            note.setFolderName(null);
        } else {
            note.setFolderName(noteFolderRepository.findById(folderId)
                    .map(NoteFolder::getName).orElse(null));
        }

        List<NoteAttachment> files = new ArrayList<>();
        for (String objectName : splitObjectNames(note.getAttachments())) {
            SysFile file = sysFileService.findByObjectName(objectName);
            String name = file != null && file.getOriginName() != null && !file.getOriginName().isBlank()
                    ? file.getOriginName() : fileNameOf(objectName);
            Long size = file == null ? null : file.getSize();
            files.add(new NoteAttachment(objectName, name, size));
        }
        note.setAttachmentFiles(files);
    }

    public NoteListItem toListItem(Note note) {
        boolean encrypted = isEncrypted(note);
        return new NoteListItem(note.getId(),
                encrypted ? null : note.getTitle(),
                note.getFolderId(),
                encrypted ? "" : NoteHtml.summary(note.getContent(), SUMMARY_MAX_LENGTH),
                note.getReadState(),
                note.getCategory(),
                note.getUpdateTime(),
                encrypted ? 0 : splitObjectNames(note.getAttachments()).size(),
                encrypted ? null : note.getSourceUrl(),
                encrypted);
    }

    public static boolean isEncrypted(Note note) {
        return note != null && Boolean.TRUE.equals(note.getEncrypted());
    }

    /** 加密笔记的只读视图：抹掉全部敏感字段与密文本身，仅保留元数据 */
    private void mask(Note note) {
        note.setTitle(null);
        note.setContent(null);
        note.setContentHtml(null);
        note.setAttachments(null);
        note.setSourceUrl(null);
        note.setEncryptedData(null);
        note.setAttachmentFiles(List.of());
    }

    /** 复制为游离实体，供解密/脱敏等只读响应使用，避免误写数据库 */
    private static Note detachedCopy(Note source) {
        Note copy = new Note();
        copy.setId(source.getId());
        copy.setCreateUser(source.getCreateUser());
        copy.setCreateTime(source.getCreateTime());
        copy.setUpdateUser(source.getUpdateUser());
        copy.setUpdateTime(source.getUpdateTime());
        copy.setTitle(source.getTitle());
        copy.setContent(source.getContent());
        copy.setContentHtml(source.getContentHtml());
        copy.setAttachments(source.getAttachments());
        copy.setFolderId(source.getFolderId());
        copy.setReadState(source.getReadState());
        copy.setCategory(source.getCategory());
        copy.setSourceType(source.getSourceType());
        copy.setSourceTopicId(source.getSourceTopicId());
        copy.setSourceUrl(source.getSourceUrl());
        copy.setEncrypted(source.getEncrypted());
        copy.setEncryptedData(source.getEncryptedData());
        return copy;
    }

    /** 富文本为主；兼容历史纯文本笔记，保存后纯文本字段始终由富文本派生 */
    private void normalize(Note note) {
        String html = note.getContentHtml();
        if ((html == null || html.isBlank()) && note.getContent() != null && !note.getContent().isBlank()) {
            html = NoteHtml.plainTextToHtml(note.getContent());
        }
        if (html != null && html.isBlank()) html = null;
        note.setContentHtml(html);
        note.setContent(NoteHtml.toPlainText(html));
        note.setAttachments(cleanAttachments(note.getAttachments()));
        note.setSourceUrl(normalizeSourceUrl(note.getSourceUrl()));
    }

    /** 明文 → 加密载荷，并清空明文列 */
    private Note lockNote(Note note, String password) {
        NoteSecret secret = new NoteSecret(note.getTitle(), note.getContent(), note.getContentHtml(),
                note.getAttachments(), note.getSourceUrl());
        String json;
        try {
            json = objectMapper.writeValueAsString(secret);
        } catch (Exception e) {
            throw new BusinessException("笔记加密失败");
        }
        note.setEncryptedData(NoteCrypto.encrypt(json, password));
        note.setEncrypted(Boolean.TRUE);
        note.setTitle(null);
        note.setContent(null);
        note.setContentHtml(null);
        note.setAttachments(null);
        note.setSourceUrl(null);
        return note;
    }

    private NoteSecret readSecret(String encryptedData, String password) {
        String plain = NoteCrypto.decrypt(encryptedData, password);
        try {
            return objectMapper.readValue(plain, NoteSecret.class);
        } catch (Exception e) {
            throw new BusinessException("笔记加密数据损坏，无法解锁");
        }
    }

    private static void applySecret(Note note, NoteSecret secret) {
        note.setTitle(secret.title());
        note.setContent(secret.content());
        note.setContentHtml(secret.contentHtml());
        note.setAttachments(secret.attachments());
        note.setSourceUrl(secret.sourceUrl());
    }

    /** 密码等提交字段不回显 */
    private static Note clearSecrets(Note note) {
        if (note != null) {
            note.setPassword(null);
            note.setNewPassword(null);
        }
        return note;
    }

    private static String requirePassword(String password) {
        String value = String.valueOf(password == null ? "" : password);
        if (value.length() < PASSWORD_MIN_LENGTH) {
            throw new BusinessException("加密密码至少 " + PASSWORD_MIN_LENGTH + " 位");
        }
        if (value.length() > PASSWORD_MAX_LENGTH) {
            throw new BusinessException("加密密码不能超过 " + PASSWORD_MAX_LENGTH + " 位");
        }
        return value;
    }

    private static String requireInputPassword(String password) {
        if (isBlank(password)) throw new BusinessException("请输入笔记密码");
        if (password.length() > PASSWORD_MAX_LENGTH) {
            throw new BusinessException("加密密码不能超过 " + PASSWORD_MAX_LENGTH + " 位");
        }
        return password;
    }

    /**
     * 原文链接：允许用户直接粘贴域名（补 https://），只保留 http(s)，避免 javascript: 等危险协议。
     */
    private static String normalizeSourceUrl(String value) {
        String url = blankToNull(value);
        if (url == null) return null;
        url = url.replaceAll("[\\s\\p{Cntrl}]", "");
        if (url.isEmpty()) return null;
        if (url.startsWith("//")) {
            url = "https:" + url;
        } else if (!url.matches("(?i)^https?://.*")) {
            url = "https://" + url;
        }
        if (url.length() > 1024) throw new BusinessException("原文链接过长");
        return url;
    }

    private static String cleanAttachments(String value) {
        List<String> list = splitObjectNames(value);
        return list.isEmpty() ? null : String.join(",", list);
    }

    private static List<String> splitObjectNames(String value) {
        Set<String> seen = new LinkedHashSet<>();
        if (value != null) {
            for (String part : value.split(",")) {
                String name = part.trim();
                if (!name.isEmpty() && !name.contains("..")) seen.add(name);
            }
        }
        return new ArrayList<>(seen);
    }

    private static String fileNameOf(String objectName) {
        int slash = objectName.lastIndexOf('/');
        return slash < 0 ? objectName : objectName.substring(slash + 1);
    }

    private static String firstNonBlank(String first, String second) {
        return isBlank(first) ? second : first;
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }
}
