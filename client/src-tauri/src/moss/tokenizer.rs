//! MOSS-TTS-Nano SentencePiece BPE 分词器与文本切分（纯 Rust 移植）。

use serde_json::Value;
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use std::fs;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

const TYPE_NORMAL: i64 = 1;
const TYPE_USER_DEFINED: i64 = 4;
const TYPE_BYTE: i64 = 6;

#[derive(Clone)]
struct Piece {
    id: i32,
    score: f64,
    kind: i64,
}

struct MergeCandidate {
    left: usize,
    right: usize,
    merged: String,
    score: f64,
    length: usize,
    order: u64,
}

impl PartialEq for MergeCandidate {
    fn eq(&self, other: &Self) -> bool {
        self.left == other.left
            && self.right == other.right
            && self.merged == other.merged
            && self.score.total_cmp(&other.score) == Ordering::Equal
            && self.length == other.length
            && self.order == other.order
    }
}

impl Eq for MergeCandidate {}

impl Ord for MergeCandidate {
    fn cmp(&self, other: &Self) -> Ordering {
        self.score
            .total_cmp(&other.score)
            .then_with(|| self.length.cmp(&other.length))
            .then_with(|| other.order.cmp(&self.order))
    }
}

impl PartialOrd for MergeCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub struct MossTokenizer {
    pieces: HashMap<String, Piece>,
    byte_ids: HashMap<u8, i32>,
}

impl MossTokenizer {
    pub fn load(path: &Path) -> Result<Self, String> {
        if !path.is_file() {
            return Err(format!("缺少分词器文件：{}", path.display()));
        }
        let raw = fs::read_to_string(path).map_err(|e| format!("读取分词器失败：{e}"))?;
        let root: Value = serde_json::from_str(&raw).map_err(|e| format!("分词器格式无效：{e}"))?;
        let rows = root
            .get("pieces")
            .and_then(Value::as_array)
            .ok_or_else(|| "分词器缺少 pieces".to_string())?;
        let mut pieces = HashMap::with_capacity(rows.len() * 2);
        let mut byte_ids = HashMap::new();
        for (index, row) in rows.iter().enumerate() {
            let Some(item) = row.as_array() else { continue };
            if item.len() < 3 {
                continue;
            }
            let Some(piece) = item[0].as_str() else { continue };
            let score = item[1].as_f64().unwrap_or(0.0);
            let kind = item[2].as_i64().unwrap_or(0);
            if kind == TYPE_NORMAL || kind == TYPE_USER_DEFINED {
                pieces.insert(
                    piece.to_string(),
                    Piece {
                        id: index as i32,
                        score,
                        kind,
                    },
                );
            } else if kind == TYPE_BYTE {
                if let Some(value) = parse_byte_piece(piece) {
                    byte_ids.insert(value, index as i32);
                }
            }
        }
        if pieces.is_empty() {
            return Err("分词器词表为空".into());
        }
        Ok(Self { pieces, byte_ids })
    }

    pub fn encode(&self, text: &str) -> Vec<i32> {
        let normalized = normalize_text(text);
        if normalized.is_empty() {
            return Vec::new();
        }
        let mut symbols: Vec<String> = normalized.chars().map(|ch| ch.to_string()).collect();
        let total = symbols.len();
        if total == 0 {
            return Vec::new();
        }
        let mut alive = vec![true; total];
        let mut prev: Vec<isize> = (0..total).map(|i| i as isize - 1).collect();
        let mut next: Vec<isize> = (0..total)
            .map(|i| if i + 1 < total { i as isize + 1 } else { -1 })
            .collect();
        let mut order: u64 = 0;
        let mut queue: BinaryHeap<MergeCandidate> = BinaryHeap::new();

        let push = |left: usize,
                    alive: &Vec<bool>,
                    next: &Vec<isize>,
                    symbols: &Vec<String>,
                    pieces: &HashMap<String, Piece>,
                    queue: &mut BinaryHeap<MergeCandidate>,
                    order: &mut u64| {
            if !alive[left] {
                return;
            }
            let right = next[left];
            if right < 0 || !alive[right as usize] {
                return;
            }
            let right = right as usize;
            let merged = format!("{}{}", symbols[left], symbols[right]);
            let Some(piece) = pieces.get(&merged) else {
                return;
            };
            if piece.kind != TYPE_NORMAL && piece.kind != TYPE_USER_DEFINED {
                return;
            }
            let length = merged.encode_utf16().count();
            let current_order = *order;
            *order += 1;
            queue.push(MergeCandidate {
                left,
                right,
                merged,
                score: piece.score,
                length,
                order: current_order,
            });
        };

        for i in 0..total {
            push(
                i,
                &alive,
                &next,
                &symbols,
                &self.pieces,
                &mut queue,
                &mut order,
            );
        }
        while let Some(candidate) = queue.pop() {
            let left = candidate.left;
            let right = candidate.right;
            if left >= total
                || right >= total
                || !alive[left]
                || !alive[right]
                || next[left] != right as isize
            {
                continue;
            }
            if format!("{}{}", symbols[left], symbols[right]) != candidate.merged {
                continue;
            }
            symbols[left] = candidate.merged;
            alive[right] = false;
            next[left] = next[right];
            let after_right = next[right];
            if after_right >= 0 {
                prev[after_right as usize] = left as isize;
            }
            if prev[left] >= 0 {
                push(
                    prev[left] as usize,
                    &alive,
                    &next,
                    &symbols,
                    &self.pieces,
                    &mut queue,
                    &mut order,
                );
            }
            push(
                left,
                &alive,
                &next,
                &symbols,
                &self.pieces,
                &mut queue,
                &mut order,
            );
        }

        let mut out = Vec::new();
        for i in 0..total {
            if !alive[i] {
                continue;
            }
            let symbol = &symbols[i];
            if let Some(piece) = self.pieces.get(symbol) {
                if piece.kind == TYPE_NORMAL || piece.kind == TYPE_USER_DEFINED {
                    out.push(piece.id);
                    continue;
                }
            }
            for byte in symbol.as_bytes() {
                if let Some(id) = self.byte_ids.get(byte) {
                    out.push(*id);
                }
            }
        }
        out
    }
}

