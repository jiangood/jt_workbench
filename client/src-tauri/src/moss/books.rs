//! EPUB / PDF 解析与按句切分（Rust 移植自 tools/book-audio/generate.py）。

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use roxmltree::{Document, Node};
use zip::ZipArchive;

#[derive(Debug, Clone)]
pub struct Chunk {
    pub text: String,
    pub paragraph_end: bool,
}

#[derive(Debug, Clone)]
pub struct Chapter {
    pub index: usize,
    pub title: String,
    pub href: String,
    pub chunks: Vec<Chunk>,
}

const BLOCK_TAGS: &[&str] = &[
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "CAPTION", "DD", "DIV", "DL", "DT",
    "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
    "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE",
    "TBODY", "TD", "TFOOT", "TH", "THEAD", "TR", "UL",
];
const SKIP_TAGS: &[&str] = &["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"];

fn is_block_tag(name: &str) -> bool {
    BLOCK_TAGS.contains(&name)
}

fn is_skip_tag(name: &str) -> bool {
    SKIP_TAGS.contains(&name)
}

pub fn compact_speech_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_whitespace() || ch == '\u{00A0}' {
            continue;
        }
        if matches!(
            ch,
            '“' | '”'
                | '"'
                | '\''
                | '‘'
                | '’'
                | '《'
                | '》'
                | '〈'
                | '〉'
                | '【'
                | '】'
                | '['
                | ']'
                | '（'
                | '）'
                | '('
                | ')'
                | '·'
                | '•'
                | '-'
                | '—'
                | '–'
                | '_'
                | ':'
                | '：'
                | ','
                | '，'
                | '.'
                | '。'
                | '!'
                | '！'
                | '?'
                | '？'
                | ';'
                | '；'
                | '、'
        ) {
            continue;
        }
        out.push(ch);
    }
    out
}

fn strip_chapter_prefix(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.first() == Some(&'第') {
        let mut index = 1usize;
        while index < chars.len()
            && matches!(
                chars[index],
                '0'..='9' | '一' | '二' | '三' | '四' | '五' | '六' | '七' | '八' | '九'
                    | '十' | '百' | '千' | '零' | '〇' | '两'
            )
        {
            index += 1;
        }
        if index < chars.len()
            && matches!(chars[index], '章' | '节' | '回' | '卷' | '部' | '篇' | '集')
        {
            return chars[index + 1..].iter().collect();
        }
    }
    key.to_string()
}

pub fn speech_title_in_body(title: &str, body_text: &str) -> bool {
    let key = compact_speech_text(title);
    if key.is_empty() {
        return true;
    }
    let body_key = compact_speech_text(body_text);
    if body_key.contains(&key) {
        return true;
    }
    let tail = strip_chapter_prefix(&key);
    tail.chars().count() >= 2 && body_key.contains(&tail)
}

fn is_sentence_punct(ch: char) -> bool {
    matches!(ch, '。' | '！' | '？' | '!' | '?' | '；' | ';' | '…')
}

fn is_split_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '。' | '！' | '？' | '!' | '?' | '；' | ';' | '，' | ',' | '、' | '：' | ':' | ' ' | '\t'
    ) || ch.is_whitespace()
}

fn normalize_source(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '\r' {
            index += 1;
            if index < chars.len() && chars[index] == '\n' {
                index += 1;
            }
            out.push('\n');
        } else if ch == ' ' || ch == '\t' || ch == '\u{00A0}' {
            while index < chars.len()
                && matches!(chars[index], ' ' | '\t' | '\u{00A0}')
            {
                index += 1;
            }
            out.push(' ');
        } else {
            out.push(ch);
            index += 1;
        }
    }
    out
}

fn ends_with_sentence_punctuation(text: &str) -> bool {
    let trimmed = text.trim();
    let mut chars: Vec<char> = trimmed.chars().collect();
    while let Some(last) = chars.last().copied() {
        if matches!(
            last,
            '”' | '’' | '"' | '\'' | '）' | ')' | '】' | '》' | '」' | '』'
        ) {
            chars.pop();
        } else {
            break;
        }
    }
    matches!(
        chars.last().copied(),
        Some('。' | '.' | '!' | '！' | '?' | '？' | ';' | '；' | '…')
    )
}

fn split_sentences(line: &str) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut index = 0usize;
    while index < chars.len() {
        if is_sentence_punct(chars[index]) {
            index += 1;
            continue;
        }
        let start = index;
        while index < chars.len() && !is_sentence_punct(chars[index]) {
            index += 1;
        }
        while index < chars.len() && is_sentence_punct(chars[index]) {
            index += 1;
        }
        out.push(chars[start..index].iter().collect());
    }
    out
}

