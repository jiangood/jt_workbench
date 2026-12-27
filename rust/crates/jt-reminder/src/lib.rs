//! 提醒解析、重复规则、农历匹配与邮件 HTML。与 Python worker 行为保持一致。

mod lunar_data;

use chrono::{Datelike, NaiveDate};
use serde_json::Value;
use std::collections::BTreeSet;

pub const DEFAULT_LOOKAHEAD_DAYS: i64 = 400;
pub const DEFAULT_TIME: (u32, u32) = (9, 0);
pub const WEEKDAYS: [&str; 7] = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

/// 农历日期；`month` 为负数表示闰月（与 lunar_python 的 getMonth() 一致）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LunarDate {
    pub year: i32,
    pub month: i32,
    pub day: u32,
}

fn year_info(year: i32) -> Option<u32> {
    let idx = year - lunar_data::LUNAR_TABLE_START_YEAR;
    if idx < 0 {
        return None;
    }
    lunar_data::LUNAR_INFO.get(idx as usize).copied()
}

fn leap_month_of(info: u32) -> u32 {
    info & 0xF
}

fn leap_days_of(info: u32) -> u32 {
    if info & (1 << 4) != 0 {
        30
    } else {
        29
    }
}

fn month_days_of(info: u32, month: u32) -> u32 {
    if info & (1 << (4 + month)) != 0 {
        30
    } else {
        29
    }
}

fn year_months(year: i32) -> Option<Vec<(i32, u32)>> {
    let info = year_info(year)?;
    let leap = leap_month_of(info);
    let mut months = Vec::with_capacity(13);
    for month in 1..=12u32 {
        months.push((month as i32, month_days_of(info, month)));
        if leap == month {
            months.push((-(month as i32), leap_days_of(info)));
        }
    }
    Some(months)
}

fn year_days(year: i32) -> Option<i64> {
    Some(year_months(year)?.into_iter().map(|(_, d)| d as i64).sum())
}

/// 公历日期转农历（支持 1899..=2101 农历年）。
pub fn solar_to_lunar(date: NaiveDate) -> Option<LunarDate> {
    let epoch = NaiveDate::from_ymd_opt(1900, 1, 31)?; // 农历 1900-01-01
    let mut days = (date - epoch).num_days();
    let mut year = 1900i32;
    if days >= 0 {
        loop {
            if year > 2101 {
                return None;
            }
            let yd = year_days(year)?;
            if days < yd {
                break;
            }
            days -= yd;
            year += 1;
        }
    } else {
        loop {
            year -= 1;
            if year < lunar_data::LUNAR_TABLE_START_YEAR {
                return None;
            }
            days += year_days(year)?;
            if days >= 0 {
                break;
            }
        }
    }
    let mut remaining = days as u32;
    for (month, len) in year_months(year)? {
        if remaining < len {
            return Some(LunarDate {
                year,
                month,
                day: remaining + 1,
            });
        }
        remaining -= len;
    }
    None
}

#[derive(Clone, Debug, Default)]
pub struct Reminder {
    pub id: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub kind: Option<String>,
    pub lunar: bool,
    pub lunar_month: Option<i32>,
    pub lunar_day: Option<i32>,
    pub lunar_leap: bool,
    pub remind_offsets: i64,
    pub remind_offsets_json: String,
    pub remind_at: String,
    pub event_date: Option<NaiveDate>,
    pub enabled: bool,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

pub fn normalize_type(value: Option<&str>) -> String {
    value.unwrap_or("").trim().to_lowercase()
}

pub fn parse_offsets_json(raw: Option<&str>) -> Vec<i64> {
    let mut result = Vec::new();
    if let Some(raw) = raw {
        for part in raw.split(',') {
            if let Ok(value) = part.trim().parse::<i64>() {
                if value >= 0 && !result.contains(&value) {
                    result.push(value);
                }
            }
        }
    }
    result
}

fn to_int(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Null => None,
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<i64>().ok()
            }
        }
        _ => None,
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|v| v != 0.0).unwrap_or(false),
        Some(Value::String(s)) => {
            !s.trim().is_empty() && s.trim() != "0" && !s.eq_ignore_ascii_case("false")
        }
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

pub fn parse_date(value: Option<&Value>) -> Option<NaiveDate> {
    let text = match value? {
        Value::String(s) => s.trim().to_string(),
        Value::Null => return None,
        other => other.to_string(),
    };
    if text.is_empty() {
        return None;
    }
    let head: String = text.chars().take(10).collect();
    NaiveDate::parse_from_str(&head, "%Y-%m-%d").ok()
}

