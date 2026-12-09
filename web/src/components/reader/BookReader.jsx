import React from 'react'
import {Button, Drawer, Dropdown, Empty, Tooltip} from 'antd'
import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import BgColorsOutlined from '@ant-design/icons/BgColorsOutlined';
import CloudDownloadOutlined from '@ant-design/icons/CloudDownloadOutlined';
import DashboardOutlined from '@ant-design/icons/DashboardOutlined';
import MenuOutlined from '@ant-design/icons/MenuOutlined';
import MoreOutlined from '@ant-design/icons/MoreOutlined';
import PauseOutlined from '@ant-design/icons/PauseOutlined';
import PlayCircleOutlined from '@ant-design/icons/PlayCircleOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import SoundOutlined from '@ant-design/icons/SoundOutlined';
import StopOutlined from '@ant-design/icons/StopOutlined';
import ReaderSettingsDrawer from './ReaderSettingsDrawer'
import {THEMES, readerDrawerStyles, readerRootStyle} from './readerPrefs'
import {SPEECH_RATES, formatSpeechRate, loadSpeechRate, saveSpeechRate, speechSupported} from './speech'
import {checkAppUpdate, nativeApp} from './nativeBridge'

/**
 * 阅读页公共外壳（书籍阅读 / 专栏阅读共用）。
 *
 * 负责顶栏（返回、标题、目录、更多菜单）、目录抽屉与阅读设置抽屉；
 * 正文、加载态与错误态由调用方作为 children 传入，目录内容可通过 tocContent 自定义。
 */
