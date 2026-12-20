package com.jt.workbench.data

/** 播放顺序：顺序播放、列表循环、单曲循环。 */
enum class RepeatMode(val label: String) {
    OFF("顺序播放"),
    ALL("列表循环"),
    ONE("单曲循环"),
    ;

    fun next(): RepeatMode = when (this) {
        OFF -> ALL
        ALL -> ONE
        ONE -> OFF
    }
}

/** 纯逻辑的播放序列规则，便于单元测试覆盖顺序/循环/自动切歌的边界。 */
object MusicPlaybackRules {
    /**
     * 计算下一首索引。
     * - 自动切歌且未开启列表循环时，到达末尾返回 null（停止播放）；
     * - 手动点击下一首始终回到列表开头；
     * - 单曲循环由调用方直接重播当前曲目。
     */
    fun nextIndex(currentIndex: Int, size: Int, repeatMode: RepeatMode, auto: Boolean): Int? {
        if (size <= 0 || currentIndex !in 0 until size) return null
        if (currentIndex + 1 < size) return currentIndex + 1
        return when {
            !auto || repeatMode == RepeatMode.ALL -> 0
            else -> null
        }
    }

    /** 上一首：到达开头时回到列表末尾。 */
    fun previousIndex(currentIndex: Int, size: Int): Int? {
        if (size <= 0 || currentIndex !in 0 until size) return null
        return (currentIndex - 1 + size) % size
    }
}
