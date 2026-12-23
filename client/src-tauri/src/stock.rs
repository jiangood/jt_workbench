use regex::Regex;
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;

const SINA_URL: &str = "https://hq.sinajs.cn/list=";
const TENCENT_URL: &str = "https://qt.gtimg.cn/q=";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

#[derive(Debug, Clone, Default)]
struct Valuation {
    pe: Option<f64>,
    pb: Option<f64>,
    dividend_yield: Option<f64>,
}

fn round_digits(value: f64, digits: i32) -> f64 {
    let scale = 10_f64.powi(digits);
    (value * scale + 0.5).floor() / scale
}

fn round2(value: f64) -> f64 {
    round_digits(value, 2)
}

fn round4(value: f64) -> f64 {
    round_digits(value, 4)
}

fn parse_float(text: &str) -> f64 {
    text.trim().parse::<f64>().unwrap_or(0.0)
}

fn positive_or_none(text: &str) -> Option<f64> {
    let value = text.trim().parse::<f64>().ok()?;
    if value > 0.0 {
        Some(value)
    } else {
        None
    }
}

fn non_negative_or_none(text: &str) -> Option<f64> {
    let value = text.trim().parse::<f64>().ok()?;
    if value >= 0.0 {
        Some(value)
    } else {
        None
    }
}

fn valid_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    if bytes.len() != 8 {
        return false;
    }
    let prefix = &code[..2];
    (prefix == "sh" || prefix == "sz" || prefix == "bj") && code[2..].bytes().all(|b| b.is_ascii_digit())
}

fn decode_gb18030(bytes: &[u8]) -> String {
    let (text, _, _) = encoding_rs::GB18030.decode(bytes);
    text.into_owned()
}

fn parse_tencent(text: &str) -> HashMap<String, Valuation> {
    let mut out = HashMap::new();
    let Ok(re) = Regex::new(r#"v_((?:sh|sz|bj)\d{6})="([^"]*)""#) else {
        return out;
    };
    for cap in re.captures_iter(text) {
        let Some(code) = cap.get(1).map(|m| m.as_str().to_string()) else {
            continue;
        };
        let Some(body) = cap.get(2).map(|m| m.as_str()) else {
            continue;
        };
        let fields: Vec<&str> = body.split('~').collect();
        if fields.len() <= 64 {
            continue;
        }
        out.insert(
            code,
            Valuation {
                pe: positive_or_none(fields[39]),
                pb: positive_or_none(fields[46]),
                dividend_yield: non_negative_or_none(fields[64]),
            },
        );
    }
    out
}

fn parse_sina(text: &str, valuations: &HashMap<String, Valuation>) -> Vec<Value> {
    let mut quotes = Vec::new();
    let Ok(re) = Regex::new(r#"hq_str_((?:sh|sz|bj)\d{6})="([^"]*)""#) else {
        return quotes;
    };
    for cap in re.captures_iter(text) {
        let Some(code) = cap.get(1).map(|m| m.as_str()) else {
            continue;
        };
        let Some(body) = cap.get(2).map(|m| m.as_str()) else {
            continue;
        };
        let fields: Vec<&str> = body.split(',').collect();
        if fields.len() < 32 {
            continue;
        }
        let prev_close = parse_float(fields[2]);
        let raw_price = parse_float(fields[3]);
        let pre_open = !(raw_price > 0.0);
        let base = if prev_close > 0.0 { prev_close } else { 0.0 };
        let price = if pre_open { base } else { raw_price };
        let change = if pre_open { 0.0 } else { price - base };
        let change_pct = if pre_open || base == 0.0 {
            0.0
        } else {
            change / base * 100.0
        };
        let valuation = valuations.get(code);
        quotes.push(json!({
            "code": code,
            "name": fields[0],
            "price": round2(price),
            "change": round2(change),
            "changePct": round4(change_pct),
            "preOpen": pre_open,
            "prevClose": round2(prev_close),
            "time": format!("{} {}", fields[30].trim(), fields[31].trim()).trim().to_string(),
            "pe": valuation.and_then(|v| v.pe),
            "pb": valuation.and_then(|v| v.pb),
            "dividendYield": valuation.and_then(|v| v.dividend_yield),
        }));
    }
    quotes
}