export default function BookReader({
    title,
    subtitle,
    backTitle = '返回',
    onBack,
    rootClassName,
    rootStyle,
    toc = [],
    tocOpen = false,
    onOpenToc,
    onCloseToc,
    tocCurrent = -1,
    onSelectToc,
    tocEmptyText = '暂无目录',
    tocContent,
    menuItems = [],
    prefs,
    onChangePrefs,
    settingsOpen = false,
    onSettingsOpenChange,
    autoSec,
    onAutoSecChange,
    settingsTip,
    speechStatus = 'idle',
    speechLabel = '',
    onSpeechToggle,
    onSpeechStop,
    onSpeechRateChange,
    children,
}) {
    const [speechRate, setSpeechRate] = React.useState(loadSpeechRate)
    const changeSpeechRate = rate => {
        setSpeechRate(rate)
        saveSpeechRate(rate)
        onSpeechRateChange?.(rate)
    }
    const cycleSpeechRate = () => {
        const index = SPEECH_RATES.indexOf(speechRate)
        changeSpeechRate(SPEECH_RATES[(index + 1) % SPEECH_RATES.length])
    }

    const cycleTheme = () => {
        const order = Object.keys(THEMES)
        const next = order[(order.indexOf(prefs.theme) + 1) % order.length]
        onChangePrefs?.({...prefs, theme: next})
    }

    const speechItems = []
    if (onSpeechToggle && speechSupported()) {
        speechItems.push({
            key: 'speech',
            label: speechStatus === 'speaking' ? '暂停听书'
                : speechStatus === 'paused' ? '继续听书' : '听书',
            icon: speechStatus === 'speaking' ? <PauseOutlined/> : <SoundOutlined/>,
            onClick: onSpeechToggle,
        })
        speechItems.push({
            key: 'speech-rate',
            label: `语速 ${formatSpeechRate(speechRate)}`,
            icon: <DashboardOutlined/>,
            children: SPEECH_RATES.map(rate => ({
                key: `speech-rate-${rate}`,
                label: `${formatSpeechRate(rate)}${rate === speechRate ? '（当前）' : ''}`,
                onClick: () => changeSpeechRate(rate),
            })),
        })
        if (speechStatus !== 'idle') {
            speechItems.push({
                key: 'speech-stop',
                label: '停止听书',
                icon: <StopOutlined/>,
                onClick: onSpeechStop,
            })
        }
    }

    const moreItems = [
        ...speechItems,
        ...(speechItems.length ? [{type: 'divider'}] : []),
        {
            key: 'settings',
            label: '阅读设置',
            icon: <SettingOutlined/>,
            onClick: () => onSettingsOpenChange?.(true),
        },
        {
            key: 'theme',
            label: '切换背景',
            icon: <BgColorsOutlined/>,
            onClick: cycleTheme,
        },
    ]
    if (menuItems.length) moreItems.push({type: 'divider'}, ...menuItems)
    if (nativeApp()) {
        moreItems.push({type: 'divider'}, {
            key: 'check-update',
            label: '检查更新',
            icon: <CloudDownloadOutlined/>,
            onClick: checkAppUpdate,
        })
    }

    return <div className={`reader-root${rootClassName ? ' ' + rootClassName : ''}`}
                style={{...readerRootStyle(prefs), ...rootStyle}}>
        <header className='reader-topbar'>
            <div className='reader-topbar-left'>
                <Tooltip title={backTitle}>
                    <Button type='text' icon={<ArrowLeftOutlined/>} onClick={onBack}/>
                </Tooltip>
                <div className='reader-book-meta'>
                    <div className='reader-book-title' title={title}>{title}</div>
                    {subtitle
                        ? <div className='reader-book-sub' title={subtitle}>{subtitle}</div>
                        : null}
                </div>
            </div>
            <div className='reader-topbar-right'>
                {onSpeechToggle && speechSupported() ? <Tooltip
                    title={speechStatus === 'speaking' ? '暂停听书'
                        : speechStatus === 'paused' ? '继续听书' : '听书'}>
                    <Button type='text'
                            icon={speechStatus === 'speaking' ? <PauseOutlined/> : <SoundOutlined/>}
                            aria-label='听书' onClick={onSpeechToggle}/>
                </Tooltip> : null}
                <Tooltip title='目录'>
                    <Button type='text' icon={<MenuOutlined/>} onClick={onOpenToc}/>
                </Tooltip>
                <Dropdown trigger={['click']} placement='bottomRight' menu={{items: moreItems}}>
                    <Button type='text' icon={<MoreOutlined/>} aria-label='更多'/>
                </Dropdown>
            </div>
        </header>

        {speechStatus !== 'idle' ? <div className='reader-speech-bar'>
            <Button type='text' size='small'
                    icon={speechStatus === 'paused' ? <PlayCircleOutlined/> : <PauseOutlined/>}
                    aria-label={speechStatus === 'paused' ? '继续听书' : '暂停听书'}
                    onClick={onSpeechToggle}/>
            <span className='reader-speech-bar-text'>
                {speechStatus === 'paused' ? '已暂停' : '正在听书'}
                {speechLabel ? <span className='reader-speech-bar-sub'> · {speechLabel}</span> : null}
            </span>
            <Button type='text' size='small' className='reader-speech-bar-rate'
                    title='切换语速' onClick={cycleSpeechRate}>
                {formatSpeechRate(speechRate)}
            </Button>
            <Button type='text' size='small' icon={<StopOutlined/>} aria-label='停止听书'
                    onClick={onSpeechStop}/>
        </div> : null}

        {children}

        <Drawer title='目录' placement='left' size={Math.min(window.innerWidth * 0.9, 380)}
                open={tocOpen} onClose={onCloseToc} styles={readerDrawerStyles(prefs)}>
            {tocContent
                ? tocContent()
                : toc.length === 0
                    ? <Empty description={tocEmptyText} image={Empty.PRESENTED_IMAGE_SIMPLE}/>
                    : <ol className='reader-toc-list'>
                        {toc.map((item, index) => <li key={`${item.href || item.id || index}-${index}`}>
                            <button type='button' className='reader-toc-btn'
                                    data-depth={Math.min(item.depth || 0, 3)}
                                    aria-current={index === tocCurrent ? 'true' : undefined}
                                    onClick={() => onSelectToc?.(item, index)}>
                                {item.label || item.title}
                            </button>
                        </li>)}
                    </ol>}
        </Drawer>

        <ReaderSettingsDrawer
            open={settingsOpen}
            onClose={() => onSettingsOpenChange?.(false)}
            prefs={prefs}
            onChange={onChangePrefs}
            autoSec={autoSec}
            onAutoSecChange={onAutoSecChange}
            tip={settingsTip}
        />
    </div>
}
