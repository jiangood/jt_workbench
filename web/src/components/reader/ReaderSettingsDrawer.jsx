import React from 'react'
import {Button, Drawer, Segmented, Select} from 'antd'
import {
    AUTO_OPTIONS,
    FONT_OPTIONS,
    THEMES,
    WEIGHT_OPTIONS,
    WIDTH_OPTIONS,
    readerDrawerStyles,
} from './readerPrefs'

export function SettingRow({label, children}) {
    return <div className='reader-setting'>
        <span className='reader-setting-label'>{label}</span>
        <div className='reader-setting-body'>{children}</div>
    </div>
}

/**
 * 阅读设置抽屉：书籍阅读与专栏阅读共用。
 * 传入 onAutoSecChange 时显示「自动滚动」（仅书籍阅读使用）。
 */
export default function ReaderSettingsDrawer({open, onClose, prefs, onChange, autoSec, onAutoSecChange, tip}) {
    const change = patch => onChange({...prefs, ...patch})

    return <Drawer title='阅读设置' size={Math.min(window.innerWidth * 0.92, 400)}
                   open={open} onClose={onClose} styles={readerDrawerStyles(prefs)}>
        <SettingRow label='背景'>
            <div className='reader-theme-picker'>
                <div className='reader-theme-dots'>
                    {Object.entries(THEMES).map(([key, item]) => <button
                        key={key} type='button' className='reader-theme-dot' title={item.label}
                        aria-label={item.label} aria-pressed={prefs.theme === key}
                        style={{background: item.bg}} onClick={() => change({theme: key})}/>)}
                </div>
                <span className='reader-theme-name'>{THEMES[prefs.theme]?.label || ''}</span>
            </div>
        </SettingRow>
        <SettingRow label='字号'>
            <Button size='small' onClick={() => change({size: Math.max(14, prefs.size - 1)})}>A−</Button>
            <span className='reader-size-value'>{prefs.size}</span>
            <Button size='small' onClick={() => change({size: Math.min(28, prefs.size + 1)})}>A+</Button>
        </SettingRow>
        <SettingRow label='字体'>
            <Segmented size='small' value={prefs.family} options={FONT_OPTIONS}
                       onChange={v => change({family: v})}/>
        </SettingRow>
        <SettingRow label='字重'>
            <Segmented size='small' value={prefs.weight} options={WEIGHT_OPTIONS}
                       onChange={v => change({weight: v})}/>
        </SettingRow>
        <SettingRow label='宽度'>
            <Segmented size='small' value={prefs.width} options={WIDTH_OPTIONS}
                       onChange={v => change({width: v})}/>
        </SettingRow>
        {onAutoSecChange ? <SettingRow label='自动滚动'>
            <Select size='small' style={{width: 120}} value={autoSec} options={AUTO_OPTIONS}
                    onChange={v => onAutoSecChange(v)}/>
        </SettingRow> : null}
        {tip ? <p className='reader-tip' style={{marginTop: 16}}>{tip}</p> : null}
    </Drawer>
}
