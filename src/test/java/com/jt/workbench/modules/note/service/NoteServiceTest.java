package com.jt.workbench.modules.note.service;

import com.jt.workbench.modules.note.dto.NoteSecret;
import com.jt.workbench.modules.note.entity.Note;
import com.jt.workbench.modules.note.repo.NoteFolderRepository;
import com.jt.workbench.modules.note.repo.NoteRepository;
import com.jt.workbench.modules.note.util.NoteCrypto;
import io.github.jiangood.openadmin.modules.system.service.SysFileService;
import io.github.jiangood.openadmin.util.BusinessException;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;

import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class NoteServiceTest {

    private static final String PASSWORD = "note-password";
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final NoteRepository noteRepository = mock(NoteRepository.class);
    private final NoteFolderRepository noteFolderRepository = mock(NoteFolderRepository.class);
    private final SysFileService sysFileService = mock(SysFileService.class);
    private final NoteService service = new NoteService(noteRepository, noteFolderRepository, sysFileService, MAPPER);

    @Test
    void createEncryptedNoteOnlyEncryptsContent() {
        when(noteRepository.save(any(Note.class))).thenAnswer(call -> call.getArgument(0));

        Note input = new Note();
        input.setTitle("公开标题");
        input.setContentHtml("<p>敏感正文</p>");
        input.setSourceUrl("https://example.com/a");
        input.setEncrypted(true);
        input.setPassword(PASSWORD);

        Note saved = service.create(input);

        assertTrue(saved.getEncrypted());
        assertNotNull(saved.getEncryptedData());
        assertEquals("公开标题", saved.getTitle());
        assertEquals("https://example.com/a", saved.getSourceUrl());
        assertNull(saved.getContent());
        assertNull(saved.getContentHtml());
        assertNull(saved.getPassword());
        assertFalse(saved.getEncryptedData().contains("敏感正文"));

        NoteSecret secret = decrypt(saved.getEncryptedData(), PASSWORD);
        assertEquals("<p>敏感正文</p>", secret.contentHtml());
        assertEquals("敏感正文", secret.content());
    }

    @Test
    void createEncryptedNoteRequiresPassword() {
        Note input = new Note();
        input.setTitle("标题");
        input.setEncrypted(true);
        assertThrows(BusinessException.class, () -> service.create(input));
    }

    @Test
    void updateEncryptedNoteRequiresCorrectPassword() {
        Note old = encryptedNote("旧标题", "旧正文");
        when(noteRepository.findById(old.getId())).thenReturn(Optional.of(old));
        when(noteRepository.save(any(Note.class))).thenAnswer(call -> call.getArgument(0));

        Note wrong = new Note();
        wrong.setId(old.getId());
        wrong.setTitle("新标题");
        wrong.setPassword("wrong-password");
        assertThrows(BusinessException.class, () -> service.update(wrong));

        Note correct = new Note();
        correct.setId(old.getId());
        correct.setTitle("新标题");
        correct.setContentHtml("<p>新正文</p>");
        correct.setEncrypted(true);
        correct.setPassword(PASSWORD);

        Note saved = service.update(correct);
        assertEquals("新标题", saved.getTitle());
        assertNull(saved.getContentHtml());
        assertEquals("<p>新正文</p>", decrypt(saved.getEncryptedData(), PASSWORD).contentHtml());
    }

    @Test
    void updateEncryptedNoteCanChangePassword() {
        Note old = encryptedNote("标题", "正文");
        when(noteRepository.findById(old.getId())).thenReturn(Optional.of(old));
        when(noteRepository.save(any(Note.class))).thenAnswer(call -> call.getArgument(0));

        Note input = new Note();
        input.setId(old.getId());
        input.setTitle("标题");
        input.setContentHtml("<p>正文</p>");
        input.setEncrypted(true);
        input.setPassword(PASSWORD);
        input.setNewPassword("new-password");

        Note saved = service.update(input);
        assertEquals("<p>正文</p>", decrypt(saved.getEncryptedData(), "new-password").contentHtml());
        assertThrows(BusinessException.class,
                () -> NoteCrypto.decrypt(saved.getEncryptedData(), PASSWORD));
    }

    @Test
    void updatePlainNoteCanEnableEncryptionWithFormPassword() {
        Note old = new Note();
        old.setId("note-2");
        old.setTitle("旧标题");
        old.setContentHtml("<p>旧正文</p>");
        old.setContent("旧正文");
        old.setEncrypted(false);
        when(noteRepository.findById(old.getId())).thenReturn(Optional.of(old));
        when(noteRepository.save(any(Note.class))).thenAnswer(call -> call.getArgument(0));

        Note input = new Note();
        input.setId(old.getId());
        input.setTitle("旧标题");
        input.setContentHtml("<p>旧正文</p>");
        input.setEncrypted(true);
        input.setPassword(PASSWORD);

        Note saved = service.update(input);

        assertTrue(saved.getEncrypted());
        assertNotNull(saved.getEncryptedData());
        assertNull(saved.getContentHtml());
        assertEquals("<p>旧正文</p>", decrypt(saved.getEncryptedData(), PASSWORD).contentHtml());
        // 回归：不能把 null 密码转成字面量 "null" 存进密文
        assertThrows(BusinessException.class,
                () -> NoteCrypto.decrypt(saved.getEncryptedData(), "null"));
    }

    @Test
    void updatePlainNoteEnablingEncryptionRequiresPassword() {
        Note old = new Note();
        old.setId("note-3");
        old.setTitle("标题");
        old.setContentHtml("<p>正文</p>");
        old.setEncrypted(false);
        when(noteRepository.findById(old.getId())).thenReturn(Optional.of(old));
        when(noteRepository.save(any(Note.class))).thenAnswer(call -> call.getArgument(0));

        Note input = new Note();
        input.setId(old.getId());
        input.setTitle("标题");
        input.setContentHtml("<p>正文</p>");
        input.setEncrypted(true);

        assertThrows(BusinessException.class, () -> service.update(input));
    }

    @Test
    void removingEncryptionStoresPlainTextWithPassword() {
        Note old = encryptedNote("标题", "正文");
        when(noteRepository.findById(old.getId())).thenReturn(Optional.of(old));
        when(noteRepository.save(any(Note.class))).thenAnswer(call -> call.getArgument(0));

        Note input = new Note();
        input.setId(old.getId());
        input.setTitle("标题");
        input.setContentHtml("<p>正文</p>");
        input.setEncrypted(false);
        input.setPassword(PASSWORD);

        Note saved = service.update(input);
        assertFalse(saved.getEncrypted());
        assertNull(saved.getEncryptedData());
        assertEquals("标题", saved.getTitle());
        assertEquals("<p>正文</p>", saved.getContentHtml());
    }

    @Test
    void infoHidesContentAndUnlockRestoresIt() {
        Note old = encryptedNote("公开标题", "敏感正文");
        when(noteRepository.findById(old.getId()))
                .thenAnswer(call -> Optional.of(encryptedNote("公开标题", "敏感正文")));

        Note info = service.info(old.getId());
        assertTrue(info.getEncrypted());
        assertEquals("公开标题", info.getTitle());
        assertNull(info.getContent());
        assertNull(info.getContentHtml());
        assertNull(info.getEncryptedData());

        Note unlocked = service.unlock(old.getId(), PASSWORD);
        assertEquals("公开标题", unlocked.getTitle());
        assertEquals("<p>敏感正文</p>", unlocked.getContentHtml());
        assertThrows(BusinessException.class, () -> service.unlock(old.getId(), "wrong-password"));
    }

    private static Note encryptedNote(String title, String plain) {
        Note note = new Note();
        note.setId("note-1");
        note.setTitle(title);
        note.setEncrypted(true);
        NoteSecret secret = new NoteSecret(plain, "<p>" + plain + "</p>");
        try {
            note.setEncryptedData(NoteCrypto.encrypt(MAPPER.writeValueAsString(secret), PASSWORD));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
        return note;
    }

    private static NoteSecret decrypt(String cipher, String password) {
        try {
            return MAPPER.readValue(NoteCrypto.decrypt(cipher, password), NoteSecret.class);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