fn push_chunk_parts(part: &str, max_len: usize, chunks: &mut Vec<Chunk>) {
    let mut rest: Vec<char> = part.chars().collect();
    while rest.len() > max_len {
        let mut cut = max_len;
        let lower = ((max_len as f64) * 0.6).floor() as usize;
        for i in (lower + 1..=max_len).rev() {
            if is_split_punctuation(rest[i - 1]) {
                cut = i;
                break;
            }
        }
        let piece: String = rest[..cut].iter().collect();
        let trimmed = piece.trim();
        if !trimmed.is_empty() {
            chunks.push(Chunk {
                text: trimmed.to_string(),
                paragraph_end: false,
            });
        }
        rest = rest[cut..].to_vec();
    }
    let tail: String = rest.iter().collect();
    let trimmed = tail.trim();
    if !trimmed.is_empty() {
        chunks.push(Chunk {
            text: trimmed.to_string(),
            paragraph_end: false,
        });
    }
}

pub fn split_speech_text_detailed(text: &str, max_len: u32) -> Vec<Chunk> {
    let max_len = max_len.max(1) as usize;
    let clean = normalize_source(text);
    let mut chunks: Vec<Chunk> = Vec::new();
    for raw_line in clean.split('\n') {
        if raw_line.is_empty() {
            continue;
        }
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let before = chunks.len();
        let sentences = split_sentences(line);
        if sentences.is_empty() {
            push_chunk_parts(line, max_len, &mut chunks);
        } else {
            for sentence in sentences {
                let trimmed = sentence.trim();
                if !trimmed.is_empty() {
                    push_chunk_parts(trimmed, max_len, &mut chunks);
                }
            }
        }
        if chunks.len() > before && ends_with_sentence_punctuation(line) {
            if let Some(last) = chunks.last_mut() {
                last.paragraph_end = true;
            }
        }
    }
    if let Some(last) = chunks.last_mut() {
        last.paragraph_end = true;
    }
    chunks
}

fn html_body_text(markup: &[u8]) -> String {
    let text = String::from_utf8_lossy(markup);
    let mut out = String::new();
    let mut in_body = false;
    let mut body_depth: i32 = 0;
    let mut skip_depth: i32 = 0;
    let bytes = text.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'<' {
            if text[index..].starts_with("<!--") {
                if let Some(end) = text[index + 4..].find("-->") {
                    index = index + 4 + end + 3;
                } else {
                    break;
                }
                continue;
            }
            let Some(rel_end) = text[index..].find('>') else {
                break;
            };
            let end = index + rel_end;
            let raw = text[index + 1..end].trim();
            index = end + 1;
            if raw.is_empty() || raw.starts_with('!') || raw.starts_with('?') || raw.starts_with('[') {
                continue;
            }
            let mut content = raw;
            let closing = content.starts_with('/');
            if closing {
                content = content[1..].trim_start();
            }
            let self_closing = content.ends_with('/');
            let name_end = content
                .find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == ':' || ch == '-' || ch == '_'))
                .unwrap_or(content.len());
            let name = content[..name_end].to_ascii_uppercase();
            if name.is_empty() {
                continue;
            }
            if name == "BODY" {
                if closing {
                    if in_body {
                        body_depth -= 1;
                        if body_depth <= 0 {
                            in_body = false;
                        }
                    }
                } else {
                    in_body = true;
                    body_depth += 1;
                }
                continue;
            }
            if !in_body {
                continue;
            }
            if skip_depth > 0 {
                if is_skip_tag(&name) {
                    if closing {
                        skip_depth -= 1;
                    } else if !self_closing {
                        skip_depth += 1;
                    }
                }
                continue;
            }
            if is_skip_tag(&name) {
                if !closing && !self_closing {
                    skip_depth = 1;
                }
                continue;
            }
            if name == "BR" || is_block_tag(&name) {
                out.push('\n');
            }
        } else {
            let next = text[index..]
                .find('<')
                .map(|offset| index + offset)
                .unwrap_or(bytes.len());
            let segment = &text[index..next];
            if in_body && skip_depth == 0 && !segment.is_empty() {
                out.push_str(&html_escape::decode_html_entities(segment));
            }
            index = next;
        }
    }
    out
}

fn attr<'a, 'input>(node: Node<'a, 'input>, name: &str) -> &'a str {
    node.attributes()
        .find(|attribute| attribute.name() == name)
        .map(|attribute| attribute.value())
        .unwrap_or("")
}

fn local_tag(node: Node<'_, '_>) -> String {
    node.tag_name().name().to_ascii_lowercase()
}

fn normalize_href(href: &str) -> String {
    let value = href.split('#').next().unwrap_or("");
    let value = value.split('?').next().unwrap_or("");
    value.trim_start_matches("./").trim_start_matches('/').to_string()
}

