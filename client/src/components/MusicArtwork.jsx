import React from 'react';
import MusicNoteOutlinedIcon from '@mui/icons-material/MusicNoteOutlined';
import {artworkVariant} from '../music.js';

export default function MusicArtwork({track, size = 'row', className = ''}) {
    const variant = artworkVariant(track);
    return (
        <span className={`music-art music-art-${variant} music-art-${size} ${className}`.trim()} aria-hidden="true">
            <MusicNoteOutlinedIcon fontSize="inherit"/>
        </span>
    );
}