fn parse_byte_piece(piece: &str) -> Option<u8> {
    let lower = piece.to_ascii_lowercase();
    if !lower.starts_with("<0x") || !lower.ends_with('>') {
        return None;
    }
    u8::from_str_radix(&lower[3..lower.len() - 1], 16).ok()
}

fn is_format_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{00AD}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
    )
}

fn normalize_text(text: &str) -> String {
    let nfkc: String = text.nfkc().collect();
    let mut out = String::with_capacity(nfkc.len() + 4);
    let mut pending_space = false;
    for ch in nfkc.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if ch.is_control() || is_format_char(ch) {
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    let cleaned = out.trim_matches(' ');
    if cleaned.is_empty() {
        return String::new();
    }
    let mut result = String::with_capacity(cleaned.len() * 2);
    result.push('\u{2581}');
    for ch in cleaned.chars() {
        if ch == ' ' {
            result.push('\u{2581}');
        } else {
            result.push(ch);
        }
    }
    result
}

fn contains_cjk(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF)
    })
}

pub fn prepare_text(text: &str) -> String {
    let mut normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    normalized.retain(|ch| {
        !matches!(ch, '\u{200B}'..='\u{200F}' | '\u{FEFF}' | '\u{00AD}')
    });
    let mut collapsed = String::with_capacity(normalized.len());
    let mut in_space = false;
    for ch in normalized.chars() {
        if ch.is_whitespace() {
            if !in_space && !collapsed.is_empty() {
                collapsed.push(' ');
                in_space = true;
            }
        } else {
            in_space = false;
            collapsed.push(ch);
        }
    }
    let mut normalized = collapsed.trim().to_string();
    if normalized.is_empty() {
        return String::new();
    }
    let last = normalized.chars().last().unwrap();
    if contains_cjk(&normalized) {
        if !matches!(last, '.' | '!' | '?' | '。' | '！' | '？' | '；' | ';') {
            normalized.push('。');
        }
    } else if last.is_alphanumeric() {
        normalized.push('.');
    }
    normalized
}

fn is_sentence_ending(ch: char) -> bool {
    matches!(ch, '.' | '!' | '?' | '。' | '！' | '？' | '；' | ';')
}

fn is_clause_ending(ch: char) -> bool {
    matches!(
        ch,
        ',' | '，' | '、' | '。' | '！' | '？' | '；' | ';' | ':' | '：'
    )
}

fn is_closing_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '"' | '\'' | '”' | '’' | ')' | ']' | '}' | '）' | '】' | '》' | '」' | '』'
    )
}

fn split_by_punctuation(text: &str, punctuation: fn(char) -> bool) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut current = String::new();
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        current.push(ch);
        if punctuation(ch) {
            let mut lookahead = index + 1;
            while lookahead < chars.len() && is_closing_punctuation(chars[lookahead]) {
                current.push(chars[lookahead]);
                lookahead += 1;
            }
            let sentence = current.trim().to_string();
            if !sentence.is_empty() {
                out.push(sentence);
            }
            current.clear();
            while lookahead < chars.len() && chars[lookahead].is_whitespace() {
                lookahead += 1;
            }
            index = lookahead;
            continue;
        }
        index += 1;
    }
    let tail = current.trim().to_string();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

pub fn split_text_by_token_budget(
    tokenizer: &MossTokenizer,
    text: &str,
    max_tokens: usize,
) -> Vec<Vec<i32>> {
    let max_tokens = max_tokens.max(1);
    let mut result: Vec<Vec<i32>> = Vec::new();
    let mut current: Vec<i32> = Vec::new();

    fn flush(result: &mut Vec<Vec<i32>>, current: &mut Vec<i32>) {
        if !current.is_empty() {
            result.push(std::mem::take(current));
        }
    }

    let append_ids = |ids: Vec<i32>,
                      result: &mut Vec<Vec<i32>>,
                      current: &mut Vec<i32>| {
        if ids.is_empty() {
            return;
        }
        let merged_len = current.len() + ids.len();
        if merged_len <= max_tokens {
            current.extend(ids);
            return;
        }
        flush(result, current);
        if ids.len() <= max_tokens {
            *current = ids;
            return;
        }
        let mut offset = 0usize;
        while offset < ids.len() {
            let end = (offset + max_tokens).min(ids.len());
            result.push(ids[offset..end].to_vec());
            offset = end;
        }
    };

    let sentences = split_by_punctuation(text, is_sentence_ending);
    for sentence in sentences {
        let trimmed = sentence.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ids = tokenizer.encode(trimmed);
        if ids.len() <= max_tokens {
            append_ids(ids, &mut result, &mut current);
            continue;
        }
        let clauses = split_by_punctuation(trimmed, is_clause_ending);
        for clause in clauses {
            let clause_text = clause.trim();
            if clause_text.is_empty() {
                continue;
            }
            append_ids(tokenizer.encode(clause_text), &mut result, &mut current);
        }
    }
    flush(&mut result, &mut current);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepare_text_adds_punctuation_and_collapses_space() {
        assert_eq!(prepare_text("  你好 \n 世界 "), "你好 世界。");
        assert_eq!(prepare_text("hello  world"), "hello world.");
        assert_eq!(prepare_text("你好！"), "你好！");
    }
}
