package com.jt.workbench.modules.note.service;

import com.jt.workbench.modules.note.dto.NoteListItem;
import com.jt.workbench.modules.note.entity.Note;
import com.jt.workbench.modules.note.repo.NoteFolderRepository;
import com.jt.workbench.modules.note.repo.NoteRepository;
import io.github.jiangood.openadmin.modules.system.service.SysFileService;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;

import java.time.LocalDateTime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.mockito.Mockito.mock;

class NoteServiceListItemTest {

    private final NoteService noteService = new NoteService(
            mock(NoteRepository.class),
            mock(NoteFolderRepository.class),
            mock(SysFileService.class),
            mock(ObjectMapper.class));

    @Test
    void listItemCarriesFriendlyUpdateTime() {
        Note note = note("买菜清单");
        note.setUpdateTime(LocalDateTime.now().minusMinutes(5));

        NoteListItem item = noteService.toListItem(note);

        assertEquals("5分钟前", item.updateTimeText());
    }

    @Test
    void listItemFallsBackWhenUpdateTimeMissing() {
        NoteListItem item = noteService.toListItem(note("未保存过"));

        assertNull(item.updateTimeText());
        assertNull(item.updateTime());
    }

    private static Note note(String title) {
        Note note = new Note();
        note.setId("note-1");
        note.setTitle(title);
        note.setContent("正文");
        note.setEncrypted(false);
        return note;
    }
}