pub fn normalize_remind_at(value: Option<&str>) -> Option<String> {
    let text = value.unwrap_or("").trim();
    if text.is_empty() {
        return Some("09:00".into());
    }
    let (h, m) = text.split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let hour: u32 = h.parse().ok()?;
    let minute: u32 = m.parse().ok()?;
    let all_digits = h.chars().all(|c| c.is_ascii_digit()) && m.chars().all(|c| c.is_ascii_digit());
    if all_digits && hour <= 23 && minute <= 59 {
        Some(format!("{hour:02}:{minute:02}"))
    } else {
        None
    }
}

pub fn parse_time(value: &str) -> (u32, u32) {
    let text = value.trim();
    if text.is_empty() {
        return DEFAULT_TIME;
    }
    if let Some((h, m)) = text.split_once(':') {
        if let (Ok(hour), Ok(minute)) = (h.parse::<u32>(), m.parse::<u32>()) {
            return (hour, minute);
        }
    }
    DEFAULT_TIME
}

pub fn offsets_of_value(item: &Value) -> Vec<i64> {
    let raw = item.get("remindOffsetsJson").and_then(|v| v.as_str());
    let mut offsets = parse_offsets_json(raw);
    if offsets.is_empty() {
        if let Some(single) = to_int(item.get("remindOffsets")) {
            offsets = vec![single.max(0)];
        } else if item
            .get("remindOffsets")
            .map(|v| !v.is_null())
            .unwrap_or(false)
        {
            offsets = vec![0];
        }
    }
    if offsets.is_empty() {
        offsets = vec![0];
    }
    offsets
}

pub fn parse_reminder(data: &Value) -> Reminder {
    let lunar = truthy(data.get("lunar"));
    let mut kind = normalize_type(data.get("type").and_then(|v| v.as_str()));
    if lunar {
        kind = "yearly".into();
    }
    let offsets = offsets_of_value(data);
    let offsets_json = offsets
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let remind_at = normalize_remind_at(data.get("remindAt").and_then(|v| v.as_str()))
        .unwrap_or_else(|| "09:00".into());
    let title = data
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let description = data
        .get("description")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let enabled = match data.get("enabled") {
        None | Some(Value::Null) => true,
        Some(v) => truthy(Some(v)),
    };
    Reminder {
        id: data
            .get("id")
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .unwrap_or_default(),
        title,
        description,
        kind: if kind.is_empty() { None } else { Some(kind) },
        lunar,
        lunar_month: if lunar {
            to_int(data.get("lunarMonth")).map(|v| v as i32)
        } else {
            None
        },
        lunar_day: if lunar {
            to_int(data.get("lunarDay")).map(|v| v as i32)
        } else {
            None
        },
        lunar_leap: lunar && truthy(data.get("lunarLeap")),
        remind_offsets: offsets.iter().copied().max().unwrap_or(0),
        remind_offsets_json: offsets_json,
        remind_at,
        event_date: if lunar {
            None
        } else {
            parse_date(data.get("eventDate"))
        },
        enabled,
        created_at: to_int(data.get("createdAt")),
        updated_at: to_int(data.get("updatedAt")),
    }
}

pub fn matches(row: &Reminder, day: NaiveDate) -> bool {
    if row.lunar {
        if normalize_type(row.kind.as_deref()) != "yearly" {
            return false;
        }
        let (Some(month), Some(lunar_day)) = (row.lunar_month, row.lunar_day) else {
            return false;
        };
        let want_month = if row.lunar_leap { -month } else { month };
        let Some(lunar) = solar_to_lunar(day) else {
            return false;
        };
        return lunar.month == want_month && lunar.day as i32 == lunar_day;
    }
    let Some(anchor) = row.event_date else {
        return false;
    };
    if day < anchor {
        return false;
    }
    let kind = normalize_type(row.kind.as_deref());
    match kind.as_str() {
        "" => day == anchor,
        "daily" => true,
        "weekly" => (day - anchor).num_days() % 7 == 0,
        "monthly" => day.day() == clamp_day(anchor, day),
        "yearly" => day.month() == anchor.month() && day.day() == clamp_day(anchor, day),
        _ => false,
    }
}

fn clamp_day(anchor: NaiveDate, day: NaiveDate) -> u32 {
    let max_day = days_in_month(day.year(), day.month());
    anchor.day().min(max_day)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    let (ny, nm) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first = NaiveDate::from_ymd_opt(year, month, 1);
    let next = NaiveDate::from_ymd_opt(ny, nm, 1);
    match (first, next) {
        (Some(a), Some(b)) => (b - a).num_days() as u32,
        _ => 30,
    }
}

pub fn next_occurrence(row: &Reminder, start: NaiveDate, lookahead_days: i64) -> Option<NaiveDate> {
    if let Some(anchor) = row.event_date {
        if anchor > start + chrono::Duration::days(lookahead_days) {
            return Some(anchor);
        }
    }
    let limit = start + chrono::Duration::days(lookahead_days.max(0));
    let mut current = start;
    while current <= limit {
        if matches(row, current) {
            return Some(current);
        }
        current += chrono::Duration::days(1);
    }
    None
}