async fn fetch_tencent(client: &Client, codes: &str) -> Result<HashMap<String, Valuation>, String> {
    let resp = client
        .get(format!("{TENCENT_URL}{codes}"))
        .header("Referer", "https://gu.qq.com/")
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| format!("腾讯行情请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("腾讯行情返回 HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("腾讯行情读取失败：{e}"))?;
    let text = decode_gb18030(&bytes);
    Ok(parse_tencent(&text))
}

async fn fetch_sina(
    client: &Client,
    codes: &str,
    valuations: &HashMap<String, Valuation>,
) -> Result<Vec<Value>, String> {
    let resp = client
        .get(format!("{SINA_URL}{codes}"))
        .header("Referer", "https://finance.sina.com.cn")
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| format!("新浪行情请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("新浪行情返回 HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("新浪行情读取失败：{e}"))?;
    let text = decode_gb18030(&bytes);
    Ok(parse_sina(&text, valuations))
}

#[tauri::command]
pub async fn stock_quotes(codes: Vec<String>) -> Result<Value, String> {
    let mut normalized: Vec<String> = Vec::new();
    for raw in codes {
        let code = raw.trim().to_ascii_lowercase();
        if valid_code(&code) && !normalized.contains(&code) {
            normalized.push(code);
        }
    }
    if normalized.is_empty() {
        return Ok(json!({ "quotes": [] }));
    }
    let codes = normalized.join(",");
    let client = crate::http::client_builder(USER_AGENT)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建行情客户端失败：{e}"))?;
    let valuations = fetch_tencent(&client, &codes).await.unwrap_or_default();
    let quotes = fetch_sina(&client, &codes, &valuations).await?;
    Ok(json!({ "quotes": quotes }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tencent_valuations() {
        let fields = vec!["x"; 70];
        let mut body = fields.clone();
        body[39] = "5.6";
        body[46] = "0.8";
        body[64] = "3.5";
        let line = format!("v_sh600000=\"{}\";", body.join("~"));
        let result = parse_tencent(&line);
        let v = result.get("sh600000").expect("valuation");
        assert_eq!(v.pe, Some(5.6));
        assert_eq!(v.pb, Some(0.8));
        assert_eq!(v.dividend_yield, Some(3.5));
    }

    #[test]
    fn parses_sina_quotes_and_preopen_fallback() {
        let mut fields = vec!["0"; 33];
        fields[0] = "浦发银行";
        fields[2] = "10.50";
        fields[3] = "11.00";
        fields[30] = "2026-12-23";
        fields[31] = "15:00:00";
        let line = format!("var hq_str_sh600000=\"{}\";", fields.join(","));
        let quotes = parse_sina(&line, &HashMap::new());
        assert_eq!(quotes.len(), 1);
        assert_eq!(quotes[0]["code"], "sh600000");
        assert_eq!(quotes[0]["price"], 11.0);
        assert_eq!(quotes[0]["preOpen"], false);

        let mut preopen = vec!["0"; 33];
        preopen[2] = "10.50";
        preopen[3] = "0";
        let line2 = format!("var hq_str_sz000001=\"{}\";", preopen.join(","));
        let quotes2 = parse_sina(&line2, &HashMap::new());
        assert_eq!(quotes2[0]["price"], 10.5);
        assert_eq!(quotes2[0]["preOpen"], true);
    }

    #[test]
    fn validates_codes() {
        assert!(valid_code("sh600000"));
        assert!(valid_code("sz000001"));
        assert!(valid_code("bj430047"));
        assert!(!valid_code("600000"));
        assert!(!valid_code("hk00700"));
    }
}
