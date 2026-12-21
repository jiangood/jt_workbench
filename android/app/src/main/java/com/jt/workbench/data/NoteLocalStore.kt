package com.jt.workbench.data

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

/**
 * 笔记本地 SQLite 缓存/索引：由网盘「笔记/.jt/index.json + *.md」同步生成，
 * 支持离线打开与本地搜索；网盘仍是真源，可随时清空后重建。
 */
class NoteLocalStore(context: Context) : SQLiteOpenHelper(context.applicationContext, DB_NAME, null, 1) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL)")
        db.execSQL(
            "CREATE TABLE notes (" +
                "id TEXT PRIMARY KEY, title TEXT, content TEXT, folder_id TEXT, folder_name TEXT, " +
                "encrypted INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, deleted_at TEXT, " +
                "update_time TEXT, create_time TEXT, attachments TEXT)"
        )
        db.execSQL("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        db.execSQL("DROP TABLE IF EXISTS folders")
        db.execSQL("DROP TABLE IF EXISTS notes")
        db.execSQL("DROP TABLE IF EXISTS kv")
        onCreate(db)
    }

    fun hasSnapshot(): Boolean {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM notes", null).use { c ->
            if (c.moveToFirst()) return c.getInt(0) > 0
        }
        readableDatabase.rawQuery("SELECT COUNT(*) FROM folders", null).use { c ->
            if (c.moveToFirst()) return c.getInt(0) > 0
        }
        return false
    }

    fun indexUpdatedAt(): String? = getMeta(KEY_INDEX_UPDATED_AT)

    fun setIndexUpdatedAt(value: String?) {
        setMeta(writableDatabase, KEY_INDEX_UPDATED_AT, value)
    }

    private fun getMeta(key: String): String? {
        readableDatabase.rawQuery("SELECT value FROM kv WHERE key = ?", arrayOf(key)).use { c ->
            return if (c.moveToFirst()) c.getString(0) else null
        }
    }

    private fun setMeta(db: SQLiteDatabase, key: String, value: String?) {
        val cv = ContentValues().apply {
            put("key", key)
            put("value", value ?: "")
        }
        db.insertWithOnConflict("kv", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun replaceSnapshot(folders: List<NoteFolder>, notes: List<NoteItem>, indexUpdatedAt: String?) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("folders", null, null)
            db.delete("notes", null, null)
            for (folder in folders) {
                val cv = ContentValues().apply {
                    put("id", folder.id)
                    put("name", folder.name)
                }
                db.insertWithOnConflict("folders", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
            }
            for (note in notes) insertNote(db, note)
            setMeta(db, KEY_INDEX_UPDATED_AT, indexUpdatedAt)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun upsertNotes(notes: List<NoteItem>) {
        if (notes.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (note in notes) insertNote(db, note)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun upsertNote(note: NoteItem) = upsertNotes(listOf(note))

    private fun insertNote(db: SQLiteDatabase, note: NoteItem) {
        val cv = ContentValues().apply {
            put("id", note.id)
            put("title", note.title)
            put("content", note.content ?: "")
            put("folder_id", note.folderId)
            put("folder_name", note.folderName)
            put("encrypted", if (note.encrypted) 1 else 0)
            put("starred", if (note.starred) 1 else 0)
            put("deleted_at", note.deletedAt)
            put("update_time", note.updateTime)
            put("create_time", note.createTime)
            put("attachments", attachmentsToJson(note.attachments))
        }
        db.insertWithOnConflict("notes", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun attachmentsToJson(list: List<Attachment>): String {
        val arr = JSONArray()
        for (item in list) {
            arr.put(
                JSONObject()
                    .put("objectName", item.objectName)
                    .put("name", item.name)
                    .put("size", item.size ?: JSONObject.NULL)
            )
        }
        return arr.toString()
    }

    private fun attachmentsFromJson(text: String?): List<Attachment> {
        if (text.isNullOrBlank()) return emptyList()
        return runCatching {
            val arr = JSONArray(text)
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val objectName = o.optString("objectName").trim()
                if (objectName.isEmpty()) return@mapNotNull null
                Attachment(
                    objectName = objectName,
                    name = o.optString("name").ifBlank { objectName.substringAfterLast('/') },
                    size = if (o.isNull("size")) null else o.optLong("size"),
                )
            }
        }.getOrDefault(emptyList())
    }

    fun folders(): List<NoteFolder> {
        val result = mutableListOf<NoteFolder>()
        readableDatabase.rawQuery("SELECT id, name FROM folders ORDER BY name COLLATE NOCASE", null).use { c ->
            while (c.moveToNext()) result.add(NoteFolder(c.getString(0), c.getString(1).ifBlank { "未命名文件夹" }))
        }
        return result
    }

    fun replaceFolders(folders: List<NoteFolder>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("folders", null, null)
            for (folder in folders) {
                db.insertWithOnConflict(
                    "folders", null,
                    ContentValues().apply {
                        put("id", folder.id)
                        put("name", folder.name)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun queryNotes(
        trash: Boolean = false,
        starred: Boolean = false,
        keyword: String? = null,
        folderId: String? = null,
    ): List<NoteItem> {
        val where = StringBuilder(if (trash) "deleted_at IS NOT NULL" else "deleted_at IS NULL")
        val args = mutableListOf<String>()
        if (starred) where.append(" AND starred = 1")
        if (!folderId.isNullOrBlank()) {
            if (folderId == "none") {
                where.append(" AND (folder_id IS NULL OR folder_id = '')")
            } else {
                where.append(" AND folder_id = ?")
                args.add(folderId)
            }
        }
        if (!keyword.isNullOrBlank()) {
            where.append(" AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')")
            val escaped = keyword.trim().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            val like = "%$escaped%"
            args.add(like)
            args.add(like)
        }
        val result = mutableListOf<NoteItem>()
        readableDatabase.rawQuery(
            "SELECT id, title, content, folder_id, folder_name, encrypted, starred, deleted_at, " +
                "update_time, create_time, attachments FROM notes WHERE $where ORDER BY update_time DESC",
            args.toTypedArray(),
        ).use { c ->
            while (c.moveToNext()) result.add(cursorToNote(c))
        }
        return result
    }

    fun note(id: String): NoteItem? {
        readableDatabase.rawQuery(
            "SELECT id, title, content, folder_id, folder_name, encrypted, starred, deleted_at, " +
                "update_time, create_time, attachments FROM notes WHERE id = ?",
            arrayOf(id),
        ).use { c ->
            if (c.moveToFirst()) return cursorToNote(c)
        }
        return null
    }

    private fun cursorToNote(c: Cursor): NoteItem = NoteItem(
        id = c.getString(0),
        title = c.getString(1)?.ifBlank { "无标题笔记" } ?: "无标题笔记",
        content = c.getString(2),
        folderId = c.getString(3),
        folderName = c.getString(4),
        encrypted = c.getInt(5) != 0,
        starred = c.getInt(6) != 0,
        deletedAt = c.getString(7),
        updateTime = c.getString(8),
        createTime = c.getString(9),
        attachments = attachmentsFromJson(c.getString(10)),
    )

    fun setStarred(id: String, starred: Boolean) {
        writableDatabase.execSQL(
            "UPDATE notes SET starred = ? WHERE id = ?",
            arrayOf(if (starred) "1" else "0", id),
        )
    }

    fun markDeleted(id: String, deletedAt: String?) {
        writableDatabase.execSQL(
            "UPDATE notes SET deleted_at = ? WHERE id = ?",
            arrayOf(deletedAt, id),
        )
    }

    fun restore(id: String) {
        writableDatabase.execSQL("UPDATE notes SET deleted_at = NULL WHERE id = ?", arrayOf(id))
    }

    fun purge(id: String) {
        writableDatabase.delete("notes", "id = ?", arrayOf(id))
    }

    fun deleteFolder(id: String) {
        writableDatabase.execSQL("UPDATE notes SET folder_id = NULL, folder_name = NULL WHERE folder_id = ?", arrayOf(id))
        writableDatabase.delete("folders", "id = ?", arrayOf(id))
    }

    fun clearAll() {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("folders", null, null)
            db.delete("notes", null, null)
            db.delete("kv", null, null)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    companion object {
        private const val DB_NAME = "jt_notes_cache.db"
        private const val KEY_INDEX_UPDATED_AT = "index_updated_at"
    }
}
