use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    pub index: u32,
    pub name: String,
    #[serde(default)]
    pub osc_title: Option<String>,
    #[serde(default)]
    pub custom_name: bool,
    #[serde(default)]
    pub managed: bool,
    #[serde(default)]
    pub dispatcher: Option<Dispatcher>,
    #[serde(default)]
    pub review_pending: bool,
    #[serde(default)]
    pub review: Option<ReviewDecision>,
    #[serde(default)]
    pub shell: String,
    #[serde(default)]
    pub failsafe: bool,
    #[serde(default)]
    pub tmux: bool,
    #[serde(default)]
    pub persistent: bool,
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub last_activity_at: u64,
    #[serde(default = "default_true")]
    pub alive: bool,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub process_title: String,
    #[serde(default)]
    pub client_count: usize,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Dispatcher {
    pub agent: String,
    pub session_id: String,
    #[serde(default)]
    pub label: Option<String>,
}

impl SessionInfo {
    pub fn preserve_review(&mut self, previous: &Self) {
        if previous.review.is_some() {
            self.review.clone_from(&previous.review);
            self.review_pending = false;
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReviewResult {
    Accepted,
    NeedsChanges,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ReviewDecision {
    pub id: String,
    pub result: ReviewResult,
    pub feedback: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReviewBody {
    pub result: ReviewResult,
    pub feedback: String,
}

fn default_cols() -> u16 {
    80
}

fn default_rows() -> u16 {
    24
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub sessions: usize,
    #[serde(default)]
    pub auth_required: bool,
    #[serde(default)]
    pub daemon_enabled: bool,
    #[serde(default)]
    pub tmux_enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsResponse {
    pub sessions: Vec<SessionInfo>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionEnvelope {
    pub session: SessionInfo,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateSessionBody {
    pub failsafe: bool,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize)]
pub struct RenameBody {
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum EventsServerMsg {
    Sessions { sessions: Vec<SessionInfo> },
    X11Registered {
        #[serde(default)]
        display: Option<String>,
        #[serde(default)]
        cookie: Option<String>,
    },
    X11Open {
        id: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum EventsClientMsg {
    X11Register,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TermServerMsg {
    Init {
        session: SessionInfo,
        #[serde(default)]
        snapshot: bool,
        #[serde(default)]
        scrollback: String,
        #[serde(default)]
        scrollback_prefix: Option<String>,
        #[serde(default)]
        seq: Option<u64>,
        #[serde(default)]
        scrollback_start_seq: Option<u64>,
    },
    Output {
        data: String,
        #[serde(default)]
        seq: Option<u64>,
    },
    Exit {
        #[serde(default)]
        exit_code: Option<i32>,
        #[serde(default)]
        auto_closed: bool,
    },
    Meta {
        session: SessionInfo,
    },
    InputError {
        message: String,
    },
    Pong,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UploadResponse {
    pub ok: bool,
    pub path: String,
    #[serde(default)]
    pub filename: String,
    #[serde(default)]
    pub size: usize,
    #[serde(default)]
    pub mime: String,
}

pub fn guess_mime_type(filename: &str) -> &'static str {
    let ext = filename
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "tar" => "application/x-tar",
        "json" => "application/json",
        "csv" => "text/csv",
        "md" => "text/markdown",
        "txt" | "log" => "text/plain",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

pub fn encode_uri_component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TermClientMsg<'a> {
    Input { data: &'a str },
    Resize { cols: u16, rows: u16 },
    Ping,
}

pub fn normalize_base_url(raw: &str) -> Result<Url, url::ParseError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    Url::parse(&with_scheme)
}

pub fn http_url(base: &str, path: &str) -> Result<String, url::ParseError> {
    let mut u = normalize_base_url(base)?;
    u.set_path(path);
    u.set_query(None);
    Ok(u.to_string())
}

pub fn ws_events_url(base: &str, token: &str) -> Result<String, url::ParseError> {
    let mut u = normalize_base_url(base)?;
    let ws_scheme = match u.scheme() {
        "https" | "wss" => "wss",
        _ => "ws",
    };
    let _ = u.set_scheme(ws_scheme);
    u.set_path("/ws/events");
    u.set_query(None);
    if !token.is_empty() {
        u.query_pairs_mut().append_pair("token", token);
    }
    Ok(u.to_string())
}

pub fn ws_x11_url(base: &str, channel_id: &str, token: &str) -> Result<String, url::ParseError> {
    let mut u = normalize_base_url(base)?;
    let ws_scheme = match u.scheme() {
        "https" | "wss" => "wss",
        _ => "ws",
    };
    let _ = u.set_scheme(ws_scheme);
    u.path_segments_mut()
        .map_err(|_| url::ParseError::RelativeUrlWithoutBase)?
        .clear()
        .extend(["ws", "x11", channel_id]);
    u.set_query(None);
    if !token.is_empty() {
        u.query_pairs_mut().append_pair("token", token);
    }
    Ok(u.to_string())
}

pub fn ws_term_url(
    base: &str,
    session_id: &str,
    since: Option<u64>,
    scrollback_lines: usize,
    token: &str,
) -> Result<String, url::ParseError> {
    let mut u = normalize_base_url(base)?;
    let ws_scheme = match u.scheme() {
        "https" | "wss" => "wss",
        _ => "ws",
    };
    let _ = u.set_scheme(ws_scheme);
    u.path_segments_mut()
        .map_err(|_| url::ParseError::RelativeUrlWithoutBase)?
        .clear()
        .extend(["ws", "term", session_id]);
    u.set_query(None);
    {
        let mut qp = u.query_pairs_mut();
        qp.append_pair("snapshot", "1");
        qp.append_pair("scrollbackLines", &scrollback_lines.to_string());
        if let Some(seq) = since {
            qp.append_pair("since", &seq.to_string());
        } else {
            qp.append_pair("maxChars", &(128 * 1024).to_string());
        }
        if !token.is_empty() {
            qp.append_pair("token", token);
        }
    }
    Ok(u.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_http_and_ws_urls_with_optional_token_and_since() {
        assert_eq!(
            http_url("http://127.0.0.1:7681/", "/api/sessions").unwrap(),
            "http://127.0.0.1:7681/api/sessions"
        );
        assert_eq!(
            ws_events_url("https://demo.ts.net:7681", "sec ret").unwrap(),
            "wss://demo.ts.net:7681/ws/events?token=sec+ret"
        );
        let url_initial = ws_term_url("http://127.0.0.1:7681", "d1-abc", None, 1000, "").unwrap();
        assert_eq!(
            url_initial,
            "ws://127.0.0.1:7681/ws/term/d1-abc?snapshot=1&scrollbackLines=1000&maxChars=131072"
        );
        let url_since =
            ws_term_url("https://demo.ts.net:7681", "d1-abc", Some(4200), 1000, "tok").unwrap();
        assert_eq!(
            url_since,
            "wss://demo.ts.net:7681/ws/term/d1-abc?snapshot=1&scrollbackLines=1000&since=4200&token=tok"
        );
    }

    #[test]
    fn deserializes_init_and_output_messages() {
        let raw = r#"{
            "type": "init",
            "snapshot": true,
            "scrollback": "hi",
            "scrollbackPrefix": "\u001b[?2004h",
            "seq": 10,
            "scrollbackStartSeq": 10,
            "session": { "id": "d1", "index": 1, "name": "Session 1", "alive": true, "cols": 80, "rows": 24 }
        }"#;
        let parsed: TermServerMsg = serde_json::from_str(raw).unwrap();
        match parsed {
            TermServerMsg::Init {
                session,
                snapshot,
                scrollback,
                scrollback_prefix,
                seq,
                scrollback_start_seq,
            } => {
                assert_eq!(session.id, "d1");
                assert!(snapshot);
                assert_eq!(scrollback, "hi");
                assert_eq!(scrollback_prefix.as_deref(), Some("\x1b[?2004h"));
                assert_eq!(seq, Some(10));
                assert_eq!(scrollback_start_seq, Some(10));
            }
            _ => panic!("expected init"),
        }

        let exit_raw = r#"{"type":"exit","exitCode":2,"autoClosed":true}"#;
        match serde_json::from_str::<TermServerMsg>(exit_raw).unwrap() {
            TermServerMsg::Exit {
                exit_code,
                auto_closed,
            } => {
                assert_eq!(exit_code, Some(2));
                assert!(auto_closed);
            }
            _ => panic!("expected exit"),
        }
    }

    #[test]
    fn x11_event_messages_use_camel_case_type_tags() {
        assert_eq!(
            serde_json::to_string(&EventsClientMsg::X11Register).unwrap(),
            r#"{"type":"x11Register"}"#
        );
        match serde_json::from_str::<EventsServerMsg>(
            r#"{"type":"x11Registered","display":"localhost:10.0","cookie":"aabb"}"#,
        )
        .unwrap()
        {
            EventsServerMsg::X11Registered { display, cookie } => {
                assert_eq!(display.as_deref(), Some("localhost:10.0"));
                assert_eq!(cookie.as_deref(), Some("aabb"));
            }
            _ => panic!("expected x11Registered"),
        }
        match serde_json::from_str::<EventsServerMsg>(r#"{"type":"x11Open","id":"abc"}"#).unwrap()
        {
            EventsServerMsg::X11Open { id } => assert_eq!(id, "abc"),
            _ => panic!("expected x11Open"),
        }
        assert_eq!(
            ws_x11_url("https://demo.ts.net:7681", "abc", "tok").unwrap(),
            "wss://demo.ts.net:7681/ws/x11/abc?token=tok"
        );
    }

    #[test]
    fn guesses_mime_types_and_encodes_filenames() {
        assert_eq!(guess_mime_type("shot.PNG"), "image/png");
        assert_eq!(guess_mime_type("notes.md"), "text/markdown");
        assert_eq!(guess_mime_type("blob.bin"), "application/octet-stream");
        assert_eq!(encode_uri_component("hello world.png"), "hello+world.png");
    }
}
