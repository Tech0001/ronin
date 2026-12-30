use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use ronin_daemon::agent::foreground_agent;
use ronin_daemon::protocol::{RemoteTerminal, StartTerminal, TerminalSnapshot};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

#[cfg(unix)]
use tokio::net::UnixStream;

const REX_API_REVISION: u32 = 31;
const RONIN_TAG_PREFIX: &str = "ronin:";

#[derive(Clone, Serialize)]
struct OutputPayload {
    id: u32,
    generation: String,
    seq: u64,
    data: String,
}

#[derive(Clone, Debug)]
struct RexBlockRef {
    session_id: String,
    block_id: String,
    generation: String,
}

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

struct ControlConn {
    writer: mpsc::Sender<Message>,
    pending: PendingMap,
    attached_sessions: Arc<Mutex<HashSet<String>>>,
}

#[derive(Clone)]
pub struct RexClient {
    app: AppHandle,
    active: Arc<AtomicBool>,
    conn: Arc<Mutex<Option<ControlConn>>>,
    connect_lock: Arc<AsyncMutex<()>>,
    counter: Arc<AtomicU64>,
    mappings: Arc<Mutex<HashMap<u32, RexBlockRef>>>,
    known_terminals: Arc<Mutex<HashMap<u32, RemoteTerminal>>>,
    streams: Arc<Mutex<HashMap<u32, watch::Sender<bool>>>>,
    write_locks: Arc<Mutex<HashMap<u32, Arc<AsyncMutex<()>>>>>,
}

/// Resolve the local Rex server Unix socket path on Unix platforms.
pub fn rex_socket_path() -> PathBuf {
    if let Ok(dir) = std::env::var("REX_RUNTIME_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("server.sock");
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed).join("rex").join("server.sock");
                if candidate.exists()
                    || candidate
                        .parent()
                        .and_then(|p| p.parent())
                        .map(|p| p.exists())
                        .unwrap_or(false)
                {
                    return candidate;
                }
            }
        }
    }
    if let Some(state_dir) = dirs::state_dir().or_else(dirs::data_local_dir) {
        return state_dir.join("rex").join("run").join("server.sock");
    }
    PathBuf::from("/tmp/rex/server.sock")
}

fn parse_ronin_tag(label: &str) -> Option<u32> {
    label
        .trim()
        .strip_prefix(RONIN_TAG_PREFIX)
        .and_then(|rest| rest.trim().parse::<u32>().ok())
}

