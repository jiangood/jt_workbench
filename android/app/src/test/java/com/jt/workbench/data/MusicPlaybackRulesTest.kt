package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MusicPlaybackRulesTest {
    @Test
    fun nextIndexAdvancesWithinList() {
        assertEquals(1, MusicPlaybackRules.nextIndex(0, 3, RepeatMode.OFF, auto = true))
        assertEquals(2, MusicPlaybackRules.nextIndex(1, 3, RepeatMode.ALL, auto = true))
    }

    @Test
    fun autoNextStopsAtEndUnlessRepeatAll() {
        assertNull(MusicPlaybackRules.nextIndex(2, 3, RepeatMode.OFF, auto = true))
        assertEquals(0, MusicPlaybackRules.nextIndex(2, 3, RepeatMode.ALL, auto = true))
    }

    @Test
    fun manualNextWrapsAtEnd() {
        assertEquals(0, MusicPlaybackRules.nextIndex(2, 3, RepeatMode.OFF, auto = false))
    }

    @Test
    fun previousIndexWrapsAtStart() {
        assertEquals(1, MusicPlaybackRules.previousIndex(2, 3))
        assertEquals(0, MusicPlaybackRules.previousIndex(1, 3))
        assertEquals(2, MusicPlaybackRules.previousIndex(0, 3))
    }

    @Test
    fun invalidInputsReturnNull() {
        assertNull(MusicPlaybackRules.nextIndex(0, 0, RepeatMode.ALL, auto = false))
        assertNull(MusicPlaybackRules.nextIndex(-1, 3, RepeatMode.ALL, auto = false))
        assertNull(MusicPlaybackRules.previousIndex(0, 0))
    }

    @Test
    fun repeatModeCycles() {
        assertEquals(RepeatMode.ALL, RepeatMode.OFF.next())
        assertEquals(RepeatMode.ONE, RepeatMode.ALL.next())
        assertEquals(RepeatMode.OFF, RepeatMode.ONE.next())
    }
}
