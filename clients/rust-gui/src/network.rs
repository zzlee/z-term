use crate::protocol::{
    encode_uri_component, guess_mime_type, http_url, ws_events_url, ws_term_url, ws_x11_url,
    CreateSessionBody, EventsClientMsg, EventsServerMsg, RenameBody, ReviewBody, ReviewDecision,
    SessionEnvelope, SessionInfo, SessionsResponse, TermClientMsg, TermServerMsg, UploadResponse,
};
use crate::terminal::TerminalEngine;
use futures_util::{SinkExt, StreamExt};
use parking_lot::{Mutex, RwLock};
use reqwest::StatusCode;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone)]
pub enum BackendEvent {
    EventsStatus(bool),
    SessionsUpdated(Vec<SessionInfo>),
    SessionCreated(SessionInfo),
    SessionUpdated(SessionInfo),
    ReviewSubmitted {
        session_id: String,
        outcome: Result<ReviewDecision, ReviewSubmitError>,
    },
    SessionRemoved(String),
    AuthRequired,
    Toast(String),
    TermInputError(String),
    TermExit {
        session_id: String,
        exit_code: Option<i32>,
        auto_closed: bool,
    },
    TermMeta {
        session_id: String,
        session: SessionInfo,
    },
    UploadedPaths {
        session_id: String,
        paths: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy)]
pub enum ReviewSubmitError {
    Changed,
    Unavailable,
}

enum OutboundMsg {
    Input(String),
    Resize(u16, u16),
}

struct TermConn {
    conn_id: u64,
    out_tx: mpsc::UnboundedSender<OutboundMsg>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    last_sent_size: Option<(u16, u16)>,
}

#[derive(Clone)]
pub struct BackendClient {
    rt: tokio::runtime::Handle,
    http: reqwest::Client,
    event_tx: mpsc::UnboundedSender<BackendEvent>,
    repaint: Arc<dyn Fn() + Send + Sync>,
    auth: Arc<RwLock<(String, String)>>,
    conns: Arc<Mutex<HashMap<String, TermConn>>>,
    events_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    next_conn_id: Arc<AtomicU64>,
    x11_forward: Arc<AtomicBool>,
    x11_cookie: Arc<Mutex<Option<Vec<u8>>>>,
}

impl BackendClient {
    pub fn new(
        rt: tokio::runtime::Handle,
        base_url: String,
        token: String,
        event_tx: mpsc::UnboundedSender<BackendEvent>,
        repaint: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .expect("reqwest client");
        Self {
            rt,
            http,
            event_tx,
            repaint,
            auth: Arc::new(RwLock::new((base_url, token))),
            conns: Arc::new(Mutex::new(HashMap::new())),
            events_task: Arc::new(Mutex::new(None)),
            next_conn_id: Arc::new(AtomicU64::new(1)),
            x11_forward: Arc::new(AtomicBool::new(false)),
            x11_cookie: Arc::new(Mutex::new(None)),
        }
    }

    pub fn update_credentials(&self, base_url: String, token: String) {
        *self.auth.write() = (base_url, token);
    }

    /// Enable/disable offering this desktop's X display for forwarding.
    /// Takes effect on the next events-loop (re)connect; callers restart the
    /// events loop after changing it.
    pub fn set_x11_forward(&self, enabled: bool) {
        self.x11_forward.store(enabled, Ordering::Relaxed);
        if !enabled {
            *self.x11_cookie.lock() = None;
        }
    }

    fn emit(&self, ev: BackendEvent) {
        let _ = self.event_tx.send(ev);
        (self.repaint)();
    }

    fn credentials(&self) -> (String, String) {
        self.auth.read().clone()
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
        if token.is_empty() {
            req
        } else {
            req.bearer_auth(token)
        }
    }

