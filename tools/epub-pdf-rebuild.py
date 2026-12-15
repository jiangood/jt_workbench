#!/usr/bin/env python3
"""
用原始 PDF 补全 EPUB：保留原 EPUB 的正文（已整理好的段落），
把 PDF 里的图片按帖子/段落位置插回（图片落在段落中间时放到该段之后，不拆开正文），
PDF 导出时被纵向切成多张的长截图会先拼接回一张，并补上 EPUB 漏掉的短文字。

用法：
  python tools/epub-pdf-rebuild.py <original.epub> <source.pdf> <output.epub>
"""
import hashlib
import html
import io
import os
import re
import sys
import zipfile
from collections import OrderedDict

import pymupdf

FINAL_PUNCT = set('。！？!?…')
CLOSERS = set('"\'”’）)】》」』')
DATE_LINE = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$')
HEAD = re.compile(r'【\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2})([^】]*)】')
IMG_MARK = re.compile(r'\x00IMG:([^\x00]+)\x00')
IMG_MERGE_TOL = 1.5
QUOTE = re.compile(r'【\s*\d{4}-\d{2}-\d{2} \d{2}:\d{2}([^】]*)】')
TAG = re.compile(r'<[^>]+>')


def norm(text):
    return re.sub(r'\s+', '', text)


def last_char(text):
    value = text.strip()
    while value and value[-1] in CLOSERS:
        value = value[:-1].strip()
    return value[-1] if value else ''


def escape(text):
    return html.escape(str(text), quote=False)


def merge_lines(lines):
    """把 PDF 的硬换行合并成段落"""
    out = []
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if out and out[-1] and last_char(out[-1]) not in FINAL_PUNCT:
            prev = out[-1]
            space = prev[-1:].isascii() and prev[-1:].isalnum() and line[:1].isascii() and line[:1].isalnum()
            out[-1] = prev + (' ' if space else '') + line
        else:
            out.append(line)
    return out


def merge_inner_html(inners):
    """把 EPUB 里逐行 <p> 的内层 HTML 按同一规则串成段落"""
    out = []
    for inner in inners:
        text = html.unescape(TAG.sub('', inner)).strip()
        if not text:
            continue
        if out and last_char(html.unescape(TAG.sub('', out[-1]))) not in FINAL_PUNCT:
            prev_text = html.unescape(TAG.sub('', out[-1])).rstrip()
            space = prev_text[-1:].isascii() and prev_text[-1:].isalnum() and text[:1].isascii() and text[:1].isalnum()
            out[-1] = out[-1] + (' ' if space else '') + inner
        else:
            out.append(inner)
    return out


def vertical_image_groups(images):
    """把同页上下无缝紧贴、左右对齐的图片片段归为一组。

    PDF 导出时会把一张长截图（手机长截图 / 拼接图）按最大高度切成多张，
    在原 PDF 里表现为同一列、上下 bbox 完全相接、像素宽度一致的多张图。
    """
    items = sorted(images, key=lambda info: (info['bbox'][1], info['bbox'][0]))
    used = [False] * len(items)
    groups = []
    for i, item in enumerate(items):
        if used[i]:
            continue
        used[i] = True
        group = [item]
        current = item
        while True:
            nxt = None
            for j, cand in enumerate(items):
                if used[j]:
                    continue
                same_column = (
                    abs(cand['bbox'][0] - current['bbox'][0]) <= IMG_MERGE_TOL
                    and abs(cand['bbox'][2] - current['bbox'][2]) <= IMG_MERGE_TOL
                )
                touching = abs(cand['bbox'][1] - current['bbox'][3]) <= IMG_MERGE_TOL
                if same_column and touching and cand['width'] == group[0]['width']:
                    nxt = j
                    break
            if nxt is None:
                break
            used[nxt] = True
            group.append(items[nxt])
            current = items[nxt]
        groups.append(group)
    return groups


def image_group_key(group):
    return '+'.join(str(info['xref']) for info in group)


def extract_group_image(doc, group):
    """单张图片直接取原始字节；上下拼接的片段合并成一张完整图片"""
    if len(group) == 1:
        data = doc.extract_image(group[0]['xref'])
        return {
            'bytes': data['image'],
            'ext': data['ext'],
            'width': data['width'],
            'height': data['height'],
        }

    pixmaps = []
    ext = 'jpeg'
    for info in group:
        data = doc.extract_image(info['xref'])
        if data['ext'] != 'jpeg':
            ext = 'png'
        pix = pymupdf.Pixmap(doc, info['xref'])
        if pix.alpha or pix.n != 3:
            pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
        pixmaps.append(pix)

    width = pixmaps[0].width
    height = sum(pix.height for pix in pixmaps)
    samples = b''.join(pix.samples for pix in pixmaps)
    merged = pymupdf.Pixmap(pymupdf.csRGB, width, height, samples, False)
    raw = merged.tobytes('jpeg', jpg_quality=90) if ext == 'jpeg' else merged.tobytes('png')
    return {
        'bytes': raw,
        'ext': ext,
        'width': width,
        'height': height,
    }


