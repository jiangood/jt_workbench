import React from 'react';
import {artworkVariant} from '../music.js';

export default function MusicArtwork({track, size = 'row', icon = '♫', className = ''}) {
    const variant = artworkVariant(track);
    return (
        <div className={`music-art music-art-${variant} music-art-${size} ${className}`.trim()} aria-hidden="true">
            <span>{icon}</span>
        </div>
    );
}
