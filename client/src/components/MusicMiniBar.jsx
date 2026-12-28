import React from 'react';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import CloseIcon from '@mui/icons-material/Close';
import {playSibling, stopAndClear, togglePlayPause, toggleShuffle, useMusicPlayer} from '../musicPlayer.js';
import {artworkVariant, currentLyricIndex, formatClock, trackSubtitle} from '../music.js';
import MusicArtwork from './MusicArtwork.jsx';
import MusicIcon from './MusicIcons.jsx';

export default function MusicMiniBar({onOpen, hidden = false, className = ''}) {
    const state = useMusicPlayer();
    const track = state.currentTrack;
    if (!track) return null;
    const lines = state.lyricLines || [];
    const index = lines.length ? currentLyricIndex(lines, state.positionMs) : -1;
    const subtitle = lines.length && index >= 0 ? lines[index].text : trackSubtitle(track);
    const progress = state.durationMs > 0
        ? Math.min(100, Math.max(0, (state.positionMs / state.durationMs) * 100))
        : (state.isPreparing ? (state.downloadProgress?.percent || 0) : 0);
    const progressValue = Math.round(Math.min(100, Math.max(0, Number(progress) || 0)));
    const statusText = state.isPreparing
        ? `正在缓存${state.downloadProgress?.percent == null ? '…' : ` ${state.downloadProgress.percent}%`}`
        : state.isBuffering
            ? '缓冲中…'
            : (track.artist || '未知歌手');
    const displaySubtitle = state.playerError
        ? state.playerError
        : (state.isPreparing || state.isBuffering ? statusText : subtitle);
    const timeText = state.durationMs > 0 ? `${formatClock(state.positionMs)} / ${formatClock(state.durationMs)}` : '';

    return (
        <div
            className={`music-mini music-mini-player music-mini-art-${artworkVariant(track)} ${className} ${hidden ? 'is-hidden' : ''}`.trim()}
            role="region"
            aria-label="正在播放"
        >
            <div
                className="music-mini-progress"
                role="progressbar"
                aria-label="播放进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressValue}
            >
                <div style={{width: `${progress}%`}}/>
            </div>
            <div className="music-mini-body">
                <button
                    type="button"
                    className="music-mini-open"
                    onClick={onOpen}
                    aria-label={`打开播放器：${track.title || '未命名音乐'}`}
                >
                    <MusicArtwork track={track} size="mini"/>
                    <div className="music-mini-info">
                        <div className="music-mini-title-row">
                            <span className="music-mini-title">{track.title || '未命名音乐'}</span>
                            {timeText ? <span className="music-mini-time">{timeText}</span> : null}
                        </div>
                        <div className={`music-mini-sub ${lines.length && index >= 0 && !state.isPreparing && !state.isBuffering && !state.playerError ? 'is-lyric' : ''}`}>
                            {displaySubtitle || '未知歌手'}
                        </div>
                    </div>
                </button>
                {state.shuffleEnabled ? (
                    <IconButton
                        color="primary"
                        size="small"
                        className="music-mini-btn music-mini-shuffle is-active"
                        onClick={(event) => {
                            event.stopPropagation();
                            toggleShuffle();
                        }}
                        aria-label="关闭随机播放"
                        aria-pressed="true"
                        title="随机播放已开启，点击关闭"
                    >
                        <MusicIcon name="shuffle" size={16}/>
                    </IconButton>
                ) : null}
                <IconButton
                    color="primary"
                    size="small"
                    className="music-mini-btn music-mini-play"
                    onClick={(event) => {
                        event.stopPropagation();
                        togglePlayPause();
                    }}
                    aria-label={state.isPlaying ? '暂停' : '播放'}
                    disabled={state.isPreparing}
                >
                    {state.isPreparing
                        ? <CircularProgress size={15} color="inherit" aria-hidden="true"/>
                        : <MusicIcon name={state.isPlaying ? 'pause' : 'play'} size={18}/>}
                </IconButton>
                <IconButton
                    color="primary"
                    size="small"
                    className="music-mini-btn music-mini-next"
                    onClick={(event) => {
                        event.stopPropagation();
                        playSibling(1);
                    }}
                    aria-label="下一首"
                >
                    <MusicIcon name="next" size={18}/>
                </IconButton>
                <IconButton
                    color="primary"
                    size="small"
                    className="music-mini-btn music-mini-close"
                    onClick={(event) => {
                        event.stopPropagation();
                        stopAndClear();
                    }}
                    aria-label="关闭播放"
                    title="停止播放并关闭播放条"
                >
                    <CloseIcon fontSize="small"/>
                </IconButton>
            </div>
        </div>
    );
}
