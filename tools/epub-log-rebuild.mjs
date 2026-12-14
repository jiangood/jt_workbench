#!/usr/bin/env node
/**
 * 把「整本书导成一篇、逐行 <p>」的自制 EPUB 重制为正常书籍：
 * 1. 硬换行（行尾停在半句话中间）串成正常段落；
 * 2. 用独占一行的日期把正文拆成每天一章，生成 nav 目录（月 -> 天）。
 *
 * 只处理单篇正文、纯文本（无图片/表格）的导出书；结构不匹配时直接报错，不会写出半成品。
 *
 * 用法：
 *   node tools/epub-log-rebuild.mjs <input.epub> <output.epub>
 */
import {readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, unlinkSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join, dirname, resolve, basename} from 'node:path'

const FINAL_PUNCT = /[。！？!?…]/
const CLOSERS = /["'”’）)】》」』]/
const DATE_LINE = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/
const BLOCK_TAGS = /<(?:img|image|svg|table|audio|video|iframe|object|canvas)\b/i
const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '}

const input = process.argv[2]
const output = process.argv[3]
if (!input || !output) {
    console.error('用法: node tools/epub-log-rebuild.mjs <input.epub> <output.epub>')
    process.exit(2)
}

const work = mkdtempSync(join(tmpdir(), 'epub-log-'))
try {
    execFileSync('unzip', ['-q', resolve(input), '-d', work])

    const read = rel => readFileSync(join(work, rel), 'utf8')
    const write = (rel, text) => writeFileSync(join(work, rel), text, 'utf8')

    // ---------- 定位 OPF ----------
    const container = read('META-INF/container.xml')
    const opfMatch = /<rootfile\b[^>]*full-path="([^"]+)"/i.exec(container)
    if (!opfMatch) throw new Error('EPUB 缺少 container.xml 的 rootfile')
    const opfPath = opfMatch[1]
    const opfDir = dirname(opfPath) === '.' ? '' : dirname(opfPath)
    const opf = read(opfPath)

    const metadata = /<metadata\b[^>]*>[\s\S]*?<\/metadata>/i.exec(opf)?.[0]
    if (!metadata) throw new Error('OPF 缺少 metadata')
    const pkgOpen = /<package\b[^>]*>/i.exec(opf)?.[0]
    if (!pkgOpen) throw new Error('OPF 缺少 package')

    const attrsOf = text => Object.fromEntries(
        [...text.matchAll(/([\w:-]+)="([^"]*)"/g)].map(match => [match[1], match[2]]))
    const items = [...opf.matchAll(/<item\b([^>]*?)\/?>/gi)].map(match => attrsOf(match[1]))
    const spineRefs = [...opf.matchAll(/<itemref\b([^>]*?)\/?>/gi)].map(match => attrsOf(match[1]).idref)
    const byId = new Map(items.map(item => [item.id, item]))
    const spineItems = spineRefs.map(id => byId.get(id)).filter(Boolean)

    if (spineItems.length !== 1) {
        throw new Error(`这本 EPUB 有 ${spineItems.length} 个 spine 文档，不是单篇导出的书，未处理`)
    }
    const chapterHref = spineItems[0].href
    const chapterPath = join(opfDir, chapterHref)
    const chapterHtml = read(chapterPath)
    const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(chapterHtml)?.[1]
    if (!body) throw new Error('章节缺少 body')
    if (BLOCK_TAGS.test(body)) throw new Error('章节里有图片/表格等块级内容，未处理（避免丢内容）')

    // ---------- 拆行 + 串段 ----------
    const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(match => match[1].trim())
    const items2 = []
    for (const inner of paragraphs) {
        const text = textOf(inner)
        if (!text) continue
        const date = parseDate(text)
        if (date) {
            items2.push({type: 'date', html: inner, text, date})
            continue
        }
        const prev = items2[items2.length - 1]
        if (prev?.type === 'text' && !FINAL_PUNCT.test(lastChar(prev.text))) {
            const space = /[A-Za-z0-9]$/.test(prev.text) && /^[A-Za-z0-9]/.test(text)
            prev.html += (space ? ' ' : '') + inner
            prev.text += (space ? ' ' : '') + text
        } else {
            items2.push({type: 'text', html: inner, text})
        }
    }
    if (!items2.length) throw new Error('正文没有可用的段落')

    // 只有时间、没有正文的帖子（导出时多半只剩图片或本来就是空帖）直接丢弃，避免出现空章节
    const cleaned = []
    let emptyDates = 0
    for (let i = 0; i < items2.length; i++) {
        const item = items2[i]
        if (item.type === 'date') {
            const next = items2.slice(i + 1).find(candidate => candidate.type === 'date' || candidate.type === 'text')
            if (!next || next.type === 'date') {
                emptyDates++
                continue
            }
        }
        cleaned.push(item)
    }

    // ---------- 按日期分章 ----------
    const front = []
    const days = []
    let current = null
    let lastDay = ''
    for (const item of cleaned) {
        if (item.type === 'date') {
            const day = item.date.day
            if (day < lastDay) throw new Error(`日期顺序异常：${day} 出现在 ${lastDay} 之后，未处理`)
            if (day !== lastDay) {
                current = {day, month: item.date.month, items: []}
                days.push(current)
                lastDay = day
            }
            current.items.push(item)
        } else if (current) {
            current.items.push(item)
        } else {
            front.push(item)
        }
    }
    if (!days.length) throw new Error('正文里没有可用的日期章节，未处理')

    // ---------- 生成章节文件 ----------
    const navHref = items.find(item => (item.properties || '').split(/\s+/).includes('nav'))?.href || 'nav.xhtml'
    const styleHref = items.find(item => item['media-type'] === 'text/css')?.href || 'styles.css'
    const channel = (title, inner) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>${escapeXml(title)}</title>
    <link rel="stylesheet" type="text/css" href="${escapeXml(styleHref)}" />
  </head>
  <body>
    <section class="chapter">
      <h1>${escapeXml(title)}</h1>
${inner}
    </section>
  </body>
</html>
`

    const blockOf = item => item.type === 'date'
        ? `      <p class="post-time">${escapeXml(item.text)}</p>`
        : `      <p>${item.html}</p>`

    const chapterFiles = []
    if (front.length) {
        write(join(opfDir, 'front.xhtml'), channel('前言', front.map(blockOf).join('\n')))
        chapterFiles.push({id: 'front', href: 'front.xhtml', title: '前言', day: null, month: null})
    }
    for (const group of days) {
        const file = `day-${group.day}.xhtml`
        write(join(opfDir, file), channel(group.day, group.items.map(blockOf).join('\n')))
        chapterFiles.push({id: `day-${group.day}`, href: file, title: group.day, day: group.day, month: group.month})
    }

    // ---------- 目录 nav ----------
    const navItems = []
    if (front.length) navItems.push(`      <li><a href="front.xhtml">前言</a></li>`)
    let month = null
    let monthDays = []
    const flushMonth = () => {
        if (!month) return
        navItems.push(`      <li><a href="${monthDays[0].href}">${month}</a>
        <ol>
${monthDays.map(day => `          <li><a href="${day.href}">${day.title}</a></li>`).join('\n')}
        </ol>
      </li>`)
        monthDays = []
    }
    for (const chapter of chapterFiles) {
        if (!chapter.day) continue
        if (chapter.month !== month) {
            flushMonth()
            month = chapter.month
        }
        monthDays.push(chapter)
    }
    flushMonth()
    write(join(opfDir, navHref), `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>目录</title>
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>目录</h1>
      <ol>
${navItems.join('\n')}
      </ol>
    </nav>
  </body>
</html>
`)

    // ---------- 重写 OPF ----------
    const styleItem = items.find(item => item['media-type'] === 'text/css')
    if (styleItem) {
        const stylePath = join(opfDir, styleItem.href)
        const css = read(stylePath)
        const postTime = 'p.post-time{text-indent:0;font-size:.82em;opacity:.55;margin:1.1em 0 .5em}'
        if (!/p\.post-time\b/.test(css)) write(stylePath, `${css.replace(/\s*$/, '')}\n${postTime}\n`)
    }

    const spineHrefs = new Set(spineItems.map(item => item.href))
    const keepItems = items.filter(item => {
        if (spineHrefs.has(item.href)) return false
        if (item.href === navHref) return false
        return true
    })
    const manifest = [
        `    <item id="nav" href="${escapeXml(navHref)}" media-type="application/xhtml+xml" properties="nav"/>`,
        ...keepItems.map(item => {
            const properties = item.properties ? ` properties="${item.properties}"` : ''
            return `    <item id="${item.id}" href="${item.href}" media-type="${item['media-type']}"${properties}/>`
        }),
        ...chapterFiles.map(chapter =>
            `    <item id="${chapter.id}" href="${chapter.href}" media-type="application/xhtml+xml"/>`),
    ]
    const spine = chapterFiles.map(chapter => `    <itemref idref="${chapter.id}"/>`)
    write(opfPath, `<?xml version="1.0" encoding="utf-8"?>
${pkgOpen}
${metadata}
  <manifest>
${manifest.join('\n')}
  </manifest>
  <spine>
${spine.join('\n')}
  </spine>
</package>
`)

    // 原章节文件已不再被引用，删除避免冗余
    unlinkSync(join(work, chapterPath))

    // ---------- 打包（mimetype 必须是第一个且不压缩） ----------
    const out = resolve(output)
    rmSync(out, {force: true})
    execFileSync('zip', ['-q', '-X0', out, 'mimetype'], {cwd: work})
    const rest = readdirSync(work).filter(name => name !== 'mimetype')
    execFileSync('zip', ['-q', '-r9XD', out, ...rest], {cwd: work})

    console.log(JSON.stringify({
        input: resolve(input),
        output: out,
        paragraphs: paragraphs.length,
        mergedParagraphs: items2.filter(item => item.type === 'text').length,
        emptyDates,
        days: days.length,
        months: new Set(days.map(day => day.month)).size,
        front: front.length,
    }, null, 2))
} finally {
    rmSync(work, {recursive: true, force: true})
}

function parseDate(text) {
    const match = DATE_LINE.exec(String(text || '').trim())
    if (!match) return null
    const day = `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`
    return {day, month: `${match[1]}-${pad2(match[2])}`}
}

function pad2(value) {
    return String(value).padStart(2, '0')
}

function lastChar(text) {
    let value = String(text || '').trim()
    while (value && CLOSERS.test(value[value.length - 1])) value = value.slice(0, -1).trim()
    return value ? value[value.length - 1] : ''
}

function textOf(html) {
    return decodeEntities(String(html || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

function decodeEntities(html) {
    return html.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (raw, code) => {
        if (code[0] === '#') {
            const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
            return Number.isFinite(point) ? String.fromCodePoint(point) : raw
        }
        return ENTITIES[code.toLowerCase()] ?? raw
    })
}

function escapeXml(text) {
    return String(text || '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
    })[ch])
}
