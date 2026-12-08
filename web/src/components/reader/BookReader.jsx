import React from 'react'
import {Button, Drawer, Dropdown, Empty, Tooltip} from 'antd'
import ArrowLeftOutlined from '@ant-design/icons/ArrowLeftOutlined';
import BgColorsOutlined from '@ant-design/icons/BgColorsOutlined';
import MenuOutlined from '@ant-design/icons/MenuOutlined';
import MoreOutlined from '@ant-design/icons/MoreOutlined';
import SettingOutlined from '@ant-design/icons/SettingOutlined';
import ReaderSettingsDrawer from './ReaderSettingsDrawer'
import {THEMES, readerDrawerStyles, readerRootStyle} from './readerPrefs'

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
    children,
}) {
    const cycleTheme = () => {
        const order = Object.keys(THEMES)
        const next = order[(order.indexOf(prefs.theme) + 1) % order.length]
        onChangePrefs?.({...prefs, theme: next})
    }

    const moreItems = [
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
