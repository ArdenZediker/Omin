//! 联网工具：web_search（聚合 DuckDuckGo + Bing 检索）与 web_fetch（网页抓取转纯文本）。
//!
//! 无第三方搜索 API 依赖：web_search 依次尝试 DuckDuckGo HTML/Lite 与 Bing/Bing-CN 端点解析，
//! web_fetch 用 reqwest 抓取后做轻量 HTML→文本转换（实体解码、去脚本样式、保留链接）。

use base64::Engine as _;
use futures_util::stream::{FuturesUnordered, StreamExt};
use regex::Regex;
use reqwest::Client;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MAX_FETCH_BYTES: usize = 3 * 1024 * 1024;
const SEARCH_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const SEARCH_CACHE_MAX_ENTRIES: usize = 128;

#[derive(Clone)]
struct SearchCacheEntry {
    results: Vec<WebSearchResult>,
    created_at: Instant,
}

fn search_cache() -> &'static Mutex<HashMap<String, SearchCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, SearchCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn http_client_with_timeout(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| format!("HTTP 客户端构建失败: {e}"))
}

fn http_client() -> Result<Client, String> {
    http_client_with_timeout(20)
}

// ---------- 数据结构 ----------

#[derive(Clone, Serialize, Debug)]
pub(crate) struct WebSearchResult {
    pub(crate) title: String,
    pub(crate) url: String,
    pub(crate) snippet: String,
}

#[derive(Serialize, Debug)]
pub(crate) struct WebFetchLink {
    pub(crate) url: String,
    pub(crate) text: String,
}

#[derive(Serialize, Debug)]
pub(crate) struct WebFetchResult {
    pub(crate) url: String,
    pub(crate) final_url: String,
    pub(crate) title: String,
    pub(crate) content_type: String,
    pub(crate) text: String,
    pub(crate) links: Vec<WebFetchLink>,
}

// ---------- 文本工具 ----------

/// 解码常见 HTML 实体（具名 + 十进制/十六进制数字实体）。
fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi) = input[i..].find(';') {
                let entity = &input[i + 1..i + semi];
                let decoded = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some('\u{00A0}'),
                    _ => {
                        let code = if let Some(hex) = entity
                            .strip_prefix("#x")
                            .or_else(|| entity.strip_prefix("#X"))
                        {
                            u32::from_str_radix(hex, 16).ok()
                        } else if let Some(dec) = entity.strip_prefix('#') {
                            dec.parse::<u32>().ok()
                        } else {
                            None
                        };
                        code.and_then(char::from_u32)
                    }
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += semi + 1;
                    continue;
                }
            }
        }
        // 逐字符推进（UTF-8 安全：直接克隆剩余切片的下一个 char）。
        let ch = input[i..].chars().next().unwrap_or('\u{FFFD}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 去掉残余标签并规范化空白。
fn clean_text(input: &str) -> String {
    let tag_re = Regex::new(r"<[^>]+>").expect("静态正则");
    let without_tags = tag_re.replace_all(input, " ");
    let decoded = decode_entities(&without_tags);
    let mut lines: Vec<String> = Vec::new();
    for line in decoded.split('\n') {
        let trimmed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if trimmed.is_empty() {
            if lines
                .last()
                .map(|l: &String| !l.is_empty())
                .unwrap_or(false)
            {
                lines.push(String::new());
            }
        } else {
            lines.push(trimmed);
        }
    }
    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines.join("\n")
}

/// 百分号解码（处理 uddg= 重定向参数）。
fn percent_decode(input: &str) -> String {
    let replaced = input.replace('+', " ");
    let bytes = replaced.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &replaced[i + 1..i + 3];
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------- web_search ----------

/// 搜索后端枚举。
#[derive(Clone, Copy, Debug)]
enum SearchProvider {
    DuckDuckGoHtml,
    DuckDuckGoLite,
    BingGlobal,
    BingCn,
}

impl SearchProvider {
    fn label(self) -> &'static str {
        match self {
            SearchProvider::DuckDuckGoHtml => "DuckDuckGo HTML",
            SearchProvider::DuckDuckGoLite => "DuckDuckGo Lite",
            SearchProvider::BingGlobal => "Bing",
            SearchProvider::BingCn => "Bing CN",
        }
    }
}

/// 从 DDG 重定向链接中还原真实 URL（//duckduckgo.com/l/?uddg=<encoded>&rut=...）。
fn resolve_ddg_href(href: &str) -> String {
    let trimmed = href.trim();
    if let Some(pos) = trimmed.find("uddg=") {
        let encoded = &trimmed[pos + 5..];
        let end = encoded.find('&').unwrap_or(encoded.len());
        let decoded = percent_decode(&encoded[..end]);
        if decoded.starts_with("http") {
            return decoded;
        }
    }
    if trimmed.starts_with("//") {
        format!("https:{trimmed}")
    } else {
        trimmed.to_string()
    }
}

/// 从 Bing 重定向链接（/ck/a?...&u=a1<base64>）中还原真实 URL。
fn resolve_bing_url(href: &str) -> String {
    let trimmed = href.trim();
    if let Some(u_pos) = trimmed.find("u=a1") {
        let encoded = &trimmed[u_pos + 4..];
        let end = encoded.find('&').unwrap_or(encoded.len());
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&encoded[..end]) {
            if let Ok(url) = String::from_utf8(bytes) {
                if url.starts_with("http") {
                    return url;
                }
            }
        }
    }
    if trimmed.starts_with("//") {
        format!("https:{trimmed}")
    } else if trimmed.starts_with('/') {
        "https://www.bing.com".to_string() + trimmed
    } else {
        trimmed.to_string()
    }
}