    pub fn fetch_sessions(&self) {
        let client = self.clone();
        self.rt.spawn(async move {
            let (base, token) = client.credentials();
            let Ok(url) = http_url(&base, "/api/sessions") else {
                client.emit(BackendEvent::Toast("無效的伺服器網址".into()));
                return;
            };
            let res = client
                .apply_auth(client.http.get(url), &token)
                .send()
                .await;
            match res {
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                    client.emit(BackendEvent::AuthRequired);
                }
                Ok(r) if r.status().is_success() => {
                    if let Ok(body) = r.json::<SessionsResponse>().await {
                        client.emit(BackendEvent::SessionsUpdated(body.sessions));
                    }
                }
                Ok(r) => {
                    client.emit(BackendEvent::Toast(format!("載入工作階段失敗: HTTP {}", r.status())));
                }
                Err(e) => {
                    client.emit(BackendEvent::Toast(format!("無法連線至伺服器: {e}")));
                }
            }
        });
    }

    pub fn create_session(&self, failsafe: bool, cols: u16, rows: u16) {
        let client = self.clone();
        self.rt.spawn(async move {
            let (base, token) = client.credentials();
            let Ok(url) = http_url(&base, "/api/sessions") else {
                return;
            };
            let body = CreateSessionBody {
                failsafe,
                cols,
                rows,
            };
            let res = client
                .apply_auth(client.http.post(url).json(&body), &token)
                .send()
                .await;
            match res {
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                    client.emit(BackendEvent::AuthRequired);
                }
                Ok(r) if r.status().is_success() => {
                    if let Ok(env) = r.json::<SessionEnvelope>().await {
                        client.emit(BackendEvent::SessionCreated(env.session));
                    }
                }
                _ => {
                    client.emit(BackendEvent::Toast("建立終端工作階段失敗".into()));
                }
            }
        });
    }

    pub fn rename_session(&self, id: String, name: String) {
        let client = self.clone();
        self.rt.spawn(async move {
            let (base, token) = client.credentials();
            let Ok(url) = http_url(&base, &format!("/api/sessions/{id}")) else {
                return;
            };
            let res = client
                .apply_auth(client.http.patch(url).json(&RenameBody { name }), &token)
                .send()
                .await;
            match res {
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                    client.emit(BackendEvent::AuthRequired);
                }
                Ok(r) if r.status().is_success() => {
                    if let Ok(env) = r.json::<SessionEnvelope>().await {
                        let name = env.session.name.clone();
                        client.emit(BackendEvent::SessionUpdated(env.session));
                        client.emit(BackendEvent::Toast(format!("已重新命名為「{name}」")));
                    }
                }
                _ => {
                    client.emit(BackendEvent::Toast("重新命名失敗".into()));
                }
            }
        });
    }

    pub fn submit_review(&self, id: String, body: ReviewBody) {
        let client = self.clone();
        let credentials = self.credentials();
        self.rt.spawn(async move {
            let (base, token) = &credentials;
            let mut auth_required = false;
            let outcome = match http_url(base, &format!("/api/sessions/{id}/review")) {
                Ok(url) => {
                    let res = client
                        .apply_auth(client.http.post(url).json(&body), token)
                        .send()
                        .await;
                    match res {
                        Ok(r) if r.status().is_success() => r
                            .json::<SessionEnvelope>()
                            .await
                            .ok()
                            .and_then(|envelope| envelope.session.review)
                            .ok_or(ReviewSubmitError::Unavailable),
                        Ok(r) if r.status() == StatusCode::CONFLICT => {
                            Err(ReviewSubmitError::Changed)
                        }
                        Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                            auth_required = true;
                            Err(ReviewSubmitError::Unavailable)
                        }
                        _ => Err(ReviewSubmitError::Unavailable),
                    }
                }
                Err(_) => Err(ReviewSubmitError::Unavailable),
            };
            if client.credentials() == credentials {
                if auth_required {
                    client.emit(BackendEvent::AuthRequired);
                }
                client.emit(BackendEvent::ReviewSubmitted {
                    session_id: id,
                    outcome,
                });
            }
        });
    }

    pub fn restart_session(&self, id: String) {
        let client = self.clone();
        self.rt.spawn(async move {
            let (base, token) = client.credentials();
            let Ok(url) = http_url(&base, &format!("/api/sessions/{id}/restart")) else {
                return;
            };
            let res = client
                .apply_auth(client.http.post(url), &token)
                .send()
                .await;
            match res {
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                    client.emit(BackendEvent::AuthRequired);
                }
                Ok(r) if r.status().is_success() => {
                    if let Ok(env) = r.json::<SessionEnvelope>().await {
                        let name = env.session.name.clone();
                        client.emit(BackendEvent::SessionUpdated(env.session));
                        client.emit(BackendEvent::Toast(format!("已重新啟動 {name}")));
                    }
                }
                _ => {
                    client.emit(BackendEvent::Toast("重新啟動失敗".into()));
                }
            }
        });
    }

    /// POST a session snapshot / restore / shutdown action and toast the result.
    pub fn session_action(&self, action: &'static str) {
        let client = self.clone();
        self.rt.spawn(async move {
            let (base, token) = client.credentials();
            let Ok(url) = http_url(&base, &format!("/api/{action}")) else {
                return;
            };
            let res = client
                .apply_auth(client.http.post(url).json(&serde_json::json!({})), &token)
                .send()
                .await;
            match res {
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                    client.emit(BackendEvent::AuthRequired);
                }
                Ok(r) if r.status().is_success() => {
                    let body: serde_json::Value = r.json().await.unwrap_or_default();
                    let msg = match action {
                        "snapshot" => format!("已儲存快照（{} 個工作階段）", body["count"].as_u64().unwrap_or(0)),
                        "restore" => format!(
                            "已恢復 {} 個工作階段（跳過 {} 個已存在）",
                            body["restored"].as_array().map(|a| a.len()).unwrap_or(0),
                            body["skipped"].as_array().map(|a| a.len()).unwrap_or(0)
                        ),
                        _ => format!("已儲存快照（{} 個）並關閉 z-term", body["count"].as_u64().unwrap_or(0)),
                    };
                    client.emit(BackendEvent::Toast(msg));
                    if action == "restore" {
                        client.fetch_sessions();
                    }
                }
                _ => {
                    client.emit(BackendEvent::Toast(format!("{action} 失敗")));
                }
            }
        });
    }

    pub fn kill_session(&self, id: String) {
        self.disconnect_term(&id);
        let client = self.clone();
        self.rt.spawn(async move {
            let (base, token) = client.credentials();
            let Ok(url) = http_url(&base, &format!("/api/sessions/{id}")) else {
                return;
            };
            let res = client
                .apply_auth(client.http.delete(url), &token)
                .send()
                .await;
            match res {
                Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                    client.emit(BackendEvent::AuthRequired);
                }
                Ok(r) if r.status().is_success() => {
                    client.emit(BackendEvent::SessionRemoved(id));
                }
                _ => {
                    client.emit(BackendEvent::Toast("關閉工作階段失敗".into()));
                }
            }
        });
    }

    async fn post_upload(
        &self,
        filename: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> Result<String, Option<String>> {
        let (base, token) = self.credentials();
        let url = http_url(&base, "/api/upload").map_err(|e| Some(format!("無效網址: {e}")))?;
        let req = self
            .apply_auth(self.http.post(url), &token)
            .timeout(Duration::from_secs(60))
            .header("Content-Type", "application/octet-stream")
            .header("X-Mime-Type", mime)
            .header("X-Filename", encode_uri_component(filename))
            .body(bytes);

        match req.send().await {
            Ok(r) if r.status() == StatusCode::UNAUTHORIZED => {
                self.emit(BackendEvent::AuthRequired);
                Err(None)
            }
            Ok(r) if r.status().is_success() => {
                let parsed: UploadResponse = r
                    .json()
                    .await
                    .map_err(|e| Some(format!("解析上傳回應失敗: {e}")))?;
                Ok(parsed.path)
            }
            Ok(r) => Err(Some(format!("上傳失敗: HTTP {}", r.status()))),
            Err(e) => Err(Some(format!("上傳失敗: {e}"))),
        }
    }

    pub fn upload_bytes(
        &self,
        session_id: String,
        filename: String,
        mime: String,
        bytes: Vec<u8>,
    ) {
        let client = self.clone();
        self.rt.spawn(async move {
            match client.post_upload(&filename, &mime, bytes).await {
                Ok(path) => {
                    client.emit(BackendEvent::UploadedPaths {
                        session_id,
                        paths: vec![path],
                    });
                }
                Err(Some(msg)) => client.emit(BackendEvent::Toast(msg)),
                Err(None) => {}
            }
        });
    }

    pub fn upload_files(&self, session_id: String, file_paths: Vec<PathBuf>) {
        let client = self.clone();
        self.rt.spawn(async move {
            let mut uploaded = Vec::new();
            for path in file_paths {
                let filename = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("upload")
                    .to_string();
                let mime = guess_mime_type(&filename).to_string();
                let bytes = match tokio::fs::read(&path).await {
                    Ok(b) => b,
                    Err(e) => {
                        client.emit(BackendEvent::Toast(format!("讀取檔案失敗 ({filename}): {e}")));
                        continue;
                    }
                };
                match client.post_upload(&filename, &mime, bytes).await {
                    Ok(remote_path) => uploaded.push(remote_path),
                    Err(Some(msg)) => client.emit(BackendEvent::Toast(msg)),
                    Err(None) => break,
                }
            }
            if !uploaded.is_empty() {
                client.emit(BackendEvent::UploadedPaths {
                    session_id,
                    paths: uploaded,
                });
            }
        });
    }

    pub fn start_events_loop(&self) {
        if let Some(old) = self.events_task.lock().take() {
            old.abort();
        }
        let client = self.clone();
        let handle = self.rt.spawn(async move {
            loop {
                let (base, token) = client.credentials();
                let Ok(url) = ws_events_url(&base, &token) else {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                };
                match tokio::time::timeout(Duration::from_secs(10), connect_async(&url)).await {
                    Ok(Ok((ws, _))) => {
                        client.emit(BackendEvent::EventsStatus(true));
                        let (mut write, mut read) = ws.split();
                        if client.x11_forward.load(Ordering::Relaxed)
                            && std::env::var_os("DISPLAY").is_some_and(|d| !d.is_empty())
                        {
                            if let Ok(payload) =
                                serde_json::to_string(&EventsClientMsg::X11Register)
                            {
                                let _ = write.send(Message::Text(payload.into())).await;
                            }
                        }
                        let mut ping_interval = tokio::time::interval(Duration::from_secs(25));
                        ping_interval.tick().await;
                        let mut last_inbound = Instant::now();
                        loop {
                            tokio::select! {
                                _ = ping_interval.tick() => {
                                    if last_inbound.elapsed() >= Duration::from_secs(60) {
                                        break;
                                    }
                                    if write.send(Message::Ping(Vec::new().into())).await.is_err() {
                                        break;
                                    }
                                }
                                inbound = read.next() => {
                                    match inbound {
                                        Some(Ok(msg)) => {
                                            last_inbound = Instant::now();
                                            match msg {
                                                Message::Text(text) => {
                                                    match serde_json::from_str::<EventsServerMsg>(&text) {
                                                        Ok(EventsServerMsg::Sessions { sessions }) => {
                                                            client.emit(BackendEvent::SessionsUpdated(sessions));
                                                        }
                                                        Ok(EventsServerMsg::X11Registered { cookie, .. }) => {
                                                            *client.x11_cookie.lock() = cookie
                                                                .as_deref()
                                                                .and_then(crate::x11::parse_cookie_hex);
                                                        }
                                                        Ok(EventsServerMsg::X11Open { id }) => {
                                                            client.spawn_x11_relay(id);
                                                        }
                                                        Err(_) => {}
                                                    }
                                                }
                                                Message::Ping(data) => {
                                                    if write.send(Message::Pong(data)).await.is_err() {
                                                        break;
                                                    }
                                                }
                                                Message::Close(_) => break,
                                                _ => {}
                                            }
                                        }
                                        Some(Err(_)) | None => break,
                                    }
                                }
                            }
                        }
                    }
                    Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp)))
                        if resp.status() == StatusCode::UNAUTHORIZED =>
                    {
                        client.emit(BackendEvent::EventsStatus(false));
                        client.emit(BackendEvent::AuthRequired);
                        tokio::time::sleep(Duration::from_secs(4)).await;
                        continue;
                    }
                    _ => {}
                }
                client.emit(BackendEvent::EventsStatus(false));
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
        *self.events_task.lock() = Some(handle);
    }

    fn spawn_x11_relay(&self, channel_id: String) {
        if !self.x11_forward.load(Ordering::Relaxed) {
            return;
        }
        let Some(cookie) = self.x11_cookie.lock().clone() else {
            return;
        };
        let (base, token) = self.credentials();
        let Ok(url) = ws_x11_url(&base, &channel_id, &token) else {
            return;
        };
        self.rt.spawn(crate::x11::relay_channel(url, cookie));
    }

    pub fn ensure_term_connected(
        &self,
        session_id: &str,
        engine: TerminalEngine,
        scrollback_lines: usize,
        initial_size: Option<(u16, u16)>,
    ) {
        if self.conns.lock().contains_key(session_id) {
            return;
        }
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundMsg>();
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

        let (pty_tx, mut pty_rx) = mpsc::unbounded_channel::<String>();
        let out_tx_for_pty = out_tx.clone();
        engine.set_pty_sender(Some(pty_tx));

        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        self.conns.lock().insert(
            session_id.to_string(),
            TermConn {
                conn_id,
                out_tx,
                shutdown_tx: Some(shutdown_tx),
                last_sent_size: initial_size,
            },
        );

        let client = self.clone();
        let sid = session_id.to_string();
        self.rt.spawn(async move {
            // Forward parser-emitted replies (e.g. live DA1/OSC queries) onto outbound queue.
            let pty_forward = tokio::spawn(async move {
                while let Some(data) = pty_rx.recv().await {
                    if out_tx_for_pty.send(OutboundMsg::Input(data)).is_err() {
                        break;
                    }
                }
            });

            'outer: loop {
                let (base, token) = client.credentials();
                let since = engine.last_seq();
                let Ok(url) = ws_term_url(&base, &sid, since, scrollback_lines, &token) else {
                    break;
                };

                match tokio::time::timeout(Duration::from_secs(10), connect_async(&url)).await {
                    Ok(Ok((ws, _))) => {
                        let (mut write, mut read) = ws.split();
                        let initial_size = client
                            .conns
                            .lock()
                            .get(&sid)
                            .filter(|c| c.conn_id == conn_id)
                            .and_then(|c| c.last_sent_size);
                        if let Some((cols, rows)) = initial_size {
                            if let Ok(json) = serde_json::to_string(&TermClientMsg::Resize { cols, rows }) {
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(10),
                                    write.send(Message::Text(json.into())),
                                )
                                .await;
                            }
                        }

                        let mut heartbeat = tokio::time::interval(Duration::from_secs(10));
                        heartbeat.tick().await;
                        let mut last_inbound = Instant::now();

                        loop {
                            tokio::select! {
                                _ = &mut shutdown_rx => {
                                    let _ = write.close().await;
                                    break 'outer;
                                }
                                _ = heartbeat.tick() => {
                                    if last_inbound.elapsed() >= Duration::from_secs(25) {
                                        break;
                                    }
                                    if let Ok(json) = serde_json::to_string(&TermClientMsg::Ping) {
                                        if !matches!(
                                            tokio::time::timeout(
                                                Duration::from_secs(10),
                                                write.send(Message::Text(json.into())),
                                            ).await,
                                            Ok(Ok(()))
                                        ) {
                                            break;
                                        }
                                    }
                                }
                                outbound = out_rx.recv() => {
                                    let Some(msg) = outbound else { break 'outer; };
                                    let payload = match msg {
                                        OutboundMsg::Input(ref data) => {
                                            serde_json::to_string(&TermClientMsg::Input { data })
                                        }
                                        OutboundMsg::Resize(cols, rows) => {
                                            if !client.conns.lock().get(&sid).is_some_and(|c| {
                                                c.conn_id == conn_id && c.last_sent_size == Some((cols, rows))
                                            }) {
                                                continue;
                                            }
                                            serde_json::to_string(&TermClientMsg::Resize { cols, rows })
                                        }
                                    };
                                    if let Ok(json) = payload {
                                        if !matches!(
                                            tokio::time::timeout(
                                                Duration::from_secs(10),
                                                write.send(Message::Text(json.into())),
                                            ).await,
                                            Ok(Ok(()))
                                        ) {
                                            break;
                                        }
                                    }
                                }
                                inbound = read.next() => {
                                    match inbound {
                                        Some(Ok(msg)) => {
                                            last_inbound = Instant::now();
                                            match msg {
                                                Message::Text(text) => {
                                                    if let Ok(msg) = serde_json::from_str::<TermServerMsg>(&text) {
                                                        match msg {
                                                            TermServerMsg::Init { .. } | TermServerMsg::Output { .. } => {
                                                                engine.apply_server_msg(&msg);
                                                            }
                                                            TermServerMsg::Exit { exit_code, auto_closed } => {
                                                                client.emit(BackendEvent::TermExit {
                                                                    session_id: sid.clone(),
                                                                    exit_code,
                                                                    auto_closed,
                                                                });
                                                            }
                                                            TermServerMsg::Meta { session } => {
                                                                client.emit(BackendEvent::TermMeta {
                                                                    session_id: sid.clone(),
                                                                    session,
                                                                });
                                                            }
                                                            TermServerMsg::InputError { message } => {
                                                                client.emit(BackendEvent::TermInputError(message));
                                                            }
                                                            TermServerMsg::Pong => {}
                                                        }
                                                    }
                                                }
                                                Message::Ping(data) => {
                                                    if !matches!(
                                                        tokio::time::timeout(
                                                            Duration::from_secs(10),
                                                            write.send(Message::Pong(data)),
                                                        ).await,
                                                        Ok(Ok(()))
                                                    ) {
                                                        break;
                                                    }
                                                }
                                                Message::Pong(_) => {}
                                                Message::Close(frame) => {
                                                    let code = frame.map(|f| u16::from(f.code)).unwrap_or(1006);
                                                    if code == 1013 {
                                                        // Drop input queued for a connection that rejected a write.
                                                        while out_rx.try_recv().is_ok() {}
                                                    }
                                                    if code == 4004 || code == 1000 {
                                                        break 'outer;
                                                    }
                                                    break;
                                                }
                                                _ => {}
                                            }
                                        }
                                        Some(Err(_)) | None => break,
                                    }
                                }
                            }
                        }
                    }
                    Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp)))
                        if resp.status() == StatusCode::UNAUTHORIZED =>
                    {
                        client.emit(BackendEvent::AuthRequired);
                        break 'outer;
                    }
                    _ => {}
                }

                tokio::select! {
                    _ = &mut shutdown_rx => break 'outer,
                    _ = tokio::time::sleep(Duration::from_millis(400)) => {}
                }
            }

            pty_forward.abort();
            let mut conns = client.conns.lock();
            if conns.get(&sid).is_some_and(|c| c.conn_id == conn_id) {
                conns.remove(&sid);
                engine.set_pty_sender(None);
            }
        });
    }

    pub fn disconnect_term(&self, session_id: &str) {
        if let Some(mut conn) = self.conns.lock().remove(session_id) {
            if let Some(tx) = conn.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }

    pub fn send_input(&self, session_id: &str, data: String) {
        if data.is_empty() {
            return;
        }
        if let Some(conn) = self.conns.lock().get(session_id) {
            let _ = conn.out_tx.send(OutboundMsg::Input(data));
        }
    }

    // Background reconnects must not reclaim the PTY from another viewer.
    pub fn clear_resize_target(&self, session_id: &str) {
        if let Some(conn) = self.conns.lock().get_mut(session_id) {
            conn.last_sent_size = None;
        }
    }

    pub fn send_resize(&self, session_id: &str, cols: u16, rows: u16) {
        if let Some(conn) = self.conns.lock().get_mut(session_id) {
            if conn.last_sent_size == Some((cols, rows)) {
                return;
            }
            conn.last_sent_size = Some((cols, rows));
            let _ = conn.out_tx.send(OutboundMsg::Resize(cols, rows));
        }
    }

    pub fn shutdown_all(&self) {
        if let Some(h) = self.events_task.lock().take() {
            h.abort();
        }
        let drained: Vec<_> = self.conns.lock().drain().collect();
        for (_, mut conn) in drained {
            if let Some(tx) = conn.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn switching_back_resends_an_unchanged_viewport_once() {
        let (events, _) = mpsc::unbounded_channel();
        let client = BackendClient::new(
            tokio::runtime::Handle::current(),
            String::new(),
            String::new(),
            events,
            Arc::new(|| {}),
        );
        let (out_tx, mut rx) = mpsc::unbounded_channel();
        client.conns.lock().insert(
            "managed".into(),
            TermConn {
                conn_id: 1,
                out_tx,
                shutdown_tx: None,
                last_sent_size: Some((153, 50)),
            },
        );
        client.send_resize("managed", 153, 50);
        assert!(rx.try_recv().is_err());
        client.clear_resize_target("managed");
        assert_eq!(client.conns.lock()["managed"].last_sent_size, None);
        client.send_resize("managed", 153, 50);
        client.send_resize("managed", 153, 50);
        assert!(matches!(rx.try_recv(), Ok(OutboundMsg::Resize(153, 50))));
        assert!(rx.try_recv().is_err());
    }
}
