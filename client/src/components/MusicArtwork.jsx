import React from 'react';
import {IonIcon} from '@ionic/react';
import {musicalNotesOutline} from 'ionicons/icons';
import {artworkVariant} from '../music.js';

export default function MusicArtwork({track, size = 'row', className = ''}) {
    const variant = artworkVariant(track);
    return (
        <div className={`music-art music-art-${variant} music-art-${size} ${className}`.trim()} aria-hidden="true">
            <IonIcon icon={musicalNotesOutline}/>
        </div>
    );
}