fn detect_agent_from_process(process_val: &Value) -> (u32, bool, Option<String>) {
    let running = process_val
        .get("last_exit")
        .map(|v| v.is_null())
        .unwrap_or(true);

    let shell_pid = process_val
        .get("child")
        .or_else(|| process_val.get("shell"))
        .and_then(|s| s.get("pid"))
        .and_then(|p| p.as_u64())
        .or_else(|| {
            process_val
                .get("foreground")
                .and_then(|f| f.get("pid"))
                .and_then(|p| p.as_u64())
        })
        .unwrap_or(0) as u32;

    let mut agent = if shell_pid > 0 {
        foreground_agent(shell_pid)
    } else {
        None
    };

    if agent.is_none() {
        if let Some(fg) = process_val.get("foreground").and_then(|v| v.as_object()) {
            let name = fg
                .get("script")
                .or_else(|| fg.get("argv0"))
                .or_else(|| fg.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if name.contains("claude") {
                agent = Some("Claude".into());
            } else if name.contains("codex") {
                agent = Some("Codex".into());
            } else if name == "agy" || name.ends_with("/agy") || name.contains("antigravity") {
                agent = Some("Antigravity".into());
            } else if name == "grok" || name.ends_with("/grok") {
                agent = Some("Grok".into());
            } else if name.contains("gemini") {
                agent = Some("Gemini".into());
            } else if name == "pi"
                || name.ends_with("/pi")
                || name.contains("oh-my-pi")
                || name.contains("pi-coding-agent")
            {
                agent = Some("Pi".into());
            } else if name.contains("opencode") {
                agent = Some("OpenCode".into());
            } else if name.contains("aider") {
                agent = Some("Aider".into());
            } else if name.contains("amp") {
                agent = Some("Amp".into());
            }
        }
    }

    (shell_pid, running, agent)
}

#[derive(Debug, PartialEq, Eq)]
pub enum RexStreamEvent {
    Output(String),
    Resize { cols: u16, rows: u16 },
    ChildExited { exit_code: i32 },
}

/// Parses Rex's `rex.data.terminal.v1` stream:
/// 1. Skips the initial `GHOSTSNP` binary snapshot up to the first matching
///    `ESC _ rex1;<nonce>;<json> ESC \` APC control frame.
/// 2. In live mode, strips subsequent matching APC frames (turning them into
///    `RexStreamEvent`s) and yields clean UTF-8 terminal output.
pub struct RexStreamParser {
    apc_prefix: Vec<u8>,
    skipping_snapshot: bool,
    buf: Vec<u8>,
}

impl RexStreamParser {
    pub fn new(channel_nonce: u64) -> Self {
        Self {
            apc_prefix: format!("\x1b_rex1;{channel_nonce};").into_bytes(),
            skipping_snapshot: true,
            buf: Vec::new(),
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<RexStreamEvent> {
        self.buf.extend_from_slice(chunk);
        let mut events = Vec::new();

        loop {
            if self.skipping_snapshot {
                if let Some(pos) = find_subslice(&self.buf, &self.apc_prefix) {
                    // Discard everything before the first matching Rex APC (GHOSTSNP blob).
                    if pos > 0 {
                        self.buf.drain(..pos);
                    }
                    // Wait for the APC string terminator ESC \
                    let body_start = self.apc_prefix.len();
                    if let Some(rel_end) = find_subslice(&self.buf[body_start..], b"\x1b\\") {
                        let json_bytes = self.buf[body_start..body_start + rel_end].to_vec();
                        self.buf.drain(..body_start + rel_end + 2);
                        self.skipping_snapshot = false;
                        if let Some(ev) = parse_rex_apc_json(&json_bytes) {
                            events.push(ev);
                        }
                        continue;
                    }
                    // Incomplete APC terminator; wait for next chunk.
                    break;
                } else {
                    // Keep only enough tail bytes to match a split apc_prefix.
                    let keep = self.apc_prefix.len().saturating_sub(1);
                    if self.buf.len() > keep {
                        let drop_len = self.buf.len() - keep;
                        self.buf.drain(..drop_len);
                    }
                    break;
                }
            }

            // Live mode: look for the next matching Rex APC sequence.
            if let Some(pos) = find_subslice(&self.buf, &self.apc_prefix) {
                if pos > 0 {
                    let prefix_bytes = self.buf.drain(..pos).collect::<Vec<u8>>();
                    let text = String::from_utf8_lossy(&prefix_bytes).into_owned();
                    if !text.is_empty() {
                        events.push(RexStreamEvent::Output(text));
                    }
                }
                let body_start = self.apc_prefix.len();
                if let Some(rel_end) = find_subslice(&self.buf[body_start..], b"\x1b\\") {
                    let json_bytes = self.buf[body_start..body_start + rel_end].to_vec();
                    self.buf.drain(..body_start + rel_end + 2);
                    if let Some(ev) = parse_rex_apc_json(&json_bytes) {
                        events.push(ev);
                    }
                    continue;
                }
                // Incomplete APC body; wait for more bytes.
                break;
            }

            // No full APC prefix found. Check if the tail could be a partial APC prefix.
            let hold_apc = trailing_prefix_overlap(&self.buf, &self.apc_prefix);
            let mut emit_len = self.buf.len().saturating_sub(hold_apc);

            // Also avoid splitting a multi-byte UTF-8 character at the boundary.
            if emit_len > 0 {
                emit_len = valid_utf8_prefix_len(&self.buf[..emit_len]);
            }

            if emit_len > 0 {
                let raw = self.buf.drain(..emit_len).collect::<Vec<u8>>();
                let text = String::from_utf8_lossy(&raw).into_owned();
                if !text.is_empty() {
                    events.push(RexStreamEvent::Output(text));
                }
            }
            break;
        }

        events
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn trailing_prefix_overlap(buf: &[u8], prefix: &[u8]) -> usize {
    let max_check = buf.len().min(prefix.len().saturating_sub(1));
    for len in (1..=max_check).rev() {
        if &buf[buf.len() - len..] == &prefix[..len] {
            return len;
        }
    }
    0
}

fn valid_utf8_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(err) => {
            if err.error_len().is_none() {
                // Incomplete UTF-8 sequence at the end; hold it for the next chunk.
                err.valid_up_to()
            } else {
                // Invalid byte in the middle; let lossy conversion emit it.
                bytes.len()
            }
        }
    }
}

fn parse_rex_apc_json(bytes: &[u8]) -> Option<RexStreamEvent> {
    let val: Value = serde_json::from_slice(bytes).ok()?;
    match val.get("type").and_then(|v| v.as_str())? {
        "resize" => {
            let cols = val.get("cols").and_then(|v| v.as_u64())? as u16;
            let rows = val.get("rows").and_then(|v| v.as_u64())? as u16;
            Some(RexStreamEvent::Resize { cols, rows })
        }
        "child_exited" => {
            let exit_code = val.get("exit_code").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            Some(RexStreamEvent::ChildExited { exit_code })
        }
        _ => None,
    }
}

impl RexClient {
    pub fn new(app: AppHandle) -> Self {
        let client = Self {
            app,
            active: Arc::new(AtomicBool::new(false)),
            conn: Arc::new(Mutex::new(None)),
            connect_lock: Arc::new(AsyncMutex::new(())),
            counter: Arc::new(AtomicU64::new(1)),
            mappings: Arc::new(Mutex::new(HashMap::new())),
            known_terminals: Arc::new(Mutex::new(HashMap::new())),
            streams: Arc::new(Mutex::new(HashMap::new())),
            write_locks: Arc::new(Mutex::new(HashMap::new())),
        };
        let poll_client = client.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(4));
            if !poll_client.active.load(Ordering::SeqCst) {
                continue;
            }
            let pids: Vec<(u32, u32)> = {
                let guard = poll_client.known_terminals.lock().unwrap();
                guard
                    .values()
                    .filter(|t| t.running && t.pid > 0)
                    .map(|t| (t.id, t.pid))
                    .collect()
            };
            if pids.is_empty() {
                continue;
            }
            let detected: Vec<(u32, Option<String>)> = pids
                .into_iter()
                .map(|(id, pid)| (id, foreground_agent(pid)))
                .collect();
            let changed = {
                let mut guard = poll_client.known_terminals.lock().unwrap();
                let mut any = false;
                for (id, agent) in detected {
                    if let Some(t) = guard.get_mut(&id) {
                        if t.agent != agent {
                            t.agent = agent;
                            any = true;
                        }
                    }
                }
                any
            };
            if changed {
                poll_client.emit_state();
            }
        });
        client
    }

    pub fn set_active(&self, active: bool) {
        self.active.store(active, Ordering::SeqCst);
        if !active {
            self.disconnect_local();
        }
    }

    pub fn is_connected(&self) -> bool {
        self.conn.lock().unwrap().is_some()
    }

    pub fn socket_path_string(&self) -> String {
        rex_socket_path().display().to_string()
    }

    pub fn known_pid(&self, id: u32) -> Option<u32> {
        self.known_terminals
            .lock()
            .unwrap()
            .get(&id)
            .filter(|t| t.running && t.pid > 0)
            .map(|t| t.pid)
    }

    pub fn disconnect_local(&self) {
        // Cancel all active data stream tasks cleanly (does NOT kill Rex sessions).
        let senders: Vec<watch::Sender<bool>> = {
            let mut guard = self.streams.lock().unwrap();
            guard.drain().map(|(_, tx)| tx).collect()
        };
        for tx in senders {
            let _ = tx.send(true);
        }
        if let Some(conn) = self.conn.lock().unwrap().take() {
            let _ = conn.writer.try_send(Message::Close(None));
            let mut pending = conn.pending.lock().unwrap();
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("Disconnected from Rex server".into()));
            }
        }
    }

    #[cfg(unix)]
    async fn connect_ws(
        path: &str,
        subprotocol: &str,
    ) -> Result<tokio_tungstenite::WebSocketStream<UnixStream>, String> {
        let sock_path = rex_socket_path();
        let stream = UnixStream::connect(&sock_path).await.map_err(|e| {
            format!(
                "Could not connect to Rex server at {}: {e}. Run `rex server install` or `rex server start`.",
                sock_path.display()
            )
        })?;

        let url = format!("ws://localhost{path}");
        let mut req = url
            .into_client_request()
            .map_err(|e| format!("Invalid WebSocket request: {e}"))?;
        req.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_str(subprotocol).map_err(|e| e.to_string())?,
        );

        let (ws, _resp) = tokio_tungstenite::client_async(req, stream)
            .await
            .map_err(|e| format!("Rex WebSocket handshake failed ({path}): {e}"))?;
        Ok(ws)
    }

    #[cfg(not(unix))]
    async fn connect_ws(&self, _path: &str, _subprotocol: &str) -> Result<(), String> {
        Err("Rex local Unix socket backend is currently supported on Linux and macOS.".into())
    }

    pub async fn ensure_connected(&self) -> Result<(), String> {
        if self.conn.lock().unwrap().is_some() {
            return Ok(());
        }
        let _guard = self.connect_lock.lock().await;
        if self.conn.lock().unwrap().is_some() {
            return Ok(());
        }

        #[cfg(not(unix))]
        {
            return Err(
                "Rex backend is currently supported on Linux and macOS (Unix socket).".into(),
            );
        }

        #[cfg(unix)]
        {
            let mut ws = Self::connect_ws("/api/control", "rex.control.v1").await?;

            let platform = if cfg!(target_os = "macos") {
                "macos"
            } else if cfg!(target_os = "linux") {
                "linux"
            } else {
                "other"
            };
            let hello = json!({
                "type": "hello",
                "api_revision": REX_API_REVISION,
                "api_min_revision": 0,
                "client": {
                    "kind": "app",
                    "platform": platform,
                    "name": "Ronin",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            });
            ws.send(Message::Text(hello.to_string().into()))
                .await
                .map_err(|e| format!("Failed sending Rex hello: {e}"))?;

            let welcome_msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .map_err(|_| "Timed out waiting for Rex welcome".to_string())?
                .ok_or_else(|| "Rex closed connection before welcome".to_string())?
                .map_err(|e| format!("Error reading Rex welcome: {e}"))?;

            let welcome_text = match welcome_msg {
                Message::Text(t) => t.to_string(),
                other => return Err(format!("Unexpected Rex welcome frame: {other:?}")),
            };
            let welcome: Value = serde_json::from_str(&welcome_text)
                .map_err(|e| format!("Invalid Rex welcome JSON: {e}"))?;
            if welcome.get("type").and_then(|v| v.as_str()) != Some("welcome") {
                return Err(format!("Expected Rex welcome, got: {welcome_text}"));
            }

            let (mut ws_sink, mut ws_stream) = ws.split();
            let (tx, mut rx) = mpsc::channel::<Message>(256);
            let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
            let attached_sessions = Arc::new(Mutex::new(HashSet::new()));

            let tx_writer_ping = tx.clone();
            tokio::spawn(async move {
                while let Some(msg) = rx.recv().await {
                    if ws_sink.send(msg).await.is_err() {
                        break;
                    }
                }
            });

            {
                let mut guard = self.conn.lock().unwrap();
                *guard = Some(ControlConn {
                    writer: tx,
                    pending: pending.clone(),
                    attached_sessions: attached_sessions.clone(),
                });
            }

            let client_clone = self.clone();
            let pending_reader = pending.clone();
            tokio::spawn(async move {
                while let Some(item) = ws_stream.next().await {
                    let msg = match item {
                        Ok(m) => m,
                        Err(_) => break,
                    };
                    match msg {
                        Message::Text(text) => {
                            let Ok(val) = serde_json::from_str::<Value>(&text) else {
                                continue;
                            };
                            match val.get("type").and_then(|v| v.as_str()) {
                                Some("response") => {
                                    if let Some(id) = val.get("id").and_then(|v| v.as_str()) {
                                        if let Some(waiter) =
                                            pending_reader.lock().unwrap().remove(id)
                                        {
                                            if let Some(err) = val.get("error") {
                                                let msg = err
                                                    .get("message")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("Rex API error");
                                                let code = err
                                                    .get("code")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("error");
                                                let _ = waiter.send(Err(format!("{code}: {msg}")));
                                            } else {
                                                let payload = val
                                                    .get("payload")
                                                    .cloned()
                                                    .unwrap_or(Value::Object(Default::default()));
                                                let _ = waiter.send(Ok(payload));
                                            }
                                        }
                                    }
                                }
                                Some("event") => {
                                    client_clone.handle_control_event(&val);
                                }
                                _ => {}
                            }
                        }
                        Message::Ping(data) => {
                            let _ = tx_writer_ping.try_send(Message::Pong(data));
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }

                // Control connection closed.
                if let Some(conn) = client_clone.conn.lock().unwrap().take() {
                    let mut guard = conn.pending.lock().unwrap();
                    for (_, waiter) in guard.drain() {
                        let _ = waiter.send(Err("Rex control connection closed".into()));
                    }
                }
                if client_clone.active.load(Ordering::SeqCst) {
                    let _ = client_clone.app.emit("daemon:connection", "reconnecting");
                }
            });

            // Subscribe to session lifecycle events across the server.
            let _ = self
                .request_raw("session.attach_all", Some(json!({ "event_scope": "session" })))
                .await;

            if self.active.load(Ordering::SeqCst) {
                let _ = self.app.emit("daemon:connection", "connected");
            }
            Ok(())
        }
    }

    fn handle_control_event(&self, event_msg: &Value) {
        let Some(outer) = event_msg.get("payload") else {
            return;
        };
        let ev_type = outer.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match ev_type {
            "session_destroyed" => {
                if let Some(sid) = outer
                    .get("payload")
                    .and_then(|p| p.get("session_id"))
                    .and_then(|v| v.as_str())
                {
                    let removed_id = {
                        let mut maps = self.mappings.lock().unwrap();
                        let found = maps
                            .iter()
                            .find(|(_, v)| v.session_id == sid)
                            .map(|(k, _)| *k);
                        if let Some(id) = found {
                            maps.remove(&id);
                        }
                        found
                    };
                    if let Some(id) = removed_id {
                        if let Some(tx) = self.streams.lock().unwrap().remove(&id) {
                            let _ = tx.send(true);
                        }
                        self.known_terminals.lock().unwrap().remove(&id);
                        self.emit_state();
                    }
                }
            }
            "session_event" => {
                let Some(inner_payload) = outer.get("payload") else {
                    return;
                };
                let inner_ev = inner_payload.get("event");
                let inner_type = inner_ev
                    .and_then(|e| e.get("type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if inner_type == "block_closed" {
                    if let Some(bid) = inner_ev
                        .and_then(|e| e.get("payload"))
                        .and_then(|p| p.get("block_id"))
                        .and_then(|v| v.as_str())
                    {
                        let matched_id = {
                            let maps = self.mappings.lock().unwrap();
                            maps.iter()
                                .find(|(_, v)| v.block_id == bid)
                                .map(|(k, _)| *k)
                        };
                        if let Some(id) = matched_id {
                            if let Some(tx) = self.streams.lock().unwrap().remove(&id) {
                                let _ = tx.send(true);
                            }
                            if let Some(t) = self.known_terminals.lock().unwrap().get_mut(&id) {
                                t.running = false;
                            }
                            self.emit_state();
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn emit_state(&self) {
        if !self.active.load(Ordering::SeqCst) {
            return;
        }
        let mut list: Vec<RemoteTerminal> = self
            .known_terminals
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        list.sort_by_key(|t| t.id);
        let _ = self.app.emit("daemon:state", list);
    }

    async fn request(&self, method: &str, payload: Option<Value>) -> Result<Value, String> {
        self.ensure_connected().await?;
        self.request_raw(method, payload).await
    }

    async fn request_raw(&self, method: &str, payload: Option<Value>) -> Result<Value, String> {
        let (writer, pending) = {
            let guard = self.conn.lock().unwrap();
            let c = guard
                .as_ref()
                .ok_or_else(|| "Not connected to Rex server".to_string())?;
            (c.writer.clone(), c.pending.clone())
        };

        let req_id = self.counter.fetch_add(1, Ordering::Relaxed).to_string();
        let mut body = json!({
            "type": "request",
            "id": req_id,
            "method": method,
        });
        if let Some(p) = payload {
            body["payload"] = p;
        }

        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(req_id.clone(), tx);

        if writer.send(Message::Text(body.to_string().into())).await.is_err() {
            pending.lock().unwrap().remove(&req_id);
            return Err("Failed writing to Rex control socket".into());
        }

        match tokio::time::timeout(Duration::from_secs(10), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Rex control response channel dropped".into()),
            Err(_) => {
                pending.lock().unwrap().remove(&req_id);
                Err(format!("Rex request timed out: {method}"))
            }
        }
    }

    async fn ensure_session_attached(&self, session_id: &str) -> Result<(), String> {
        let already = {
            let guard = self.conn.lock().unwrap();
            guard
                .as_ref()
                .map(|c| c.attached_sessions.lock().unwrap().contains(session_id))
                .unwrap_or(false)
        };
        if already {
            return Ok(());
        }
        let _ = self
            .request("session.attach", Some(json!({ "session_id": session_id })))
            .await?;
        if let Some(c) = self.conn.lock().unwrap().as_ref() {
            c.attached_sessions
                .lock()
                .unwrap()
                .insert(session_id.to_string());
        }
        Ok(())
    }

    async fn block_method(
        &self,
        session_id: &str,
        block_id: &str,
        method: &str,
        args: Value,
    ) -> Result<Value, String> {
        self.request(
            method,
            Some(json!({
                "session_id": session_id,
                "block_id": block_id,
                "args": args,
            })),
        )
        .await
    }

    async fn query_terminal_info(
        &self,
        id: u32,
        mapping: &RexBlockRef,
    ) -> Result<RemoteTerminal, String> {
        let proc_val = self
            .block_method(
                &mapping.session_id,
                &mapping.block_id,
                "com.superlogical.terminal.process",
                json!({}),
            )
            .await
            .unwrap_or_else(|_| json!({ "last_exit": null }));
        let (pid, running, agent) = detect_agent_from_process(&proc_val);

        let size_val = self
            .block_method(
                &mapping.session_id,
                &mapping.block_id,
                "com.superlogical.terminal.size",
                json!({}),
            )
            .await
            .unwrap_or_else(|_| json!({}));
        let cols = size_val
            .get("columns")
            .and_then(|v| v.as_u64())
            .unwrap_or(100) as u16;
        let rows = size_val
            .get("rows")
            .and_then(|v| v.as_u64())
            .unwrap_or(30) as u16;

        Ok(RemoteTerminal {
            id,
            pid,
            running,
            agent,
            generation: mapping.generation.clone(),
            cols,
            rows,
        })
    }

    pub async fn list(&self) -> Result<Vec<RemoteTerminal>, String> {
        let resp = self.request("session.list", None).await?;
        let sessions = resp
            .get("sessions")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut discovered: HashMap<u32, RexBlockRef> = HashMap::new();
        for sess in sessions {
            let Some(sid) = sess.get("session_id").and_then(|v| v.as_str()) else {
                continue;
            };
            let Ok(view) = self
                .request("session.view", Some(json!({ "session_id": sid })))
                .await
            else {
                continue;
            };
            let Some(windows) = view.get("windows").and_then(|v| v.as_array()) else {
                continue;
            };
            for win in windows {
                let win_tag = win
                    .get("label")
                    .and_then(|v| v.as_str())
                    .and_then(parse_ronin_tag);
                let Some(layers) = win.get("layers").and_then(|v| v.as_array()) else {
                    continue;
                };
                for layer in layers {
                    let Some(blocks) = layer.get("blocks").and_then(|v| v.as_array()) else {
                        continue;
                    };
                    for block in blocks {
                        let Some(bid) = block.get("block_id").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let creator = block
                            .get("creator_name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if creator != "com.superlogical.terminal" {
                            continue;
                        }
                        let block_tag = block
                            .get("label")
                            .and_then(|v| v.as_str())
                            .and_then(parse_ronin_tag)
                            .or(win_tag);
                        if let Some(lane_id) = block_tag {
                            discovered.insert(
                                lane_id,
                                RexBlockRef {
                                    session_id: sid.to_string(),
                                    block_id: bid.to_string(),
                                    generation: bid.to_string(),
                                },
                            );
                        }
                    }
                }
            }
        }

        {
            let mut maps = self.mappings.lock().unwrap();
            *maps = discovered.clone();
        }

        let mut list = Vec::new();
        for (lane_id, mapping) in &discovered {
            if let Ok(term) = self.query_terminal_info(*lane_id, mapping).await {
                list.push(term);
            }
        }
        list.sort_by_key(|t| t.id);

        {
            let mut known = self.known_terminals.lock().unwrap();
            known.clear();
            for t in &list {
                known.insert(t.id, t.clone());
            }
        }
        Ok(list)
    }

    pub async fn start(
        &self,
        value: StartTerminal,
        lane_name: Option<String>,
    ) -> Result<RemoteTerminal, String> {
        let id = value.id;

        // If a running Rex session for this lane already exists, reuse it.
        let existing = self.mappings.lock().unwrap().get(&id).cloned();
        if let Some(existing) = existing {
            if let Ok(info) = self.query_terminal_info(id, &existing).await {
                if info.running {
                    self.known_terminals.lock().unwrap().insert(id, info.clone());
                    return Ok(info);
                }
            }
            // Previous session exited; clean it up before starting fresh.
            let _ = self
                .request(
                    "session.destroy",
                    Some(json!({ "session_id": existing.session_id })),
                )
                .await;
            self.mappings.lock().unwrap().remove(&id);
        }

        let tag = format!("{RONIN_TAG_PREFIX}{id}");
        let session_label = lane_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("ronin-{id}"));

        let mut options = serde_json::Map::new();
        if !value.cwd.trim().is_empty() {
            options.insert("cwd".into(), json!(value.cwd));
        }
        if !value.shell.trim().is_empty() {
            options.insert("shell".into(), json!(value.shell));
        }

        let create_payload = json!({
            "label": session_label,
            "initial_windows": [
                {
                    "window_label": session_label,
                    "layout": {
                        "block": {
                            "flavor": "com.superlogical.terminal.shell",
                            "label": tag,
                            "options": Value::Object(options),
                        }
                    }
                }
            ]
        });

        let created = self.request("session.create", Some(create_payload)).await?;
        let session_id = created
            .get("session_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Rex session.create returned no session_id".to_string())?
            .to_string();
        let block_id = created
            .get("initial_windows")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|w| w.get("block_ids"))
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Rex session.create returned no block_id".to_string())?
            .to_string();

        self.ensure_session_attached(&session_id).await?;

        if let (Some(cols), Some(rows)) = (value.cols, value.rows) {
            let _ = self
                .block_method(
                    &session_id,
                    &block_id,
                    "com.superlogical.terminal.resize",
                    json!({ "columns": cols.max(2), "rows": rows.max(2) }),
                )
                .await;
        }

        let mapping = RexBlockRef {
            session_id,
            block_id: block_id.clone(),
            generation: block_id,
        };
        self.mappings.lock().unwrap().insert(id, mapping.clone());

        let info = self.query_terminal_info(id, &mapping).await?;
        self.known_terminals.lock().unwrap().insert(id, info.clone());
        self.emit_state();
        Ok(info)
    }

    pub async fn attach(&self, id: u32) -> Result<TerminalSnapshot, String> {
        let existing_mapping = self.mappings.lock().unwrap().get(&id).cloned();
        let mapping = match existing_mapping {
            Some(m) => m,
            None => {
                let _ = self.list().await?;
                let refreshed = self.mappings.lock().unwrap().get(&id).cloned();
                refreshed.ok_or_else(|| format!("No Rex session found for lane {id}"))?
            }
        };

        self.ensure_session_attached(&mapping.session_id).await?;

        // Cancel any previous data stream for this lane so Rex doesn't reject with 0x02.
        if let Some(old_tx) = self.streams.lock().unwrap().remove(&id) {
            let _ = old_tx.send(true);
        }

        // Capture current screen + scrollback as VT escape sequences for xterm.js.
        let fmt_val = self
            .block_method(
                &mapping.session_id,
                &mapping.block_id,
                "com.superlogical.terminal.format",
                json!({
                    "format": "vt",
                    "extra_cursor": true,
                    "extra_modes": true,
                    "extra_style": true,
                    "extra_scrolling_region": true,
                    "max_bytes": 524288,
                }),
            )
            .await
            .unwrap_or_else(|_| json!({ "content": "" }));
        let vt_data = fmt_val
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let info = self.query_terminal_info(id, &mapping).await?;
        self.known_terminals.lock().unwrap().insert(id, info.clone());

        // Request a one-time data connection ticket and spawn the live stream reader.
        let ticket_val = self
            .request(
                "data.connect",
                Some(json!({
                    "session_id": mapping.session_id,
                    "block_id": mapping.block_id,
                    "data_ref_id": "terminal",
                    "subprotocol": "rex.data.terminal.v1",
                })),
            )
            .await?;
        let ticket_str = ticket_val
            .get("ticket")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Rex data.connect returned no ticket".to_string())?;
        let ticket_bytes = URL_SAFE_NO_PAD
            .decode(ticket_str)
            .map_err(|e| format!("Invalid Rex data ticket: {e}"))?;
        if ticket_bytes.len() != 16 {
            return Err(format!(
                "Unexpected Rex data ticket length: {}",
                ticket_bytes.len()
            ));
        }

        let (stop_tx, stop_rx) = watch::channel(false);
        self.streams.lock().unwrap().insert(id, stop_tx);

        #[cfg(unix)]
        {
            let client = self.clone();
            let generation = mapping.generation.clone();
            tokio::spawn(async move {
                client
                    .run_data_stream(id, generation, ticket_bytes, stop_rx)
                    .await;
            });
        }

        Ok(TerminalSnapshot {
            id: info.id,
            pid: info.pid,
            running: info.running,
            agent: info.agent,
            generation: info.generation,
            cols: info.cols,
            rows: info.rows,
            seq: 0,
            data: vt_data,
        })
    }

    #[cfg(unix)]
    async fn run_data_stream(
        &self,
        id: u32,
        generation: String,
        ticket_bytes: Vec<u8>,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        let Ok(mut ws) = Self::connect_ws("/api/data", "rex.data.terminal.v1").await else {
            return;
        };

        // Send 17-byte HELLO: 0x01 + 16 ticket bytes.
        let mut hello = Vec::with_capacity(17);
        hello.push(0x01);
        hello.extend_from_slice(&ticket_bytes);
        if ws.send(Message::Binary(hello.into())).await.is_err() {
            return;
        }

        // Wait for 32-byte WELCOME (0x81) or 2-byte REJECT (0x82).
        let welcome = match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
            Ok(Some(Ok(Message::Binary(b)))) => b,
            _ => return,
        };
        if welcome.len() < 32 || welcome[0] != 0x81 {
            return;
        }
        let mut nonce_bytes = [0u8; 8];
        nonce_bytes.copy_from_slice(&welcome[24..32]);
        let channel_nonce = u64::from_le_bytes(nonce_bytes);

        let mut parser = RexStreamParser::new(channel_nonce);
        let mut seq: u64 = 0;

        loop {
            tokio::select! {
                changed = stop_rx.changed() => {
                    if changed.is_err() || *stop_rx.borrow() {
                        let _ = ws.close(None).await;
                        break;
                    }
                }
                msg = ws.next() => {
                    let Some(Ok(frame)) = msg else {
                        break;
                    };
                    match frame {
                        Message::Binary(data) => {
                            for ev in parser.push(&data) {
                                match ev {
                                    RexStreamEvent::Output(text) => {
                                        if !self.active.load(Ordering::SeqCst) {
                                            continue;
                                        }
                                        seq = seq.saturating_add(1);
                                        let _ = self.app.emit(
                                            "daemon:output",
                                            OutputPayload {
                                                id,
                                                generation: generation.clone(),
                                                seq,
                                                data: text,
                                            },
                                        );
                                    }
                                    RexStreamEvent::Resize { cols, rows } => {
                                        if let Some(t) = self.known_terminals.lock().unwrap().get_mut(&id) {
                                            t.cols = cols;
                                            t.rows = rows;
                                        }
                                    }
                                    RexStreamEvent::ChildExited { .. } => {
                                        if let Some(t) = self.known_terminals.lock().unwrap().get_mut(&id) {
                                            t.running = false;
                                        }
                                        self.emit_state();
                                    }
                                }
                            }
                        }
                        Message::Ping(p) => {
                            let _ = ws.send(Message::Pong(p)).await;
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            }
        }
    }

    pub async fn detach(&self, id: u32) -> Result<(), String> {
        if let Some(tx) = self.streams.lock().unwrap().remove(&id) {
            let _ = tx.send(true);
        }
        Ok(())
    }

    pub async fn write(&self, id: u32, data: String) -> Result<(), String> {
        let mapping = self
            .mappings
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("No Rex session for lane {id}"))?;

        // Serialize writes per lane so rapid typing stays in exact order.
        let lock = {
            let mut locks = self.write_locks.lock().unwrap();
            locks
                .entry(id)
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;

        self.block_method(
            &mapping.session_id,
            &mapping.block_id,
            "com.superlogical.terminal.write",
            json!({ "data": data }),
        )
        .await?;
        Ok(())
    }

    pub async fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let Some(mapping) = self.mappings.lock().unwrap().get(&id).cloned() else {
            return Ok(());
        };
        self.ensure_session_attached(&mapping.session_id).await?;
        // Claim ownership when Ronin explicitly resizes so the PTY updates immediately.
        let _ = self
            .request(
                "session.own_block",
                Some(json!({
                    "session_id": mapping.session_id,
                    "block_ids": [mapping.block_id],
                })),
            )
            .await;
        self.block_method(
            &mapping.session_id,
            &mapping.block_id,
            "com.superlogical.terminal.resize",
            json!({ "columns": cols.max(2), "rows": rows.max(2) }),
        )
        .await?;
        if let Some(t) = self.known_terminals.lock().unwrap().get_mut(&id) {
            t.cols = cols;
            t.rows = rows;
        }
        Ok(())
    }

    pub async fn kill(&self, id: u32) -> Result<(), String> {
        if let Some(tx) = self.streams.lock().unwrap().remove(&id) {
            let _ = tx.send(true);
        }
        let mapping = self.mappings.lock().unwrap().remove(&id);
        self.known_terminals.lock().unwrap().remove(&id);
        if let Some(m) = mapping {
            let _ = self
                .request("session.destroy", Some(json!({ "session_id": m.session_id })))
                .await;
        }
        self.emit_state();
        Ok(())
    }

    pub async fn stop_all(&self) -> Result<(), String> {
        let mappings: Vec<(u32, RexBlockRef)> = {
            let mut guard = self.mappings.lock().unwrap();
            guard.drain().collect()
        };
        for (id, m) in mappings {
            if let Some(tx) = self.streams.lock().unwrap().remove(&id) {
                let _ = tx.send(true);
            }
            self.known_terminals.lock().unwrap().remove(&id);
            let _ = self
                .request("session.destroy", Some(json!({ "session_id": m.session_id })))
                .await;
        }
        self.emit_state();
        Ok(())
    }

    pub async fn reconnect(&self) -> Result<(), String> {
        self.disconnect_local();
        self.ensure_connected().await?;
        let _ = self.list().await?;
        self.emit_state();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ronin_lane_tags() {
        assert_eq!(parse_ronin_tag("ronin:1"), Some(1));
        assert_eq!(parse_ronin_tag("ronin:42"), Some(42));
        assert_eq!(parse_ronin_tag("  ronin:7 "), Some(7));
        assert_eq!(parse_ronin_tag("work"), None);
        assert_eq!(parse_ronin_tag("ronin:abc"), None);
    }

    #[test]
    fn stream_parser_skips_ghostsnp_and_strips_rex_apc() {
        let mut p = RexStreamParser::new(12345);
        // Binary GHOSTSNP prefix + initial resize APC + live output + split APC + child_exited.
        let mut chunk1 = b"GHOSTSNP\x00\x01\xffbinary-snapshot-bytes".to_vec();
        chunk1.extend_from_slice(b"\x1b_rex1;12345;{\"type\":\"resize\",\"cols\":120,\"rows\":40}\x1b\\");
        chunk1.extend_from_slice(b"hello \x1b[32mworld\x1b[0m\x1b_rex1;12");

        let ev1 = p.push(&chunk1);
        assert_eq!(
            ev1,
            vec![
                RexStreamEvent::Resize {
                    cols: 120,
                    rows: 40
                },
                RexStreamEvent::Output("hello \x1b[32mworld\x1b[0m".into()),
            ]
        );

        let chunk2 = b"345;{\"type\":\"child_exited\",\"exit_code\":0}\x1b\\done";
        let ev2 = p.push(chunk2);
        assert_eq!(
            ev2,
            vec![
                RexStreamEvent::ChildExited { exit_code: 0 },
                RexStreamEvent::Output("done".into()),
            ]
        );
    }

    #[test]
    fn stream_parser_ignores_foreign_nonce_apc() {
        let mut p = RexStreamParser::new(99);
        let input = b"GHOSTSNP\x1b_rex1;99;{\"type\":\"resize\",\"cols\":80,\"rows\":24}\x1b\\before\x1b_rex1;777;{\"type\":\"child_exited\",\"exit_code\":1}\x1b\\after";
        let evs = p.push(input);
        assert_eq!(
            evs,
            vec![
                RexStreamEvent::Resize { cols: 80, rows: 24 },
                RexStreamEvent::Output(
                    "before\x1b_rex1;777;{\"type\":\"child_exited\",\"exit_code\":1}\x1b\\after"
                        .into()
                ),
            ]
        );
    }

    #[test]
    fn stream_parser_preserves_split_utf8() {
        let mut p = RexStreamParser::new(5);
        let init = b"GHOSTSNP\x1b_rex1;5;{\"type\":\"resize\",\"cols\":80,\"rows\":24}\x1b\\";
        let _ = p.push(init);

        // "浪" is 3 UTF-8 bytes: E6 B5 AA
        let ev1 = p.push(&[0xE6, 0xB5]);
        assert!(ev1.is_empty());
        let ev2 = p.push(&[0xAA, b'!']);
        assert_eq!(ev2, vec![RexStreamEvent::Output("浪!".into())]);
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires a running local Rex server"]
    async fn live_rex_protocol_roundtrip() {
        let mut ctrl = RexClient::connect_ws("/api/control", "rex.control.v1")
            .await
            .expect("connect control");
        let hello = json!({
            "type": "hello",
            "api_revision": REX_API_REVISION,
            "api_min_revision": 0,
            "client": { "kind": "cli", "platform": "linux", "name": "ronin-test", "version": "1.1.3" }
        });
        ctrl.send(Message::Text(hello.to_string().into())).await.unwrap();
        let welcome_msg = ctrl.next().await.unwrap().unwrap();
        let welcome: Value = serde_json::from_str(&welcome_msg.into_text().unwrap()).unwrap();
        assert_eq!(welcome["type"], "welcome");

        // Helper to send one request and read until its matching response.
        async fn rpc(
            ws: &mut tokio_tungstenite::WebSocketStream<UnixStream>,
            id: &str,
            method: &str,
            payload: Value,
        ) -> Value {
            let req = json!({ "type": "request", "id": id, "method": method, "payload": payload });
            ws.send(Message::Text(req.to_string().into())).await.unwrap();
            loop {
                let msg = ws.next().await.unwrap().unwrap();
                if let Message::Text(t) = msg {
                    let v: Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == "response" && v["id"] == id {
                        assert!(v.get("error").is_none(), "RPC {method} error: {v}");
                        return v["payload"].clone();
                    }
                }
            }
        }

        let created = rpc(
            &mut ctrl,
            "1",
            "session.create",
            json!({
                "label": "ronin-smoke-test",
                "initial_windows": [{
                    "window_label": "ronin:9999",
                    "layout": {
                        "block": {
                            "flavor": "com.superlogical.terminal.shell",
                            "label": "ronin:9999",
                            "options": { "cwd": "/tmp" }
                        }
                    }
                }]
            }),
        )
        .await;
        let sid = created["session_id"].as_str().unwrap().to_string();
        let bid = created["initial_windows"][0]["block_ids"][0]
            .as_str()
            .unwrap()
            .to_string();

        let _ = rpc(&mut ctrl, "2", "session.attach", json!({ "session_id": sid })).await;
        let ticket_res = rpc(
            &mut ctrl,
            "3",
            "data.connect",
            json!({
                "session_id": sid,
                "block_id": bid,
                "data_ref_id": "terminal",
                "subprotocol": "rex.data.terminal.v1"
            }),
        )
        .await;
        let ticket_bytes = URL_SAFE_NO_PAD
            .decode(ticket_res["ticket"].as_str().unwrap())
            .unwrap();
        assert_eq!(ticket_bytes.len(), 16);

        let mut data_ws = RexClient::connect_ws("/api/data", "rex.data.terminal.v1")
            .await
            .expect("connect data");
        let mut dhello = vec![0x01];
        dhello.extend_from_slice(&ticket_bytes);
        data_ws.send(Message::Binary(dhello.into())).await.unwrap();
        let dwelcome = match data_ws.next().await.unwrap().unwrap() {
            Message::Binary(b) => b,
            other => panic!("expected binary welcome, got {other:?}"),
        };
        assert_eq!(dwelcome.len(), 32);
        assert_eq!(dwelcome[0], 0x81);
        let nonce = u64::from_le_bytes(dwelcome[24..32].try_into().unwrap());
        let mut parser = RexStreamParser::new(nonce);

        // Type a unique marker into the live terminal and verify it streams back cleanly!
        let _ = rpc(
            &mut ctrl,
            "4",
            "com.superlogical.terminal.write",
            json!({
                "session_id": sid,
                "block_id": bid,
                "args": { "data": "echo RONIN_REX_OK_12345\n" }
            }),
        )
        .await;

        let mut collected = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(Ok(Message::Binary(b)))) =
                tokio::time::timeout(Duration::from_millis(500), data_ws.next()).await
            {
                for ev in parser.push(&b) {
                    if let RexStreamEvent::Output(text) = ev {
                        collected.push_str(&text);
                    }
                }
                if collected.contains("RONIN_REX_OK_12345") {
                    break;
                }
            }
        }

        // Clean up the test session before asserting.
        let _ = data_ws.close(None).await;
        let _ = rpc(&mut ctrl, "5", "session.destroy", json!({ "session_id": sid })).await;

        assert!(
            collected.contains("RONIN_REX_OK_12345"),
            "did not see marker in live Rex stream; got: {collected:?}"
        );
    }
}