def read_pdf_stream(doc):
    """按阅读顺序把 PDF 拆成「文本行 + 图片占位符」的流，并提取（合并后的）图片数据"""
    parts = []
    images = {}
    for page in doc:
        page_items = []
        for block in page.get_text('dict', sort=True)['blocks']:
            if block['type'] != 0:
                continue
            for line in block['lines']:
                text = ''.join(span['text'] for span in line['spans']).strip()
                if text:
                    page_items.append((round(line['bbox'][1]), round(line['bbox'][0]), text))
        for group in vertical_image_groups(page.get_image_info(xrefs=True)):
            key = image_group_key(group)
            if key not in images:
                images[key] = extract_group_image(doc, group)
            top, left = group[0]['bbox'][1], group[0]['bbox'][0]
            page_items.append((round(top), round(left), '\x00IMG:%s\x00' % key))
        page_items.sort(key=lambda item: (item[0], item[1]))
        parts.extend(item[2] for item in page_items)
    return '\n'.join(parts), images


def parse_pdf(pdf_path):
    """解析 PDF：帖子分段、图片及其在帖子里的文字偏移"""
    doc = pymupdf.open(pdf_path)
    stream, images = read_pdf_stream(doc)
    matches = list(HEAD.finditer(stream))
    sections = []
    last_ts = None
    current = None
    for m in matches:
        ts = m.group(1)
        if current is not None and ts < last_ts:
            continue  # 引用：属于当前帖子
        current = {
            'ts': ts,
            'header_start': m.start(),
            'start': m.end(),
            'end': None,
            'rest': m.group(2).strip(),
            'duplicate': ts == last_ts,
        }
        sections.append(current)
        last_ts = ts
    for i, section in enumerate(sections):
        section['end'] = sections[i + 1]['header_start'] if i + 1 < len(sections) else len(stream)

    for section in sections:
        region = stream[section['start']:section['end']]
        section['text'] = section['rest'] + QUOTE.sub(lambda m: m.group(1), IMG_MARK.sub('', region))
        section['images'] = []
        for m in IMG_MARK.finditer(region):
            before = section['rest'] + QUOTE.sub(lambda m: m.group(1), IMG_MARK.sub('', region[:m.start()]))
            section['images'].append({'xref': m.group(1), 'offset': len(norm(before))})

    return sections, images


def read_epub_posts(epub_path):
    zf = zipfile.ZipFile(epub_path)
    container = zf.read('META-INF/container.xml').decode('utf-8')
    opf_path = re.search(r'<rootfile\b[^>]*full-path="([^"]+)"', container).group(1)
    opf = zf.read(opf_path).decode('utf-8')
    manifest = {m.group(1): m.group(2) for m in re.finditer(r'<item\b[^>]*id="([^"]+)"[^>]*href="([^"]+)"', opf)}
    spine_ids = re.findall(r'<itemref\b[^>]*idref="([^"]+)"', opf)
    chapter_href = manifest[spine_ids[0]]
    base = opf_path.rsplit('/', 1)[0] + '/' if '/' in opf_path else ''
    chapter = zf.read(base + chapter_href).decode('utf-8')
    body = re.search(r'<body\b[^>]*>([\s\S]*?)</body>', chapter).group(1)
    paragraphs = [m.group(1).strip() for m in re.finditer(r'<p\b[^>]*>([\s\S]*?)</p>', body)]
    front = []
    posts = []
    current = None
    for inner in paragraphs:
        text = html.unescape(TAG.sub('', inner)).strip()
        if not text:
            continue
        if DATE_LINE.match(text):
            current = {'ts': text, 'paras': []}
            posts.append(current)
        elif current is None:
            front.append(inner)
        else:
            current['paras'].append(inner)
    for post in posts:
        post['paras'] = merge_inner_html(post['paras'])
    return zf, opf_path, opf, chapter_href, front, posts


