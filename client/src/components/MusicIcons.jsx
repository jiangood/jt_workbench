import React from 'react';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import AlbumIcon from '@mui/icons-material/AlbumOutlined';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import ChevronDownIcon from '@mui/icons-material/KeyboardArrowDown';
import CloudDoneIcon from '@mui/icons-material/CloudDoneOutlined';
import CloudDownloadIcon from '@mui/icons-material/CloudDownloadOutlined';
import CloudIcon from '@mui/icons-material/CloudOutlined';
import CloseIcon from '@mui/icons-material/Close';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import FavoriteBorderRoundedIcon from '@mui/icons-material/FavoriteBorderRounded';
import FavoriteRoundedIcon from '@mui/icons-material/FavoriteRounded';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import FormatListNumberedRoundedIcon from '@mui/icons-material/FormatListNumberedRounded';
import GraphicEqIcon from '@mui/icons-material/GraphicEqOutlined';
import HeadphonesIcon from '@mui/icons-material/HeadphonesOutlined';
import LibraryMusicIcon from '@mui/icons-material/LibraryMusicOutlined';
import LyricsIcon from '@mui/icons-material/LyricsOutlined';
import MusicNoteIcon from '@mui/icons-material/MusicNote';
import PauseIcon from '@mui/icons-material/Pause';
import PersonOutlineIcon from '@mui/icons-material/PersonOutline';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import QueueMusicIcon from '@mui/icons-material/QueueMusic';
import RefreshIcon from '@mui/icons-material/RefreshRounded';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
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
    order: FormatListNumberedRoundedIcon,
    check: CheckRoundedIcon,
    add: AddRoundedIcon,
    edit: EditOutlinedIcon,
    delete: DeleteOutlineIcon,
    repeat: RepeatIcon,
    queue: QueueMusicIcon,
    speed: SpeedIcon,
    timer: TimerIcon,
    down: ChevronDownIcon,
    search: SearchIcon,
    close: CloseIcon,
    folder: FolderOpenIcon,
    online: CloudDownloadIcon,
    refresh: RefreshIcon,
    download: DownloadRoundedIcon,
    cache: CloudDoneIcon,
    remote: CloudIcon,
    quality: GraphicEqIcon,
    songs: LibraryMusicIcon,
    discover: ExploreOutlinedIcon,
    heart: FavoriteBorderRoundedIcon,
    heartFilled: FavoriteRoundedIcon,
    album: AlbumIcon,
    artist: PersonOutlineIcon,
    lyrics: LyricsIcon,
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