fn parse_ddg_html(html: &str, limit: usize) -> Vec<WebSearchResult> {
    let link_re =
        Regex::new(r#"(?is)<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#)
            .expect("静态正则");
    let snippet_re = Regex::new(
        r#"(?is)<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div)>"#,
    )
    .expect("静态正则");
    let snippets: Vec<String> = snippet_re
        .captures_iter(html)
        .map(|c| clean_text(&c[1]))
        .collect();
    link_re
        .captures_iter(html)
        .enumerate()
        .take(limit)
        .map(|(idx, cap)| WebSearchResult {
            title: clean_text(&cap[2]),
            url: resolve_ddg_href(&cap[1]),
            snippet: snippets.get(idx).cloned().unwrap_or_default(),
        })
        .filter(|r| !r.title.is_empty() && r.url.starts_with("http"))
        .collect()
}

fn parse_ddg_lite(html: &str, limit: usize) -> Vec<WebSearchResult> {
    let link_re =
        Regex::new(r#"(?is)<a[^>]*class="result-link"[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#)
            .expect("静态正则");
    let snippet_re =
        Regex::new(r#"(?is)<td[^>]*class="result-snippet"[^>]*>(.*?)</td>"#).expect("静态正则");
    let snippets: Vec<String> = snippet_re
        .captures_iter(html)
        .map(|c| clean_text(&c[1]))
        .collect();
    link_re
        .captures_iter(html)
        .enumerate()
        .take(limit)
        .map(|(idx, cap)| WebSearchResult {
            title: clean_text(&cap[2]),
            url: resolve_ddg_href(&cap[1]),
            snippet: snippets.get(idx).cloned().unwrap_or_default(),
        })
        .filter(|r| !r.title.is_empty() && r.url.starts_with("http"))
        .collect()
}

fn parse_bing_html(html: &str, limit: usize) -> Vec<WebSearchResult> {
    let item_re =
        Regex::new(r#"(?is)<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>(.*?)</li>"#).expect("静态正则");
    let link_re = Regex::new(r#"(?is)<a[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#).expect("静态正则");
    let snippet_re = Regex::new(r#"(?is)<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>(.*?)</div>"#)
        .expect("静态正则");
    let p_re = Regex::new(r#"(?is)<p[^>]*>(.*?)</p>"#).expect("静态正则");

    let mut results = Vec::new();
    for cap in item_re.captures_iter(html) {
        let item = &cap[1];
        // 跳过 Bing 内部搜索链接，取第一个有效结果链接。
        for link_cap in link_re.captures_iter(item) {
            let raw_url = link_cap[1].trim();
            if raw_url.starts_with("/search?q=")
                || raw_url.starts_with("https://www.bing.com/search?q=")
            {
                continue;
            }
            let url = resolve_bing_url(raw_url);
            let title = clean_text(&link_cap[2]);
            let snippet = snippet_re
                .captures(item)
                .and_then(|c| p_re.captures(&c[1]).map(|p| clean_text(&p[1])))
                .unwrap_or_default();
            if !title.is_empty() && url.starts_with("http") {
                results.push(WebSearchResult {
                    title,
                    url,
                    snippet,
                });
                break;
            }
        }
        if results.len() >= limit {
            break;
        }
    }
    results
}

async fn search_with_provider(
    provider: SearchProvider,
    client: &Client,
    query: &str,
    limit: usize,
) -> Result<Vec<WebSearchResult>, String> {
    let (resp, parser): (reqwest::Response, fn(&str, usize) -> Vec<WebSearchResult>) =
        match provider {
            SearchProvider::DuckDuckGoHtml => {
                let resp = client
                    .post("https://html.duckduckgo.com/html/")
                    .form(&[("q", query), ("b", "")])
                    .send()
                    .await
                    .map_err(|e| format!("{} 请求失败: {e}", provider.label()))?;
                (resp, parse_ddg_html)
            }
            SearchProvider::DuckDuckGoLite => {
                let resp = client
                    .get("https://lite.duckduckgo.com/lite/")
                    .query(&[("q", query)])
                    .send()
                    .await
                    .map_err(|e| format!("{} 请求失败: {e}", provider.label()))?;
                (resp, parse_ddg_lite)
            }
            SearchProvider::BingGlobal => {
                let resp = client
                    .get("https://www.bing.com/search")
                    .query(&[("q", query), ("setmkt", "en-US"), ("setlang", "en")])
                    .header("Accept-Language", "zh-CN,zh;q=0.9,en-US,en;q=0.8")
                    .send()
                    .await
                    .map_err(|e| format!("{} 请求失败: {e}", provider.label()))?;
                (resp, parse_bing_html)
            }
            SearchProvider::BingCn => {
                let resp = client
                    .get("https://cn.bing.com/search")
                    .query(&[("q", query), ("setmkt", "zh-CN"), ("setlang", "zh")])
                    .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                    .send()
                    .await
                    .map_err(|e| format!("{} 请求失败: {e}", provider.label()))?;
                (resp, parse_bing_html)
            }
        };

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("{} HTTP {status}", provider.label()));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("{} 读取失败: {e}", provider.label()))?;
    let results = parser(&body, limit);
    if results.is_empty() {
        return Err(format!("{} 无结果或被反爬", provider.label()));
    }
    Ok(results)
}

/// 并发收集多个搜索后端，在窗口内聚合、去重并按相关性排序。
async fn multi_provider_search(query: &str, limit: usize) -> Result<Vec<WebSearchResult>, String> {
    // 搜索请求单独使用较短超时；先保留一个有限等待窗口，避免所有源都可达时把工具拖满 30 秒。
    let client = http_client_with_timeout(10)?;
    let cache_key = format!("{}|{}", query.to_lowercase(), limit);
    if let Ok(cache) = search_cache().lock() {
        if let Some(entry) = cache.get(&cache_key) {
            if entry.created_at.elapsed() < SEARCH_CACHE_TTL {
                return Ok(entry.results.clone());
            }
        }
    }

    let providers = [
        SearchProvider::DuckDuckGoHtml,
        SearchProvider::DuckDuckGoLite,
        SearchProvider::BingGlobal,
        SearchProvider::BingCn,
    ];
    let mut searches = FuturesUnordered::new();
    for provider in providers {
        let provider_client = client.clone();
        searches.push(async move {
            (
                provider,
                search_with_provider(provider, &provider_client, query, limit).await,
            )
        });
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut provider_results: Vec<(SearchProvider, Vec<WebSearchResult>)> = Vec::new();
    let mut errors = Vec::with_capacity(providers.len());
    while let Some((provider, result)) = tokio::time::timeout_at(deadline, searches.next())
        .await
        .ok()
        .flatten()
    {
        match result {
            Ok(results) if !results.is_empty() => provider_results.push((provider, results)),
            Ok(_) => {}
            Err(error) => errors.push(format!("{}: {error}", provider.label())),
        }
    }
    if provider_results.is_empty() {
        return Err(format!("所有搜索后端均不可用：{}", errors.join("；")));
    }
    let results = rank_merged_results(query, &provider_results, limit);
    if let Ok(mut cache) = search_cache().lock() {
        if cache.len() >= SEARCH_CACHE_MAX_ENTRIES {
            cache.retain(|_, entry| entry.created_at.elapsed() < SEARCH_CACHE_TTL);
            while cache.len() >= SEARCH_CACHE_MAX_ENTRIES {
                let Some(oldest_key) = cache
                    .iter()
                    .min_by_key(|(_, entry)| entry.created_at)
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                cache.remove(&oldest_key);
            }
        }
        cache.insert(
            cache_key,
            SearchCacheEntry {
                results: results.clone(),
                created_at: Instant::now(),
            },
        );
    }
    Ok(results)
}

#[tauri::command]
pub(crate) async fn web_search(
    query: String,
    limit: Option<usize>,
) -> Result<Vec<WebSearchResult>, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err("搜索关键词不能为空".to_string());
    }
    let limit = limit.unwrap_or(8).clamp(1, 15);
    multi_provider_search(&query, limit).await
}

/// 去掉追踪参数并统一尾部斜杠，避免同一页面被多个搜索源重复计分。
fn normalize_result_url(raw_url: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(raw_url) else {
        return raw_url.trim_end_matches('/').to_lowercase();
    };
    url.set_fragment(None);
    if let Some(host) = url.host_str() {
        if host.eq_ignore_ascii_case("duckduckgo.com") || host.ends_with(".duckduckgo.com") {
            if let Some(encoded) = url
                .query_pairs()
                .find(|(key, _)| key == "uddg")
                .map(|(_, value)| value.into_owned())
            {
                return normalize_result_url(&encoded);
            }
        }
    }
    let tracking_prefixes = ["utm_", "ref_", "gclid", "fbclid", "msclkid", "spm"];
    let filtered: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, value)| {
            let key = key.to_ascii_lowercase();
            !tracking_prefixes
                .iter()
                .any(|prefix| key.starts_with(prefix))
                && key != "source"
                && !(key == "from" && value.len() <= 64)
        })
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.query_pairs_mut().clear();
    if !filtered.is_empty() {
        url.query_pairs_mut()
            .extend_pairs(filtered.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    }
    let path = url.path().trim_end_matches('/').to_string();
    url.set_path(&path);
    url.as_str()
        .trim_end_matches('?')
        .trim_end_matches('&')
        .to_string()
}

// ---------- web_fetch ----------

/// 提取 <title>（需在移除 head 之前调用）。
fn extract_title(html: &str) -> String {
    let re = Regex::new(r"(?is)<title[^>]*>(.*?)</title>").expect("静态正则");
    re.captures(html)
        .map(|c| clean_text(&c[1]))
        .unwrap_or_default()
}

/// 轻量 HTML→纯文本：去注释/脚本/样式，块级标签转换行，列表加圆点。
fn html_to_text(html: &str) -> String {
    let comment_re = Regex::new(r"(?s)<!--.*?-->").expect("静态正则");
    let block_re = Regex::new(
        r#"(?i)<br[^>]*>|</(p|div|li|tr|h[1-6]|section|article|blockquote|table|ul|ol)>"#,
    )
    .expect("静态正则");
    let li_re = Regex::new(r"(?i)<li[^>]*>").expect("静态正则");
    // Rust regex 不支持反向引用，脚本类标签逐个构建移除正则（进程内缓存）。
    static HIDDEN_RES: std::sync::OnceLock<Vec<Regex>> = std::sync::OnceLock::new();
    let hidden_res = HIDDEN_RES.get_or_init(|| {
        ["script", "style", "noscript", "svg", "template"]
            .iter()
            .map(|tag| Regex::new(&format!(r"(?is)<{tag}[^>]*>.*?</{tag}>")).expect("静态正则"))
            .collect()
    });
    let tag_re = Regex::new(r"<[^>]+>").expect("静态正则");

    let stage1 = comment_re.replace_all(html, "");
    let mut stage2 = stage1.into_owned();
    for re in hidden_res {
        stage2 = re.replace_all(&stage2, "").into_owned();
    }
    let stage3 = block_re.replace_all(&stage2, "\n");
    let stage4 = li_re.replace_all(&stage3, "• ");
    // 内联标签（<b>/<span>/<a> 等）直接移除，不引入空格（避免拆散 CJK 文本）。
    let stage5 = tag_re.replace_all(&stage4, "");
    let decoded = decode_entities(&stage5);
    let mut lines: Vec<String> = Vec::new();
    for line in decoded.split('\n') {
        let trimmed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if trimmed.is_empty() {
            if lines
                .last()
                .map(|l: &String| !l.is_empty())
                .unwrap_or(false)
            {
                lines.push(String::new());
            }
        } else {
            lines.push(trimmed);
        }
    }
    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines.join("\n")
}

/// 抽取正文中的站外链接（绝对 URL，去重，cap 30 条）。
fn extract_links(html: &str) -> Vec<WebFetchLink> {
    let re =
        Regex::new(r#"(?is)<a\s[^>]*href="(https?://[^"\s]+)"[^>]*>(.*?)</a>"#).expect("静态正则");
    let mut seen = std::collections::HashSet::new();
    let mut links = Vec::new();
    for cap in re.captures_iter(html) {
        let url = decode_entities(&cap[1]).trim().to_string();
        let text = clean_text(&cap[2]);
        if url.is_empty() || !seen.insert(url.clone()) {
            continue;
        }
        links.push(WebFetchLink { url, text });
        if links.len() >= 30 {
            break;
        }
    }
    links
}

#[tauri::command]
pub(crate) async fn web_fetch(
    url: String,
    max_chars: Option<usize>,
) -> Result<WebFetchResult, String> {
    let url = url.trim().to_string();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持 http/https 链接".to_string());
    }
    let client = http_client()?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("抓取失败: {e}"))?;
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("抓取失败：HTTP {status}（{final_url}）"));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?;
    let slice = &bytes[..bytes.len().min(MAX_FETCH_BYTES)];
    let body = String::from_utf8_lossy(slice).into_owned();

    let lower_ct = content_type.to_lowercase();
    let (title, text, links) = if lower_ct.contains("html") {
        let title = extract_title(&body);
        let text = html_to_text(&body);
        let links = extract_links(&body);
        (title, text, links)
    } else {
        // 纯文本 / JSON / Markdown 等直接返回原文。
        (String::new(), body, Vec::new())
    };

    let max_chars = max_chars.unwrap_or(12000).clamp(200, 50_000);
    let mut text = text;
    if text.chars().count() > max_chars {
        text = text.chars().take(max_chars).collect();
        text.push_str("\n\n[内容已截断]");
    }

    Ok(WebFetchResult {
        url,
        final_url,
        title,
        content_type,
        text,
        links,
    })
}

// ---------- 单元测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_entities_handles_named_and_numeric() {
        assert_eq!(
            decode_entities("a&amp;b&nbsp;&lt;x&gt;&#20013;&#x4E2D;"),
            "a&b\u{00A0}<x>中中"
        );
    }

    #[test]
    fn resolve_ddg_redirect() {
        let href = "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&rut=abc";
        assert_eq!(resolve_ddg_href(href), "https://example.com/page");
    }

    #[test]
    fn parse_ddg_html_extracts_results() {
        let html = r#"
        <div class="result">
          <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdoc.rust-lang.org%2F">Rust <b>Doc</b></a>
          <div class="result__snippet">The <em>programming</em> language</div>
        </div>"#;
        let results = parse_ddg_html(html, 8);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].url, "https://doc.rust-lang.org/");
        assert_eq!(results[0].title, "Rust Doc");
        assert_eq!(results[0].snippet, "The programming language");
    }

    #[test]
    fn resolve_bing_redirect_decodes_base64() {
        // "https://example.com/" 的 base64 标准编码。
        let encoded = base64::engine::general_purpose::STANDARD.encode("https://example.com/");
        let href = format!("https://www.bing.com/ck/a?!&&p=xyz&u=a1{encoded}");
        assert_eq!(resolve_bing_url(&href), "https://example.com/");

        // 直接 URL 原样返回。
        assert_eq!(
            resolve_bing_url("https://doc.rust-lang.org/"),
            "https://doc.rust-lang.org/"
        );
    }

    #[test]
    fn parse_bing_html_extracts_results() {
        let html = r#"
        <ol id="b_results">
          <li class="b_algo">
            <h2><a href="https://doc.rust-lang.org/">Rust <strong>Doc</strong></a></h2>
            <div class="b_caption">
              <p>The <em>programming</em> language</p>
            </div>
          </li>
          <li class="b_algo">
            <h2><a href="/search?q=internal">Related</a></h2>
          </li>
        </ol>"#;
        let results = parse_bing_html(html, 8);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].url, "https://doc.rust-lang.org/");
        assert_eq!(results[0].title, "Rust Doc");
        assert_eq!(results[0].snippet, "The programming language");
    }

    #[test]
    fn html_to_text_strips_and_keeps_structure() {
        let html = r#"<html><head><title>T</title><script>var x=1;</script></head>
        <body><h1>标题</h1><p>第一段 <b>加粗</b>。</p><ul><li>甲</li><li>乙</li></ul></body></html>"#;
        let title = extract_title(html);
        assert_eq!(title, "T");
        let text = html_to_text(html);
        assert!(text.contains("标题"));
        assert!(text.contains("第一段 加粗。"));
        assert!(text.contains("• 甲"));
        assert!(!text.contains("var x=1"));
    }

    #[test]
    fn normalize_result_url_strips_tracking_and_ddg_redirect() {
        assert_eq!(
            normalize_result_url("https://example.com/docs/?utm_source=x#golang"),
            "https://example.com/docs"
        );
        assert_eq!(
            normalize_result_url(
                "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%2F&rut=abc"
            ),
            "https://example.com/a"
        );
    }

    #[test]
    fn rank_merged_results_prefers_multi_source_hits() {
        let query = "龙江镇 产业集群";
        let weak = WebSearchResult {
            title: "龙江县航空产业园区招商".into(),
            url: "https://example.com/weak".into(),
            snippet: "龙江县航空产业招商政策".into(),
        };
        let strong = WebSearchResult {
            title: "龙江镇产业集群发展报告".into(),
            url: "https://example.com/strong".into(),
            snippet: "龙江镇产业集群现状与结构".into(),
        };
        let provider_results = vec![
            (
                SearchProvider::DuckDuckGoHtml,
                vec![weak.clone(), strong.clone()],
            ),
            (SearchProvider::BingGlobal, vec![strong]),
        ];
        let results = rank_merged_results(query, &provider_results, 2);
        assert_eq!(results[0].url, "https://example.com/strong");
    }

    #[test]
    fn rank_merged_results_deduplicates_normalized_urls() {
        let query = "rust doc";
        let first = WebSearchResult {
            title: "Rust Doc".into(),
            url: "https://example.com/a?utm_source=ddg".into(),
            snippet: "Rust documentation".into(),
        };
        let duplicate = WebSearchResult {
            title: "Rust Doc".into(),
            url: "https://example.com/a/?utm_medium=bing".into(),
            snippet: "Rust documentation".into(),
        };
        let provider_results = vec![
            (SearchProvider::DuckDuckGoHtml, vec![first]),
            (SearchProvider::BingGlobal, vec![duplicate]),
        ];
        let results = rank_merged_results(query, &provider_results, 5);
        assert_eq!(results.len(), 1);
    }

    #[tokio::test]
    async fn web_fetch_rejects_non_http() {
        let err = web_fetch("ftp://example.com".into(), None)
            .await
            .unwrap_err();
        assert!(err.contains("http"));
    }
}
/// 按查询词、标题、摘要、URL 和多源命中情况给结果排序；相同 URL 只保留信息量最大的一条。
fn rank_merged_results(
    query: &str,
    provider_results: &[(SearchProvider, Vec<WebSearchResult>)],
    limit: usize,
) -> Vec<WebSearchResult> {
    let normalized_query = query.to_lowercase();
    let query_terms: Vec<String> = normalized_query
        .split(|c: char| c.is_whitespace() || ",.;、，。；：()（）[]【】\"'".contains(c))
        .map(str::trim)
        .filter(|term| term.len() >= 2)
        .map(String::from)
        .collect();
    let chinese_bigrams: Vec<String> = if normalized_query
        .chars()
        .any(|c| c >= '\u{4E00}' && c <= '\u{9FFF}')
    {
        normalized_query
            .chars()
            .filter(|&c| c >= '\u{4E00}' && c <= '\u{9FFF}')
            .collect::<Vec<_>>()
            .windows(2)
            .map(|window| window.iter().collect())
            .collect()
    } else {
        Vec::new()
    };

    struct ScoredResult {
        result: WebSearchResult,
        score: f64,
    }

    let mut grouped: Vec<ScoredResult> = Vec::new();
    for (provider, results) in provider_results {
        for (position, result) in results.iter().enumerate() {
            let title = result.title.to_lowercase();
            let snippet = result.snippet.to_lowercase();
            let url = result.url.to_lowercase();
            let mut score = 0.0;
            for term in &query_terms {
                if title.contains(term) {
                    score += 5.0;
                }
                if snippet.contains(term) {
                    score += 1.5;
                }
                if url.contains(term) {
                    score += 1.0;
                }
            }
            for bigram in &chinese_bigrams {
                if title.contains(bigram) {
                    score += 2.0;
                }
                if snippet.contains(bigram) {
                    score += 0.6;
                }
            }
            let exact = !normalized_query.is_empty()
                && (title.contains(&normalized_query) || snippet.contains(&normalized_query));
            if exact {
                score += 2.0;
            }
            let providers: usize = provider_results
                .iter()
                .filter(|(_, items)| {
                    items.iter().any(|item| {
                        normalize_result_url(&item.url) == normalize_result_url(&result.url)
                    })
                })
                .count();
            score += (providers as f64 - 1.0).max(0.0) * 2.0;
            score -= position.min(10) as f64 * 0.15;
            score -= 0.1 * *provider as usize as f64; // 依赖枚举顺序作为同分时的稳定性权重。
            if let Some(existing) = grouped.iter_mut().find(|item| {
                normalize_result_url(&item.result.url) == normalize_result_url(&result.url)
            }) {
                if score > existing.score {
                    existing.score = score;
                    existing.result = result.clone();
                }
                continue;
            }
            grouped.push(ScoredResult {
                result: result.clone(),
                score,
            });
        }
    }
    grouped.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    grouped
        .into_iter()
        .take(limit)
        .map(|item| item.result)
        .collect()
}
