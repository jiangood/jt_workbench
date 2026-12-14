/**
 * 阅读器偏好与主题：书籍阅读与专栏阅读共用，保证两处阅读设置一致。
 */

/**
 * 阅读底色：浅色系降低屏幕直射光，深色系降低夜间蓝光。
 *
 * <p>专业护眼底色按「低饱和 + 中对比度」选取：底色明度落在 78%~90%（浅色）或 2%~4%（深色），
 * 正文对比度保持在 8:1 以上，避免纯白/纯黑带来的眩光与光晕；副文字对比度不低于 3:1。</p>
 *
 * <p>顺序即专业程度（色点、切换背景的循环顺序都按此排列）：
 * 经典护眼底色（豆沙绿、护眼）→ 中性/冷色纸感（暖灰、雾蓝）→ 暖色纸（米黄）
 * → 深色低光晕（石墨、夜间）→ 纯白（对比度最高，最刺眼，仅作兼容保留）。</p>
 */
export const THEMES = {
    /* 豆沙绿：中文阅读软件经典护眼底色，绿相柔和、久看不累 */
    bean: {
        label: '豆沙绿', bg: '#cfe6d3', fg: '#1f2d22', sub: '#647b6b', border: '#bbd9c1', panel: '#d9ebdc',
        epub: {color: '#1f2d22', background: '#cfe6d3'},
    },
    green: {
        label: '护眼', bg: '#dfe9da', fg: '#23321f', sub: '#6d7d66', border: '#cbd8c4', panel: '#e7efe2',
        epub: {color: '#23321f', background: '#dfe9da'},
    },
    /* 暖灰：中性低反射纸感，比纯白柔和且不偏色 */
    stone: {
        label: '暖灰', bg: '#e9e7e2', fg: '#302e2a', sub: '#7d7a73', border: '#d8d5ce', panel: '#f0eee9',
        epub: {color: '#302e2a', background: '#e9e7e2'},
    },
    /* 雾蓝：冷色低刺激，白天强光下比暖色更少反射眩光 */
    mist: {
        label: '雾蓝', bg: '#dde6ef', fg: '#22303d', sub: '#6c7986', border: '#c8d5e2', panel: '#e6edf5',
        epub: {color: '#22303d', background: '#dde6ef'},
    },
    sepia: {
        label: '米黄', bg: '#f6f0e0', fg: '#38301f', sub: '#8a7d60', border: '#e4dcc6', panel: '#faf5e6',
        epub: {color: '#38301f', background: '#f6f0e0'},
    },
    /* 石墨：低对比深灰，弱光环境下比纯黑夜间底色光晕更小 */
    graphite: {
        label: '石墨', bg: '#26292c', fg: '#c6cbd1', sub: '#8a9096', border: '#34383b', panel: '#2d3033',
        epub: {color: '#c6cbd1', background: '#26292c'},
    },
    dark: {
        label: '夜间', bg: '#1c1c1d', fg: '#d0d3d8', sub: '#8a8d92', border: '#2c2c2e', panel: '#242426',
        epub: {color: '#d0d3d8', background: '#1c1c1d'},
    },
    paper: {
        label: '白', bg: '#ffffff', fg: '#1f1f1f', sub: '#8c8c8c', border: '#ededed', panel: '#ffffff',
        epub: {},
    },
}

export const FONT_OPTIONS = [
    {value: 'default', label: '默认'},
    {value: 'serif', label: '衬线'},
    {value: 'sans', label: '无衬线'},
]

export const WEIGHT_OPTIONS = [
    {value: 400, label: '常规'},
    {value: 500, label: '中等'},
    {value: 600, label: '加粗'},
]

export const WIDTH_OPTIONS = [
    {value: 640, label: '窄'},
    {value: 800, label: '标准'},
    {value: 1000, label: '宽'},
]

export const AUTO_OPTIONS = [
    {value: 0, label: '关闭'},
    {value: 10, label: '10 秒'},
    {value: 20, label: '20 秒'},
    {value: 30, label: '30 秒'},
    {value: 60, label: '60 秒'},
]

export const FONT_STACKS = {
    default: '',
    serif: '"Songti SC", "Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC", SimSun, Georgia, serif',
    sans: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
}

export const DEFAULT_PREFS = {
    theme: 'bean',
    size: 21,
    family: 'default',
    weight: 400,
    width: 800,
}

/** 沿用书籍阅读的历史 key，已有用户的字号/主题设置可直接延续到专栏阅读 */
const PREFS_KEY = 'book:reader:prefs'

export function themeOf(prefs) {
    return THEMES[prefs?.theme] || THEMES[DEFAULT_PREFS.theme]
}

export function readStorage(key) {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

export function writeStorage(key, value) {
    try {
        localStorage.setItem(key, value)
    } catch {
        /* 隐私模式 / 配额满：只影响记忆，不影响阅读 */
    }
}

export function loadPrefs() {
    try {
        const raw = JSON.parse(readStorage(PREFS_KEY) || 'null')
        if (!raw || typeof raw !== 'object') return {...DEFAULT_PREFS}
        return {
            ...DEFAULT_PREFS,
            ...raw,
            theme: THEMES[raw.theme] ? raw.theme : DEFAULT_PREFS.theme,
            size: Math.max(14, Math.min(28, Number(raw.size) || DEFAULT_PREFS.size)),
            weight: [400, 500, 600].includes(Number(raw.weight)) ? Number(raw.weight) : 400,
            width: [640, 800, 1000].includes(Number(raw.width)) ? Number(raw.width) : 800,
        }
    } catch {
        return {...DEFAULT_PREFS}
    }
}

export function savePrefs(prefs) {
    writeStorage(PREFS_KEY, JSON.stringify(prefs))
}

/** 阅读壳的 CSS 变量：背景、文字、分隔线、面板与正文字宽 */
export function readerRootStyle(prefs) {
    const theme = themeOf(prefs)
    return {
        '--rd-bg': theme.bg,
        '--rd-fg': theme.fg,
        '--rd-sub': theme.sub,
        '--rd-border': theme.border,
        '--rd-panel': theme.panel,
        '--rd-width': `${prefs.width}px`,
    }
}

/** 抽屉跟随阅读主题，避免夜间模式下出现白底 */
export function readerDrawerStyles(prefs) {
    const theme = themeOf(prefs)
    return {
        header: {background: theme.panel, color: theme.fg, borderBottom: `1px solid ${theme.border}`},
        body: {background: theme.panel, color: theme.fg},
        section: {background: theme.panel},
    }
}
