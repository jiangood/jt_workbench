import React, {useId} from 'react';

export default function BrandLogo({className = 'brand-mark', title = '个人工作台'}) {
    const uid = useId().replace(/:/g, '');
    const bg = `jt-logo-bg-${uid}`;
    const ivory = `jt-logo-ivory-${uid}`;
    const mint = `jt-logo-mint-${uid}`;
    const sheen = `jt-logo-sheen-${uid}`;

    return (
        <svg className={className} viewBox="0 0 1024 1024" role="img" aria-label={title}>
            <defs>
                <linearGradient id={bg} x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stopColor="#14332A"/>
                    <stop offset="0.55" stopColor="#0D221C"/>
                    <stop offset="1" stopColor="#071410"/>
                </linearGradient>
                <linearGradient id={ivory} gradientUnits="userSpaceOnUse" x1="180" y1="260" x2="780" y2="740">
                    <stop offset="0" stopColor="#FBF8F0"/>
                    <stop offset="1" stopColor="#E8E1D1"/>
                </linearGradient>
                <linearGradient id={mint} gradientUnits="userSpaceOnUse" x1="780" y1="710" x2="840" y2="770">
                    <stop offset="0" stopColor="#7BE3B9"/>
                    <stop offset="1" stopColor="#3FB889"/>
                </linearGradient>
                <linearGradient id={sheen} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#FFFFFF" stopOpacity="0.14"/>
                    <stop offset="0.45" stopColor="#FFFFFF" stopOpacity="0.02"/>
                    <stop offset="1" stopColor="#FFFFFF" stopOpacity="0"/>
                </linearGradient>
            </defs>
            <rect x="0" y="0" width="1024" height="1024" rx="224" fill={`url(#${bg})`}/>
            <rect
                x="20"
                y="20"
                width="984"
                height="984"
                rx="208"
                fill="none"
                stroke={`url(#${sheen})`}
                strokeWidth="6"
            />
            <g transform="translate(-16 -16)">
                <g
                    fill="none"
                    stroke={`url(#${ivory})`}
                    strokeWidth="76"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                >
                    <path d="M 434 324 L 434 520 A 100 100 0 0 1 234 520 L 234 468"/>
                    <path d="M 578 324 L 822 324"/>
                    <path d="M 700 324 L 700 680"/>
                </g>
                <circle cx="810" cy="742" r="38" fill={`url(#${mint})`}/>
            </g>
        </svg>
    );
}
