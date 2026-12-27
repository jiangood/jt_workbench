import React from 'react';
import ChevronDownIcon from '@mui/icons-material/KeyboardArrowDown';
import CloudDownloadIcon from '@mui/icons-material/CloudDownloadOutlined';
import CloseIcon from '@mui/icons-material/Close';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import HeadphonesIcon from '@mui/icons-material/HeadphonesOutlined';
import MusicNoteIcon from '@mui/icons-material/MusicNote';
import PauseIcon from '@mui/icons-material/Pause';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import QueueMusicIcon from '@mui/icons-material/QueueMusic';
import RepeatIcon from '@mui/icons-material/Repeat';
import SearchIcon from '@mui/icons-material/Search';
import ShuffleIcon from '@mui/icons-material/Shuffle';
import SkipNextIcon from '@mui/icons-material/SkipNext';
import SkipPreviousIcon from '@mui/icons-material/SkipPrevious';
import SpeedIcon from '@mui/icons-material/Speed';
import TimerIcon from '@mui/icons-material/TimerOutlined';
import TuneIcon from '@mui/icons-material/Tune';

const ICONS = {
    shuffle: ShuffleIcon,
    repeat: RepeatIcon,
    queue: QueueMusicIcon,
    speed: SpeedIcon,
    timer: TimerIcon,
    down: ChevronDownIcon,
    search: SearchIcon,
    close: CloseIcon,
    folder: FolderOpenIcon,
    online: CloudDownloadIcon,
    fx: TuneIcon,
    output: HeadphonesIcon,
    play: PlayArrowIcon,
    pause: PauseIcon,
    prev: SkipPreviousIcon,
    next: SkipNextIcon,
    note: MusicNoteIcon,
};

export default function MusicIcon({name, size = 20, className = ''}) {
    const IconComponent = ICONS[name];
    if (!IconComponent) return null;
    return (
        <IconComponent
            className={`music-icon ${className}`.trim()}
            style={{fontSize: `${size}px`, width: `${size}px`, height: `${size}px`}}
            aria-hidden="true"
        />
    );
}