pub fn due_occurrence(row: &Reminder, today: NaiveDate, offsets: &[i64]) -> Option<NaiveDate> {
    for offset in offsets {
        let candidate = today + chrono::Duration::days((*offset).max(0));
        if matches(row, candidate) {
            return Some(candidate);
        }
    }
    None
}

pub fn escape_html(value: Option<&str>) -> String {
    value
        .unwrap_or("")
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn repeat_label(kind: Option<&str>) -> String {
    let Some(kind) = kind.map(str::trim).filter(|s| !s.is_empty()) else {
        return "单次".into();
    };
    match kind.to_lowercase().as_str() {
        "daily" => "每天".into(),
        "weekly" => "每周".into(),
        "monthly" => "每月".into(),
        "yearly" => "每年".into(),
        _ => kind.to_string(),
    }
}

pub fn offset_label(offsets: &[i64]) -> String {
    let leads: BTreeSet<i64> = offsets.iter().copied().filter(|v| *v > 0).collect();
    if leads.is_empty() {
        return "当天提醒".into();
    }
    let joined = leads
        .iter()
        .rev()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("/");
    let suffix = if offsets.contains(&0) {
        " 天 + 当天"
    } else {
        " 天"
    };
    format!("提前 {joined}{suffix}")
}

pub fn build_html(
    row: &Reminder,
    occurrence: NaiveDate,
    today: NaiveDate,
    offsets: &[i64],
) -> String {
    let mut parts = vec![format!(
        "<p><strong>{}</strong></p>",
        escape_html(row.title.as_deref())
    )];
    if let Some(desc) = row.description.as_deref() {
        if !desc.trim().is_empty() {
            parts.push(format!("<p>{}</p>", escape_html(Some(desc))));
        }
    }
    let days = (occurrence - today).num_days();
    let when = if days > 0 {
        format!("还有 {days} 天")
    } else if days == 0 {
        "就是今天".into()
    } else {
        format!("已过 {} 天", -days)
    };
    parts.push(format!(
        "<p>事件日期：{}（{}）</p>",
        occurrence.format("%Y-%m-%d"),
        when
    ));
    parts.push(format!(
        "<p style='color:#666'>{} · {}</p>",
        repeat_label(row.kind.as_deref()),
        offset_label(offsets)
    ));
    parts.push("<p style='color:#999;font-size:12px'>— 个人工作台</p>".into());
    parts.concat()
}

pub fn preview_occurrences(payload: &Value) -> Vec<Value> {
    let lunar = truthy(payload.get("lunar"));
    let mut row = parse_reminder(payload);
    row.lunar = lunar;
    row.kind = if lunar {
        Some("yearly".into())
    } else {
        payload
            .get("type")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
    };
    row.event_date = if lunar {
        None
    } else {
        parse_date(payload.get("eventDate"))
    };
    row.lunar_month = if lunar {
        to_int(payload.get("lunarMonth")).map(|v| v as i32)
    } else {
        None
    };
    row.lunar_day = if lunar {
        to_int(payload.get("lunarDay")).map(|v| v as i32)
    } else {
        None
    };
    row.lunar_leap = truthy(payload.get("lunarLeap")) && lunar;
    if lunar && (row.lunar_month.is_none() || row.lunar_day.is_none()) {
        return Vec::new();
    }
    if !lunar && row.event_date.is_none() {
        return Vec::new();
    }
    let Ok(today) = NaiveDate::parse_from_str(
        &chrono::Utc::now()
            .with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
            .format("%Y-%m-%d")
            .to_string(),
        "%Y-%m-%d",
    ) else {
        return Vec::new();
    };
    let mut cursor = today;
    let mut result = Vec::new();
    for _ in 0..3 {
        let Some(next_day) = next_occurrence(&row, cursor, 366 * 5) else {
            break;
        };
        let mut item = serde_json::json!({
            "date": next_day.format("%Y-%m-%d").to_string(),
            "weekday": WEEKDAYS[next_day.weekday().num_days_from_monday() as usize],
            "days": (next_day - today).num_days(),
        });
        if lunar {
            if let Some(lunar_day) = solar_to_lunar(next_day) {
                item["lunar"] = Value::String(format!(
                    "{}月{}",
                    lunar_month_name(lunar_day.month),
                    lunar_day_name(lunar_day.day)
                ));
            }
        }
        result.push(item);
        cursor = next_day + chrono::Duration::days(1);
    }
    result
}

fn lunar_month_name(month: i32) -> String {
    let leap = month < 0;
    let m = month.abs();
    let name = match m {
        1 => "正".to_string(),
        11 => "冬".to_string(),
        12 => "腊".to_string(),
        _ => format!("{}", m),
    };
    if leap {
        format!("闰{name}")
    } else {
        name
    }
}

fn lunar_day_name(day: u32) -> String {
    const DIGITS: [&str; 11] = [
        "", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十",
    ];
    match day {
        1..=10 => format!("初{}", DIGITS[day as usize]),
        11..=19 => format!("十{}", DIGITS[(day - 10) as usize]),
        20 => "二十".into(),
        21..=29 => format!("廿{}", DIGITS[(day - 20) as usize]),
        30 => "三十".into(),
        _ => day.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    #[test]
    fn lunar_conversion_matches_known_dates() {
        let l = solar_to_lunar(date(2026, 12, 27)).unwrap();
        assert_eq!((l.year, l.month, l.day), (2026, 11, 19));
        let l = solar_to_lunar(date(2026, 2, 17)).unwrap();
        assert_eq!((l.year, l.month, l.day), (2026, 1, 1));
        // 2025 闰六月
        let l = solar_to_lunar(date(2025, 7, 25)).unwrap();
        assert_eq!((l.year, l.month, l.day), (2025, -6, 1));
    }

    #[test]
    fn monthly_occurrence_clamps_month_end() {
        let row = Reminder {
            title: Some("月末".into()),
            kind: Some("monthly".into()),
            event_date: Some(date(2026, 1, 31)),
            ..Default::default()
        };
        assert_eq!(
            next_occurrence(&row, date(2026, 2, 1), 400),
            Some(date(2026, 2, 28))
        );
        assert_eq!(
            next_occurrence(&row, date(2026, 3, 1), 400),
            Some(date(2026, 3, 31))
        );
    }

    #[test]
    fn single_and_due_occurrence() {
        let row = Reminder {
            title: Some("单次".into()),
            event_date: Some(date(2026, 12, 20)),
            ..Default::default()
        };
        assert_eq!(
            next_occurrence(&row, date(2026, 12, 17), 400),
            Some(date(2026, 12, 20))
        );
        assert_eq!(
            due_occurrence(&row, date(2026, 12, 17), &[3]),
            Some(date(2026, 12, 20))
        );
        assert_eq!(due_occurrence(&row, date(2026, 12, 17), &[0]), None);
    }

    #[test]
    fn lunar_occurrence_matches_yearly() {
        let row = Reminder {
            title: Some("春节".into()),
            kind: Some("yearly".into()),
            lunar: true,
            lunar_month: Some(1),
            lunar_day: Some(1),
            lunar_leap: false,
            ..Default::default()
        };
        assert!(matches(&row, date(2026, 2, 17)));
        assert!(!matches(&row, date(2026, 2, 18)));
        assert_eq!(
            due_occurrence(&row, date(2026, 2, 14), &[3]),
            Some(date(2026, 2, 17))
        );
    }

    #[test]
    fn parses_sidecar_item_and_offsets() {
        let item = json!({
            "id": "r1",
            "title": " 生日 ",
            "lunar": true,
            "lunarMonth": 8,
            "lunarDay": 15,
            "lunarLeap": false,
            "remindOffsetsJson": "7,0",
            "remindAt": "08:30",
            "enabled": true
        });
        let row = parse_reminder(&item);
        assert_eq!(row.title.as_deref(), Some("生日"));
        assert_eq!(row.offsets_json(), "7,0");
        assert!(row.lunar);
        assert_eq!(offsets_of_value(&item), vec![7, 0]);
    }

    #[test]
    fn html_matches_legacy_format() {
        let row = parse_reminder(&json!({
            "id": "r1",
            "title": "测试<提醒>",
            "description": "备注 & 内容",
            "type": "",
            "eventDate": "2026-12-20",
            "remindOffsetsJson": "3,0"
        }));
        let html = build_html(&row, date(2026, 12, 20), date(2026, 12, 17), &[3, 0]);
        assert!(html.contains("<p><strong>测试&lt;提醒&gt;</strong></p>"));
        assert!(html.contains("<p>备注 &amp; 内容</p>"));
        assert!(html.contains("<p>事件日期：2026-12-20（还有 3 天）</p>"));
        assert!(html.contains("单次 · 提前 3 天 + 当天"));
    }

    #[test]
    fn preview_returns_three_dates() {
        let result = preview_occurrences(&json!({
            "lunar": true,
            "type": "yearly",
            "lunarMonth": 1,
            "lunarDay": 1,
            "lunarLeap": false
        }));
        assert_eq!(result.len(), 3);
        assert!(result.iter().all(|v| v.get("lunar").is_some()));
    }
}

impl Reminder {
    pub fn offsets_json(&self) -> &str {
        &self.remind_offsets_json
    }
}
