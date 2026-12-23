import React from 'react';

const STROKE_ICONS = {
    shuffle: (
        <>
            <polyline points="16 3 21 3 21 8"/>
            <line x1="4" y1="20" x2="21" y2="3"/>
            <polyline points="21 16 21 21 16 21"/>
            <line x1="15" y1="15" x2="21" y2="21"/>
            <line x1="4" y1="4" x2="9" y2="9"/>
        </>
    ),
    repeat: (
        <>
            <polyline points="17 1 21 5 17 9"/>
            <path d="M3 11V9a4 4 0 0 1 4-4h14"/>
            <polyline points="7 23 3 19 7 15"/>
            <path d="M21 13v2a4 4 0 0 1-4 4H3"/>
        </>
    ),
    queue: (
        <>
            <line x1="4" y1="6" x2="20" y2="6"/>
            <line x1="4" y1="12" x2="20" y2="12"/>
            <line x1="4" y1="18" x2="14" y2="18"/>
        </>
    ),
    speed: (
        <>
            <path d="M4 18a8 8 0 1 1 16 0"/>
            <path d="M12 14l4-4"/>
            <circle cx="12" cy="14" r="1.2" fill="currentColor" stroke="none"/>
        </>
    ),
    timer: (
        <>
            <circle cx="12" cy="13" r="8"/>
            <path d="M12 9v4l2.5 2.5"/>
            <path d="M9 2h6"/>
        </>
    ),
    down: <polyline points="6 9 12 15 18 9"/>,
    search: (
        <>
            <circle cx="11" cy="11" r="7"/>
            <line x1="16.5" y1="16.5" x2="21" y2="21"/>
        </>
    ),
    close: (
        <>
            <line x1="6" y1="6" x2="18" y2="18"/>
            <line x1="18" y1="6" x2="6" y2="18"/>
        </>
    ),
    folder: (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
    ),
    online: (
        <>
            <path d="M12 3v11"/>
            <polyline points="8 10 12 14 16 10"/>
            <path d="M4 17a4 4 0 0 1 .8-7.9A6 6 0 0 1 16.5 7a4.5 4.5 0 0 1 2.7 8.1"/>
        </>
    ),
    fx: (
        <>
            <line x1="6" y1="4" x2="6" y2="20"/>
            <line x1="12" y1="4" x2="12" y2="20"/>
            <line x1="18" y1="4" x2="18" y2="20"/>
            <circle cx="6" cy="9" r="2" fill="currentColor" stroke="none"/>
            <circle cx="12" cy="15" r="2" fill="currentColor" stroke="none"/>
            <circle cx="18" cy="8" r="2" fill="currentColor" stroke="none"/>
        </>
    ),
};

const FILL_ICONS = {
    play: <path d="M8 5v14l11-7z"/>,
    pause: <path d="M7 5h4v14H7zM13 5h4v14h-4z"/>,
    prev: <path d="M6 6h2.2v12H6zM19 6v12l-9-6z"/>,
    next: <path d="M15.8 6H18v12h-2.2zM5 6v12l9-6z"/>,
    note: <path d="M9 18V6l10-2v12h-2V7.6L11 9.2V18zM7 20a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm10-2a2 2 0 1 1 0-4 2 2 0 0 1 0 4z"/>,
};

export default function MusicIcon({name, size = 20, className = ''}) {
    const classes = `music-icon ${className}`.trim();
    if (STROKE_ICONS[name]) {
        return (
            <svg
                className={classes}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
            >
                {STROKE_ICONS[name]}
            </svg>
        );
    }
    return (
        <svg
            className={classes}
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
        >
            {FILL_ICONS[name] || null}
        </svg>
    );
}
