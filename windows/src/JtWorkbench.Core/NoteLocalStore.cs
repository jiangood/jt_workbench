using Microsoft.Data.Sqlite;

namespace JtWorkbench.Core;

/// <summary>
/// 笔记本地 SQLite 缓存/索引：由网盘「笔记/.jt/index.json + *.md」同步生成，
/// 支持离线打开与本地搜索；网盘仍是真源，可随时清空后重建。
/// </summary>
public sealed class NoteLocalStore
{
    private readonly string _connectionString;
    private readonly object _lock = new();

    public NoteLocalStore(string dbPath)
    {
        if (string.IsNullOrWhiteSpace(dbPath)) throw new ArgumentException("数据库路径不能为空", nameof(dbPath));
        var dir = Path.GetDirectoryName(dbPath);
        if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir!);
        _connectionString = "Data Source=" + dbPath;
        Initialize();
    }

    private SqliteConnection Open()
    {
        var conn = new SqliteConnection(_connectionString);
        conn.Open();
        return conn;
    }

    private void Initialize()
    {
        lock (_lock)
        {
            using var conn = Open();
            using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = @"CREATE TABLE IF NOT EXISTS folders (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL
                )";
                cmd.ExecuteNonQuery();
            }
            using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = @"CREATE TABLE IF NOT EXISTS notes (
                    id TEXT PRIMARY KEY,
                    title TEXT,
                    content TEXT,
                    folder_id TEXT,
                    folder_name TEXT,
                    encrypted INTEGER DEFAULT 0,
                    starred INTEGER DEFAULT 0,
                    deleted_at TEXT,
                    update_time TEXT,
                    create_time TEXT
                )";
                cmd.ExecuteNonQuery();
            }
            using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = @"CREATE TABLE IF NOT EXISTS kv (
                    key TEXT PRIMARY KEY,
                    value TEXT
                )";
                cmd.ExecuteNonQuery();
            }
        }
    }

    private static void AddParam(SqliteCommand cmd, string name, object? value)
    {
        cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
    }

    public bool HasSnapshot()
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT (SELECT COUNT(*) FROM notes) + (SELECT COUNT(*) FROM folders)";
            return Convert.ToInt32(cmd.ExecuteScalar()) > 0;
        }
    }

    public string? IndexUpdatedAt()
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT value FROM kv WHERE key = @key";
            AddParam(cmd, "@key", KeyIndexUpdatedAt);
            var value = cmd.ExecuteScalar();
            return value is null || value == DBNull.Value ? null : Convert.ToString(value);
        }
    }

    public void SetIndexUpdatedAt(string? value)
    {
        lock (_lock)
        {
            using var conn = Open();
            SetMeta(conn, KeyIndexUpdatedAt, value);
        }
    }

    private static void SetMeta(SqliteConnection conn, string key, string? value)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO kv(key, value) VALUES(@key, @value) " +
                          "ON CONFLICT(key) DO UPDATE SET value = excluded.value";
        AddParam(cmd, "@key", key);
        AddParam(cmd, "@value", value ?? "");
        cmd.ExecuteNonQuery();
    }

    public void ReplaceSnapshot(IEnumerable<NoteFolder> folders, IEnumerable<NoteItem> notes, string? indexUpdatedAt)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var tx = conn.BeginTransaction();
            using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "DELETE FROM folders; DELETE FROM notes;";
                cmd.ExecuteNonQuery();
            }
            foreach (var folder in folders)
            {
                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = "INSERT OR REPLACE INTO folders(id, name) VALUES(@id, @name)";
                AddParam(cmd, "@id", folder.Id);
                AddParam(cmd, "@name", string.IsNullOrWhiteSpace(folder.Name) ? "未命名文件夹" : folder.Name);
                cmd.ExecuteNonQuery();
            }
            foreach (var note in notes) InsertNote(conn, tx, note);
            SetMeta(conn, KeyIndexUpdatedAt, indexUpdatedAt);
            tx.Commit();
        }
    }

    public void ReplaceFolders(IEnumerable<NoteFolder> folders)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var tx = conn.BeginTransaction();
            using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "DELETE FROM folders";
                cmd.ExecuteNonQuery();
            }
            foreach (var folder in folders)
            {
                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = "INSERT OR REPLACE INTO folders(id, name) VALUES(@id, @name)";
                AddParam(cmd, "@id", folder.Id);
                AddParam(cmd, "@name", string.IsNullOrWhiteSpace(folder.Name) ? "未命名文件夹" : folder.Name);
                cmd.ExecuteNonQuery();
            }
            tx.Commit();
        }
    }

    public void UpsertNote(NoteItem note)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var tx = conn.BeginTransaction();
            InsertNote(conn, tx, note);
            tx.Commit();
        }
    }

    private static void InsertNote(SqliteConnection conn, SqliteTransaction tx, NoteItem note)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = @"INSERT INTO notes(id, title, content, folder_id, folder_name, encrypted, starred,
                deleted_at, update_time, create_time)
            VALUES(@id, @title, @content, @folder_id, @folder_name, @encrypted, @starred, @deleted_at, @update_time, @create_time)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title, content = excluded.content, folder_id = excluded.folder_id,
                folder_name = excluded.folder_name, encrypted = excluded.encrypted, starred = excluded.starred,
                deleted_at = excluded.deleted_at, update_time = excluded.update_time, create_time = excluded.create_time";
        AddParam(cmd, "@id", note.Id);
        AddParam(cmd, "@title", string.IsNullOrWhiteSpace(note.Title) ? "无标题笔记" : note.Title);
        AddParam(cmd, "@content", note.Content ?? "");
        AddParam(cmd, "@folder_id", note.FolderId);
        AddParam(cmd, "@folder_name", note.FolderName);
        AddParam(cmd, "@encrypted", note.Encrypted ? 1 : 0);
        AddParam(cmd, "@starred", note.Starred ? 1 : 0);
        AddParam(cmd, "@deleted_at", note.DeletedAt);
        AddParam(cmd, "@update_time", note.UpdateTime);
        AddParam(cmd, "@create_time", note.CreateTime);
        cmd.ExecuteNonQuery();
    }

    public List<NoteFolder> Folders()
    {
        lock (_lock)
        {
            var result = new List<NoteFolder>();
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT id, name FROM folders ORDER BY name COLLATE NOCASE";
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                result.Add(new NoteFolder
                {
                    Id = reader.GetString(0),
                    Name = reader.IsDBNull(1) || string.IsNullOrWhiteSpace(reader.GetString(1)) ? "未命名文件夹" : reader.GetString(1),
                });
            }
            return result;
        }
    }

    public List<NoteItem> QueryNotes(bool trash = false, bool starred = false, string? keyword = null, string? folderId = null)
    {
        lock (_lock)
        {
            var where = new List<string> { trash ? "deleted_at IS NOT NULL" : "deleted_at IS NULL" };
            var result = new List<NoteItem>();
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            if (starred) where.Add("starred = 1");
            if (!string.IsNullOrWhiteSpace(folderId))
            {
                if (folderId == "none")
                {
                    where.Add("(folder_id IS NULL OR folder_id = '')");
                }
                else
                {
                    where.Add("folder_id = @folder_id");
                    AddParam(cmd, "@folder_id", folderId);
                }
            }
            if (!string.IsNullOrWhiteSpace(keyword))
            {
                where.Add("(title LIKE @kw ESCAPE '\\' OR content LIKE @kw ESCAPE '\\')");
                var escaped = keyword!.Trim().Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
                AddParam(cmd, "@kw", "%" + escaped + "%");
            }
            cmd.CommandText = "SELECT id, title, content, folder_id, folder_name, encrypted, starred, deleted_at, " +
                              "update_time, create_time FROM notes WHERE " + string.Join(" AND ", where) +
                              " ORDER BY update_time DESC";
            using var reader = cmd.ExecuteReader();
            while (reader.Read()) result.Add(ReadNote(reader));
            return result;
        }
    }

    public NoteItem? GetNote(string id)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT id, title, content, folder_id, folder_name, encrypted, starred, deleted_at, " +
                              "update_time, create_time FROM notes WHERE id = @id";
            AddParam(cmd, "@id", id);
            using var reader = cmd.ExecuteReader();
            return reader.Read() ? ReadNote(reader) : null;
        }
    }

    private static NoteItem ReadNote(SqliteDataReader reader) => new()
    {
        Id = reader.GetString(0),
        Title = reader.IsDBNull(1) || string.IsNullOrWhiteSpace(reader.GetString(1)) ? "无标题笔记" : reader.GetString(1),
        Content = reader.IsDBNull(2) ? null : reader.GetString(2),
        FolderId = reader.IsDBNull(3) ? null : reader.GetString(3),
        FolderName = reader.IsDBNull(4) ? null : reader.GetString(4),
        Encrypted = !reader.IsDBNull(5) && Convert.ToInt32(reader.GetValue(5)) != 0,
        Starred = !reader.IsDBNull(6) && Convert.ToInt32(reader.GetValue(6)) != 0,
        DeletedAt = reader.IsDBNull(7) ? null : reader.GetString(7),
        UpdateTime = reader.IsDBNull(8) ? null : reader.GetString(8),
        CreateTime = reader.IsDBNull(9) ? null : reader.GetString(9),
    };

    public void SetStarred(string id, bool starred)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE notes SET starred = @starred WHERE id = @id";
            AddParam(cmd, "@starred", starred ? 1 : 0);
            AddParam(cmd, "@id", id);
            cmd.ExecuteNonQuery();
        }
    }

    public void MarkDeleted(string id, string? deletedAt)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE notes SET deleted_at = @deleted_at WHERE id = @id";
            AddParam(cmd, "@deleted_at", deletedAt ?? DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss"));
            AddParam(cmd, "@id", id);
            cmd.ExecuteNonQuery();
        }
    }

    public void Restore(string id)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE notes SET deleted_at = NULL WHERE id = @id";
            AddParam(cmd, "@id", id);
            cmd.ExecuteNonQuery();
        }
    }

    public void Purge(string id)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "DELETE FROM notes WHERE id = @id";
            AddParam(cmd, "@id", id);
            cmd.ExecuteNonQuery();
        }
    }

    public void DeleteFolder(string id)
    {
        lock (_lock)
        {
            using var conn = Open();
            using var tx = conn.BeginTransaction();
            using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "UPDATE notes SET folder_id = NULL, folder_name = NULL WHERE folder_id = @id";
                AddParam(cmd, "@id", id);
                cmd.ExecuteNonQuery();
            }
            using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "DELETE FROM folders WHERE id = @id";
                AddParam(cmd, "@id", id);
                cmd.ExecuteNonQuery();
            }
            tx.Commit();
        }
    }

    public void ClearAll()
    {
        lock (_lock)
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "DELETE FROM folders; DELETE FROM notes; DELETE FROM kv;";
            cmd.ExecuteNonQuery();
        }
    }

    private const string KeyIndexUpdatedAt = "index_updated_at";
}
