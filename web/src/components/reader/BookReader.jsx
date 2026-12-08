import React from 'react'
import {Button, Drawer, Dropdown, Empty, Modal, Tooltip} from 'antd'
import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import BgColorsOutlined from '@ant-design/icons/BgColorsOutlined';
import MenuOutlined from '@ant-design/icons/MenuOutlined';
import MoreOutlined from '@ant-design/icons/MoreOutlined';
import PauseOutlined from '@ant-design/icons/PauseOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import SoundOutlined from '@ant-design/icons/SoundOutlined';
import StopOutlined from '@ant-design/icons/StopOutlined';
import ReaderSettingsDrawer from './ReaderSettingsDrawer'
import {THEMES, readStorage, readerDrawerStyles, readerRootStyle, writeStorage} from './readerPrefs'
import {speechEngine, speechSupported} from './speech'

/** 在线合成会把朗读的文字片段发给第三方语音服务，首次使用前确认一次 */
const SPEECH_ONLINE_CONSENT_KEY = 'reader:speech:online-consent'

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
    onSpeechToggle,
    onSpeechStop,
    children,
}) {
    const cycleTheme = () => {
        const order = Object.keys(THEMES)
        const next = order[(order.indexOf(prefs.theme) + 1) % order.length]
        onChangePrefs?.({...prefs, theme: next})
    }

    /** 语音朗读：由调用方提供开关，未传入时不显示菜单项 */
    const engine = speechEngine()
    const startSpeech = () => {
        // 只有在线合成会把正文片段发给第三方，首次使用先确认
        if (engine === 'online' && speechStatus === 'idle'
            && readStorage(SPEECH_ONLINE_CONSENT_KEY) !== '1') {
            Modal.confirm({
                title: '使用在线语音合成朗读？',
                content: '当前浏览器没有系统语音朗读能力，将改用在线合成：朗读的文字片段会发送至百度语音服务，需要联网。',
                okText: '继续朗读',
                cancelText: '取消',
                onOk: () => {
                    writeStorage(SPEECH_ONLINE_CONSENT_KEY, '1')
                    onSpeechToggle?.()
                },
            })
            return
        }
        onSpeechToggle?.()
    }

    const speechItems = []
    if (onSpeechToggle) {
        if (!speechSupported()) {
            speechItems.push({
                key: 'speech',
                label: '语音朗读（当前浏览器不支持）',
                icon: <SoundOutlined/>,
                disabled: true,
            })
        } else {
            speechItems.push({
                key: 'speech',
                label: speechStatus === 'speaking' ? '暂停朗读'
                    : speechStatus === 'paused' ? '继续朗读'
                        : engine === 'online' ? '语音朗读（在线合成）' : '语音朗读',
                icon: speechStatus === 'speaking' ? <PauseOutlined/> : <SoundOutlined/>,
                onClick: startSpeech,
            })
            if (speechStatus !== 'idle') {
                speechItems.push({
                    key: 'speech-stop',
                    label: '停止朗读',
                    icon: <StopOutlined/>,
                    onClick: onSpeechStop,
                })
            }
        }
    }

    const moreItems = [
        ...speechItems,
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
                <Tooltip title='目录'>
                    <Button type='text' icon={<MenuOutlined/>} onClick={onOpenToc}/>
                </Tooltip>
                <Dropdown trigger={['click']} placement='bottomRight' menu={{items: moreItems}}>
                    <Button type='text' icon={<MoreOutlined/>} aria-label='更多'/>
                </Dropdown>
            </div>
        </header>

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
