package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Test

class NoteMarkdownTest {

    @Test
    fun wrapSelectionWrapsSelectedTextAndKeepsSelection() {
        val edit = wrapMarkdownSelection("hello world", 6, 11, "**", "**", "粗体文字")
        assertEquals("hello **world**", edit.text)
        assertEquals(8, edit.selectionStart)
        assertEquals(13, edit.selectionEnd)
    }

    @Test
    fun wrapSelectionWithoutSelectionInsertsSelectedPlaceholder() {
        val edit = wrapMarkdownSelection("abc", 1, 1, "*", "*", "斜体文字")
        assertEquals("a*斜体文字*bc", edit.text)
        assertEquals(2, edit.selectionStart)
        assertEquals(6, edit.selectionEnd)
    }

    @Test
    fun prefixLinesAddsPrefixToCurrentLineAndKeepsCursor() {
        val edit = prefixMarkdownLines("abc", 1, 1, "- ", "列表项")
        assertEquals("- abc", edit.text)
        assertEquals(3, edit.selectionStart)
        assertEquals(3, edit.selectionEnd)
    }

    @Test
    fun prefixLinesAddsPrefixToSelectedLines() {
        val edit = prefixMarkdownLines("a\nb\nc", 0, 3, "1. ", "列表项")
        assertEquals("1. a\n1. b\nc", edit.text)
        assertEquals(0, edit.selectionStart)
        assertEquals(9, edit.selectionEnd)
    }

    @Test
    fun prefixLinesInsertsPlaceholderOnEmptyContent() {
        val edit = prefixMarkdownLines("", 0, 0, "- [ ] ", "待办事项")
        assertEquals("- [ ] 待办事项", edit.text)
        assertEquals(6, edit.selectionStart)
        assertEquals(10, edit.selectionEnd)
    }

    @Test
    fun insertBlockAddsBlankLineSpacingAroundBlock() {
        val edit = insertMarkdownBlock("abc", 1, 1, "- [ ] todo")
        assertEquals("a\n\n- [ ] todo\n\nbc", edit.text)
        assertEquals(13, edit.selectionStart)
        assertEquals(13, edit.selectionEnd)
    }

    @Test
    fun insertBlockReplacesSelectionAndDoesNotDuplicateNewlines() {
        val edit = insertMarkdownBlock("head\n\ntail", 6, 10, "| a |")
        assertEquals("head\n\n| a |", edit.text)
        assertEquals(11, edit.selectionStart)
    }
}
