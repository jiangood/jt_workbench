package com.jt.workbench.data

import android.content.Context
import org.json.JSONObject

data class NoteDraft(
    val title: String,
    val content: String,
    val folderId: String?,
)

/** 本地保存新建笔记的未保存草稿，避免误退或进程被回收导致内容丢失。 */
class NoteDraftStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): NoteDraft? {
        val raw = prefs.getString(KEY_PENDING, null) ?: return null
        return runCatching {
            val json = JSONObject(raw)
            val title = json.optString("title")
            val content = json.optString("content")
            if (title.isBlank() && content.isBlank()) {
                null
            } else {
                NoteDraft(
                    title = title,
                    content = content,
                    folderId = if (json.isNull("folderId")) null else json.optString("folderId").takeIf { it.isNotBlank() },
                )
            }
        }.getOrNull()
    }

    fun save(draft: NoteDraft) {
        val json = JSONObject()
            .put("title", draft.title)
            .put("content", draft.content)
            .put("folderId", draft.folderId ?: JSONObject.NULL)
        prefs.edit().putString(KEY_PENDING, json.toString()).apply()
    }

    fun clear() {
        prefs.edit().remove(KEY_PENDING).apply()
    }

    private companion object {
        const val PREFS_NAME = "note_draft"
        const val KEY_PENDING = "pending_new_note"
    }
}
