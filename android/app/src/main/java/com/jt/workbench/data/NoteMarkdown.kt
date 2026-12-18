package com.jt.workbench.data

/** 一次 Markdown 文本编辑后的内容与选区。 */
data class MarkdownEdit(
    val text: String,
    val selectionStart: Int,
    val selectionEnd: Int,
)

/** 用前后缀包裹选区；没有选区时插入占位文字并选中，方便直接覆盖输入。 */
fun wrapMarkdownSelection(
    content: String,
    selectionStart: Int,
    selectionEnd: Int,
    before: String,
    after: String,
    placeholder: String,
): MarkdownEdit {
    val start = selectionStart.coerceIn(0, content.length)
    val end = selectionEnd.coerceIn(start, content.length)
    val selected = if (end > start) content.substring(start, end) else placeholder
    val text = content.substring(0, start) + before + selected + after + content.substring(end)
    val newStart = start + before.length
    return MarkdownEdit(text, newStart, newStart + selected.length)
}

/** 给选区覆盖的每一行（无选区时为当前行）添加行前缀。 */
fun prefixMarkdownLines(
    content: String,
    selectionStart: Int,
    selectionEnd: Int,
    prefix: String,
    placeholder: String,
): MarkdownEdit {
    val start = selectionStart.coerceIn(0, content.length)
    val end = selectionEnd.coerceIn(start, content.length)
    val lineStart = if (start == 0) 0 else content.lastIndexOf('\n', start - 1) + 1
    // 选区末尾正好落在下一行行首时，不把下一行算进本次操作
    val effectiveEnd = if (end > start && end > 0 && content[end - 1] == '\n') end - 1 else end
    val nextBreak = content.indexOf('\n', effectiveEnd)
    val lineEnd = if (nextBreak < 0) content.length else nextBreak
    val original = content.substring(lineStart, lineEnd)
    val hasContent = original.isNotEmpty()
    val block = if (hasContent) original else placeholder
    val prefixed = block.split('\n').joinToString("\n") { prefix + it }
    val text = content.substring(0, lineStart) + prefixed + content.substring(lineEnd)
    return when {
        end > start -> MarkdownEdit(text, lineStart, lineStart + prefixed.length)
        hasContent -> {
            val cursor = start + prefix.length
            MarkdownEdit(text, cursor, cursor)
        }
        else -> {
            val selectStart = lineStart + prefix.length
            MarkdownEdit(text, selectStart, lineStart + prefixed.length)
        }
    }
}

/** 在光标处插入独立块（表格、图片、代码块等），自动与相邻内容空出一行。 */
fun insertMarkdownBlock(
    content: String,
    selectionStart: Int,
    selectionEnd: Int,
    block: String,
): MarkdownEdit {
    val start = selectionStart.coerceIn(0, content.length)
    val end = selectionEnd.coerceIn(start, content.length)
    val before = content.substring(0, start)
    val after = content.substring(end)
    val prefix = when {
        before.isEmpty() -> ""
        before.endsWith("\n\n") -> ""
        before.endsWith("\n") -> "\n"
        else -> "\n\n"
    }
    val suffix = when {
        after.isEmpty() -> ""
        after.startsWith("\n\n") -> ""
        after.startsWith("\n") -> "\n"
        else -> "\n\n"
    }
    val text = before + prefix + block + suffix + after
    val cursor = before.length + prefix.length + block.length
    return MarkdownEdit(text, cursor, cursor)
}
