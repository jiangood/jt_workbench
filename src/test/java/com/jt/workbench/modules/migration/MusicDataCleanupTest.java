package com.jt.workbench.modules.migration;

import io.github.jiangood.openadmin.framework.spi.FileOperator;
import io.github.jiangood.openadmin.modules.system.entity.SysFile;
import io.github.jiangood.openadmin.modules.system.repository.SysFileRepository;
import io.github.jiangood.openadmin.modules.system.service.SysFileService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.IOException;
import java.util.Optional;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class MusicDataCleanupTest {

    private JdbcTemplate jdbc;
    private FileOperator fileOperator;
    private SysFileService sysFileService;
    private SysFileRepository sysFileRepository;
    private MusicDataCleanup cleanup;

    @BeforeEach
    void setUp() {
        DriverManagerDataSource dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:music-cleanup-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1",
                "sa", "");
        jdbc = new JdbcTemplate(dataSource);
        jdbc.execute("create table music (id varchar(64) primary key, file_path varchar(512))");
        jdbc.execute("create table sys_file (id varchar(64) primary key, file_object_name varchar(512), join_table varchar(64))");

        fileOperator = mock(FileOperator.class);
        sysFileService = mock(SysFileService.class);
        sysFileRepository = mock(SysFileRepository.class);
        cleanup = new MusicDataCleanup(jdbc, fileOperator, sysFileService, sysFileRepository);
    }

    @Test
    void deletesAudioFilesAndDropsTable() throws IOException {
        jdbc.update("insert into music (id, file_path) values (?, ?)", "1", "public/music/a.mp3");
        jdbc.update("insert into music (id, file_path) values (?, ?)", "2", "private/music/b.mp3");
        jdbc.update("insert into music (id, file_path) values (?, ?)", "3", null);
        when(fileOperator.exist("public/music/a.mp3")).thenReturn(true);
        when(fileOperator.exist("private/music/b.mp3")).thenReturn(true);

        cleanup.run(null);

        verify(fileOperator).delete("public/music/a.mp3");
        verify(fileOperator).delete("private/music/b.mp3");
        assertThrows(Exception.class, () -> jdbc.queryForList("select * from music"));
    }

    @Test
    void keepsTableWhenFileDeletionFails() throws IOException {
        jdbc.update("insert into music (id, file_path) values (?, ?)", "1", "public/music/a.mp3");
        when(fileOperator.exist("public/music/a.mp3")).thenReturn(true);
        doThrow(new IOException("boom")).when(fileOperator).delete("public/music/a.mp3");

        cleanup.run(null);

        assertEquals(1, jdbc.queryForList("select * from music").size());
    }

    @Test
    void deletesFilesJoinedToMusicRecords() throws IOException {
        jdbc.update("insert into sys_file (id, file_object_name, join_table) values (?, ?, ?)",
                "f1", "public/music/cover.jpg", "music");
        SysFile file = new SysFile();
        file.setId("f1");
        file.setObjectName("public/music/cover.jpg");
        when(sysFileRepository.findById("f1")).thenReturn(Optional.of(file));
        when(fileOperator.exist("public/music/cover.jpg")).thenReturn(true);
        when(sysFileService.deleteFileInternal(file)).thenReturn(true);

        cleanup.run(null);

        verify(sysFileService).deleteFileInternal(file);
        assertThrows(Exception.class, () -> jdbc.queryForList("select * from music"));
    }

    @Test
    void skipsWhenTableAlreadyGone() throws IOException {
        jdbc.execute("drop table music");

        cleanup.run(null);

        verify(fileOperator, never()).delete(anyString());
    }
}
