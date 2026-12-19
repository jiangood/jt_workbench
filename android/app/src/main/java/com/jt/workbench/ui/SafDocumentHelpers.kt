package com.jt.workbench.ui

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import java.util.Locale

internal fun queryDisplayName(resolver: ContentResolver, uri: Uri): String? =
    runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) cursor.getString(idx) else null
        }
    }.getOrNull()

/** 递归读取 SAF 文件夹树中符合条件（按文件名判断）的文件，跳过隐藏文件与超过 12 层的深层目录。 */
internal fun collectDocumentFilesFromTree(
    context: Context,
    treeUri: Uri,
    acceptName: (String) -> Boolean,
): List<Pair<Uri, String>> {
    val resolver = context.contentResolver
    val result = mutableListOf<Pair<Uri, String>>()
    val projection = arrayOf(
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
    )
    fun walk(docUri: Uri, depth: Int) {
        if (depth > 12) return
        val docId = runCatching { DocumentsContract.getDocumentId(docUri) }.getOrNull() ?: return
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(docUri, docId)
        resolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val childId = cursor.getString(0) ?: continue
                val name = cursor.getString(1).orEmpty()
                val mime = cursor.getString(2).orEmpty()
                if (name.isBlank() || name.startsWith(".")) continue
                val childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId)
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    runCatching { walk(childUri, depth + 1) }
                } else if (acceptName(name)) {
                    result.add(childUri to name)
                }
            }
        }
    }
    runCatching {
        val rootId = DocumentsContract.getTreeDocumentId(treeUri)
        walk(DocumentsContract.buildDocumentUriUsingTree(treeUri, rootId), 0)
    }
    return result.sortedBy { it.second.lowercase(Locale.ROOT) }
}
