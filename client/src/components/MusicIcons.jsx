import React from 'react';
import {IonIcon} from '@ionic/react';
import {
    chevronDownOutline,
    closeOutline,
    cloudDownloadOutline,
    folderOpenOutline,
    listOutline,
    musicalNotes,
    optionsOutline,
    pause,
    play,
    playSkipBack,
    playSkipForward,
    repeatOutline,
    searchOutline,
    shuffleOutline,
    speedometerOutline,
    timerOutline,
} from 'ionicons/icons';

const ICONS = {
    shuffle: shuffleOutline,
    repeat: repeatOutline,
    queue: listOutline,
    speed: speedometerOutline,
    timer: timerOutline,
    down: chevronDownOutline,
    search: searchOutline,
    close: closeOutline,
    folder: folderOpenOutline,
    online: cloudDownloadOutline,
    fx: optionsOutline,
    play,
    pause,
    prev: playSkipBack,
    next: playSkipForward,
    note: musicalNotes,
};

export default function MusicIcon({name, size = 20, className = ''}) {
    const icon = ICONS[name];
    if (!icon) return null;
    return (
        <IonIcon
            icon={icon}
            className={`music-icon ${className}`.trim()}
            style={{fontSize: `${size}px`}}
            aria-hidden="true"
        />
    );
}