def main(epub_path, pdf_path, output_path):
    zf, opf_path, opf, chapter_href, front, posts = read_epub_posts(epub_path)
    sections, image_data = parse_pdf(pdf_path)
    opf_dir = opf_path.rsplit('/', 1)[0] + '/' if '/' in opf_path else ''

    # 按时间戳合并重复帖（PDF/EPUB 都有重复段落），并汇总图片
    by_ts = OrderedDict()
    for post in posts:
        by_ts.setdefault(post['ts'], post)
    images_by_ts = {}
    for section in sections:
        images_by_ts.setdefault(section['ts'], []).extend(section['images'])
    text_by_ts = {}
    for section in sections:
        if section['text'].strip():
            text_by_ts.setdefault(section['ts'], section['text'])

    # 图片去重 + 命名
    files = {}          # 图片 key -> 图片数据
    manifest_images = []
    for xref, data in image_data.items():
        digest = hashlib.sha1(data['bytes']).hexdigest()
        ext = 'jpg' if data['ext'] == 'jpeg' else data['ext']
        name = 'img-' + digest[:12] + '.' + ext
        if name not in files:
            files[name] = data
            manifest_images.append(name)

    def image_tag(xref):
        data = image_data[xref]
        digest = hashlib.sha1(data['bytes']).hexdigest()
        ext = 'jpg' if data['ext'] == 'jpeg' else data['ext']
        name = 'img-' + digest[:12] + '.' + ext
        return f'<figure class="post-image"><img src="images/{name}" alt="" loading="lazy"/></figure>'

    def image_extension(xref):
        ext = image_data[xref]['ext']
        return 'jpg' if ext == 'jpeg' else ext

    # 生成帖子内容
    final_posts = []
    stats = {'text_from_pdf': 0, 'images': 0, 'dropped_empty': 0}
    for ts, post in by_ts.items():
        paras = list(post['paras'])
        sec_images = images_by_ts.get(ts, [])
        seen_xrefs = set()
        sec_images = [img for img in sec_images if not (img['xref'] in seen_xrefs or seen_xrefs.add(img['xref']))]

        if not paras and text_by_ts.get(ts):
            # EPUB 漏掉的短文字，用 PDF 补
            paras = [escape(line) for line in merge_lines(text_by_ts[ts].split('\n'))]
            stats['text_from_pdf'] += 1

        para_text = [html.unescape(TAG.sub('', p)).strip() for p in paras]
        epub_len = len(norm(''.join(para_text)))
        pdf_len = len(norm(text_by_ts.get(ts, '')))
        lens = [len(norm(t)) for t in para_text]

        placements = []
        mismatch = epub_len > 0 and pdf_len > 0 and abs(epub_len - pdf_len) > max(5, epub_len * 0.02)
        for order, img in enumerate(sec_images):
            offset = epub_len + 1 if mismatch else img['offset']
            placements.append({'offset': offset, 'order': order, 'xref': img['xref']})

        if not paras and not placements:
            stats['dropped_empty'] += 1
            continue

        final_posts.append({
            'ts': ts,
            'day': ts[:10],
            'paras': paras,
            'texts': para_text,
            'images': placements,
        })
        stats['images'] += len(placements)

    # 按天分组
    days = OrderedDict()
    for post in final_posts:
        days.setdefault(post['day'], []).append(post)

    # 生成 XHTML
    def chapter_html(title, body):
        return f'''<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>{escape(title)}</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body>
    <section class="chapter">
      <h1>{escape(title)}</h1>
{body}
    </section>
  </body>
</html>
'''

    def split_at(text, cut):
        """按「第 cut 个非空白字符」切开，保留左半部分"""
        if cut <= 0:
            return '', text
        count = 0
        for i, ch in enumerate(text):
            if not ch.isspace():
                count += 1
            if count >= cut:
                return text[:i + 1], text[i + 1:]
        return text, ''

    def post_html(post):
        rows = [f'      <p class="post-time">{escape(post["ts"])}</p>']
        images = sorted(post['images'], key=lambda item: (item['offset'], item['order']))
        image_at = 0
        total = 0
        for para, text in zip(post['paras'], post['texts']):
            length = len(norm(text))
            while image_at < len(images) and images[image_at]['offset'] <= total:
                rows.append('      ' + image_tag(images[image_at]['xref']))
                image_at += 1
            inside = []
            while image_at < len(images) and images[image_at]['offset'] < total + length:
                inside.append(images[image_at])
                image_at += 1
            # 图片在 PDF 里可能落在段落中间（分页/行流边界），不能把正文拆成两段；
            # 统一放到该段落之后，保持文字连续。
            rows.append(f'      <p>{para}</p>')
            for image in inside:
                rows.append('      ' + image_tag(image['xref']))
            total += length
        while image_at < len(images):
            rows.append('      ' + image_tag(images[image_at]['xref']))
            image_at += 1
        return '\n'.join(rows)

    files_out = {}
    chapters = []
    if front:
        body = '\n'.join(f'      <p>{p}</p>' for p in front)
        files_out['front.xhtml'] = chapter_html('前言', body)
        chapters.append({'id': 'front', 'href': 'front.xhtml', 'title': '前言', 'day': None, 'month': None})
    for day, day_posts in days.items():
        body = '\n'.join(post_html(post) for post in day_posts)
        name = f'day-{day}.xhtml'
        files_out[name] = chapter_html(day, body)
        chapters.append({'id': f'day-{day}', 'href': name, 'title': day, 'day': day, 'month': day[:7]})

    # nav
    nav_items = []
    if front:
        nav_items.append('      <li><a href="front.xhtml">前言</a></li>')
    month = None
    month_days = []
    def flush_month():
        nonlocal month, month_days
        if not month:
            return
        nav_items.append(f'      <li><a href="{month_days[0]["href"]}">{month}</a></li>')
        month_days = []
    for chapter in chapters:
        if not chapter['day']:
            continue
        if chapter['month'] != month:
            flush_month()
            month = chapter['month']
        month_days.append(chapter)
    flush_month()
    nav = f'''<?xml version="1.0" encoding="utf-8"?>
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
{chr(10).join(nav_items)}
      </ol>
    </nav>
  </body>
</html>
'''

    # OPF
    metadata = re.search(r'<metadata\b[^>]*>[\s\S]*?</metadata>', opf).group(0)
    pkg_open = re.search(r'<package\b[^>]*>', opf).group(0)
    manifest = [
        '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
        '    <item id="style" href="styles.css" media-type="text/css"/>',
        *[f'    <item id="img-{name.split(".")[0]}" href="images/{name}" media-type="image/{"jpeg" if name.endswith(".jpg") else "png"}"/>' for name in manifest_images],
        *[f'    <item id="{c["id"]}" href="{c["href"]}" media-type="application/xhtml+xml"/>' for c in chapters],
    ]
    spine = [f'    <itemref idref="{c["id"]}"/>' for c in chapters]
    new_opf = f'''<?xml version="1.0" encoding="utf-8"?>
{pkg_open}
{metadata}
  <manifest>
{chr(10).join(manifest)}
  </manifest>
  <spine>
{chr(10).join(spine)}
  </spine>
</package>
'''

    # 打包
    css = zf.read(opf_dir + 'styles.css').decode('utf-8')
    if 'p.post-time' not in css:
        css = css.rstrip() + '\np.post-time{text-indent:0;font-size:.82em;opacity:.55;margin:1.1em 0 .5em}\n'
    if 'figure.post-image' not in css:
        css = css.rstrip() + '\nfigure.post-image{margin:1em 0;text-indent:0;text-align:center}\nfigure.post-image img{max-width:100%;height:auto}\n'

    output = os.path.abspath(output_path)
    if os.path.exists(output):
        os.remove(output)
    with zipfile.ZipFile(output, 'w') as out:
        out.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
        out.writestr('META-INF/container.xml', zf.read('META-INF/container.xml'), compress_type=zipfile.ZIP_DEFLATED)
        out.writestr(opf_path, new_opf, compress_type=zipfile.ZIP_DEFLATED)
        out.writestr(opf_dir + 'styles.css', css, compress_type=zipfile.ZIP_DEFLATED)
        out.writestr(opf_dir + 'nav.xhtml', nav, compress_type=zipfile.ZIP_DEFLATED)
        for name, content in files_out.items():
            out.writestr(opf_dir + name, content, compress_type=zipfile.ZIP_DEFLATED)
        for name, data in files.items():
            out.writestr(opf_dir + 'images/' + name, data['bytes'], compress_type=zipfile.ZIP_STORED)

    print({
        'posts': len(final_posts),
        'days': len(days),
        'months': len({d[:7] for d in days}),
        'images': stats['images'],
        'unique_image_files': len(files),
        'text_from_pdf': stats['text_from_pdf'],
        'dropped_empty': stats['dropped_empty'],
        'output': output,
    })


if __name__ == '__main__':
    if len(sys.argv) != 4:
        print(__doc__)
        sys.exit(2)
    main(sys.argv[1], sys.argv[2], sys.argv[3])