fn resolve_href(base_file: &str, href: &str) -> String {
    let href = href.split('#').next().unwrap_or("");
    let href = href.split('?').next().unwrap_or("");
    let href = href.trim();
    if href.is_empty() {
        return normalize_href(base_file);
    }
    let mut parts: Vec<&str> = if href.starts_with('/') {
        Vec::new()
    } else {
        let base_dir = base_file.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
        if base_dir.is_empty() {
            Vec::new()
        } else {
            base_dir.split('/').filter(|part| !part.is_empty()).collect()
        }
    };
    for segment in href.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    normalize_href(&parts.join("/"))
}

fn nav_text(node: Node<'_, '_>) -> String {
    let raw: String = node
        .descendants()
        .filter_map(|child| if child.is_text() { child.text() } else { None })
        .collect();
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

struct ManifestItem {
    href: String,
    full_href: String,
    media_type: String,
    properties: String,
}

fn parse_epub_toc(
    archive: &mut ZipArchive<File>,
    manifest: &HashMap<String, ManifestItem>,
    spine_toc: &str,
) -> HashMap<String, String> {
    let mut titles: HashMap<String, String> = HashMap::new();
    let nav_item = manifest.values().find(|item| {
        item.properties.split_whitespace().any(|part| part == "nav")
    });
    if let Some(nav) = nav_item {
        if let Ok(mut file) = archive.by_name(&nav.full_href) {
            let mut data = String::new();
            if file.read_to_string(&mut data).is_ok() {
                if let Ok(doc) = Document::parse(&data) {
                    for elem in doc.descendants().filter(|node| node.is_element()) {
                        if local_tag(elem) != "nav" {
                            continue;
                        }
                        let nav_type = attr(elem, "type");
                        if !nav_type.split_whitespace().any(|part| part == "toc") && !titles.is_empty() {
                            continue;
                        }
                        for anchor in elem.descendants().filter(|node| node.is_element()) {
                            if local_tag(anchor) != "a" {
                                continue;
                            }
                            let href = attr(anchor, "href");
                            let label = nav_text(anchor);
                            if !href.is_empty() && !label.is_empty() {
                                let resolved = resolve_href(&nav.full_href, href);
                                titles.entry(resolved).or_insert(label);
                            }
                        }
                        if !titles.is_empty() {
                            break;
                        }
                    }
                }
            }
        }
    }
    let ncx_item = if !spine_toc.is_empty() {
        manifest.get(spine_toc)
    } else {
        None
    }
    .or_else(|| {
        manifest.values().find(|item| {
            item.media_type.to_ascii_lowercase().contains("dtbncx")
                || item.href.to_ascii_lowercase().ends_with(".ncx")
        })
    });
    if let Some(ncx) = ncx_item {
        if let Ok(mut file) = archive.by_name(&ncx.full_href) {
            let mut data = String::new();
            if file.read_to_string(&mut data).is_ok() {
                if let Ok(doc) = Document::parse(&data) {
                    for point in doc.descendants().filter(|node| node.is_element()) {
                        if local_tag(point) != "navpoint" {
                            continue;
                        }
                        let mut label = String::new();
                        let mut src = String::new();
                        for child in point.children().filter(|node| node.is_element()) {
                            match local_tag(child).as_str() {
                                "navlabel" if label.is_empty() => label = nav_text(child),
                                "content" if src.is_empty() => src = attr(child, "src").to_string(),
                                _ => {}
                            }
                        }
                        if !src.is_empty() && !label.is_empty() {
                            let resolved = resolve_href(&ncx.full_href, &src);
                            titles.entry(resolved).or_insert(label);
                        }
                    }
                }
            }
        }
    }
    titles
}

fn epub_chapters(book_path: &Path, max_chars: u32) -> Result<Vec<Chapter>, String> {
    let file = File::open(book_path).map_err(|e| format!("打开 EPUB 失败：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("解析 EPUB 压缩包失败：{e}"))?;
    let container_xml = {
        let mut text = String::new();
        archive
            .by_name("META-INF/container.xml")
            .map_err(|e| format!("EPUB 缺少 container.xml：{e}"))?
            .read_to_string(&mut text)
            .map_err(|e| format!("读取 container.xml 失败：{e}"))?;
        text
    };
    let container = Document::parse(&container_xml).map_err(|e| format!("解析 container.xml 失败：{e}"))?;
    let opf_path = container
        .descendants()
        .find(|node| node.is_element() && local_tag(*node) == "rootfile")
        .map(|node| attr(node, "full-path").to_string())
        .unwrap_or_default();
    if opf_path.is_empty() {
        return Err("EPUB 缺少 rootfile".into());
    }
    let opf_xml = {
        let mut text = String::new();
        archive
            .by_name(&opf_path)
            .map_err(|e| format!("EPUB 缺少 OPF 文件：{e}"))?
            .read_to_string(&mut text)
            .map_err(|e| format!("读取 OPF 失败：{e}"))?;
        text
    };
    let opf_root = Document::parse(&opf_xml).map_err(|e| format!("解析 OPF 失败：{e}"))?;
    let mut manifest: HashMap<String, ManifestItem> = HashMap::new();
    let mut spine_ids: Vec<String> = Vec::new();
    let mut spine_toc = String::new();
    for elem in opf_root.descendants().filter(|node| node.is_element()) {
        match local_tag(elem).as_str() {
            "item" => {
                let item_id = attr(elem, "id");
                let href = attr(elem, "href");
                if item_id.is_empty() || href.is_empty() {
                    continue;
                }
                let full_href = resolve_href(&opf_path, href);
                manifest.insert(
                    item_id.to_string(),
                    ManifestItem {
                        href: href.to_string(),
                        full_href,
                        media_type: attr(elem, "media-type").to_string(),
                        properties: attr(elem, "properties").to_string(),
                    },
                );
            }
            "spine" => {
                spine_toc = attr(elem, "toc").to_string();
            }
            "itemref" => {
                let idref = attr(elem, "idref");
                if !idref.is_empty() {
                    spine_ids.push(idref.to_string());
                }
            }
            _ => {}
        }
    }
    let titles = parse_epub_toc(&mut archive, &manifest, &spine_toc);
    let mut chapters = Vec::new();
    for (index, idref) in spine_ids.iter().enumerate() {
        let Some(item) = manifest.get(idref) else {
            chapters.push(Chapter {
                index,
                title: format!("第 {} 章", index + 1),
                href: String::new(),
                chunks: Vec::new(),
            });
            continue;
        };
        let full_href = item.full_href.clone();
        let normalized = normalize_href(&full_href);
        let mut title = titles.get(&normalized).cloned().unwrap_or_default();
        if title.is_empty() {
            title = format!("第 {} 章", index + 1);
        }
        let mut markup = Vec::new();
        if let Ok(mut file) = archive.by_name(&full_href) {
            let _ = file.read_to_end(&mut markup);
        }
        let body_text = html_body_text(&markup);
        let mut chunks: Vec<Chunk> = Vec::new();
        if !title.is_empty() && !speech_title_in_body(&title, &body_text) {
            let parts = split_speech_text_detailed(&title, max_chars);
            let total = parts.len();
            for (i, mut part) in parts.into_iter().enumerate() {
                part.paragraph_end = i + 1 == total;
                chunks.push(part);
            }
        }
        chunks.extend(split_speech_text_detailed(&body_text, max_chars));
        chapters.push(Chapter {
            index,
            title,
            href: item.href.clone(),
            chunks,
        });
    }
    Ok(chapters)
}

fn pdf_chapters(book_path: &Path, max_chars: u32) -> Result<Vec<Chapter>, String> {
    let pages = pdf_extract::extract_text_by_pages(book_path)
        .map_err(|e| format!("解析 PDF 失败：{e}"))?;
    let total = pages.len();
    let mut chapters = Vec::with_capacity(total);
    for (index, text) in pages.iter().enumerate() {
        chapters.push(Chapter {
            index,
            title: format!("第 {} / {} 页", index + 1, total),
            href: index.to_string(),
            chunks: split_speech_text_detailed(text, max_chars),
        });
    }
    Ok(chapters)
}

pub fn load_chapters(book_path: &Path, max_chars: u32) -> Result<Vec<Chapter>, String> {
    if !book_path.is_file() {
        return Err(format!("书籍不存在：{}", book_path.display()));
    }
    let ext = book_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "epub" => epub_chapters(book_path, max_chars),
        "pdf" => pdf_chapters(book_path, max_chars),
        _ => Err("仅支持 EPUB 或 PDF 书籍".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_text_and_marks_paragraph_end() {
        let chunks = split_speech_text_detailed("你好。世界！\n第二段", 80);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].text, "你好。");
        assert!(!chunks[0].paragraph_end);
        assert_eq!(chunks[1].text, "世界！");
        assert!(chunks[1].paragraph_end);
        assert_eq!(chunks[2].text, "第二段");
        assert!(chunks[2].paragraph_end);
    }

    #[test]
    fn extracts_body_text_and_skips_script() {
        let html = b"<html><head><title>x</title></head><body><p>Hello&nbsp;World</p><script>bad()</script><p>Next</p></body></html>";
        let text = html_body_text(html);
        assert!(text.contains("Hello\u{a0}World"));
        assert!(!text.contains("bad()"));
        assert!(text.contains("Next"));
    }

    #[test]
    fn speech_title_check_handles_chapter_prefix() {
        assert!(speech_title_in_body("第一章 开始", "开始 正文"));
        assert!(!speech_title_in_body("第一章 开始", "完全不同"));
    }
}
