use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookStatus {
    pub agent: String,
    pub tool: String,
    pub state: String,
    #[serde(default)]
    pub event: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub pid_start: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub updated_at: f64,
    #[serde(default)]
    pub state_since: f64,
}

pub fn status_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        DIR.get_or_init(|| {
            std::process::Command::new("/usr/bin/getconf")
                .arg("DARWIN_USER_TEMP_DIR")
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
                .filter(|dir| dir.is_absolute())
                .unwrap_or_else(std::env::temp_dir)
                .join("ronin-agent-status")
        })
        .clone()
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("ronin-agent-status");
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        PathBuf::from("/tmp/ronin-agent-status")
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    std::env::temp_dir().join("ronin-agent-status")
}

/// No arbitrary paths or commands cross the webview boundary. Empty selection
/// inspects configuration only. Trust decisions stay in the client.
pub fn configure_hooks(tool: Option<String>) -> Result<serde_json::Value, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    if !cfg!(any(target_os = "linux", target_os = "macos")) {
        return Err("Live hook setup supports macOS and Linux.".into());
    }
    let tool = tool.as_deref().unwrap_or("");
    if !matches!(tool, "" | "codex" | "agy" | "claude") {
        return Err("Unknown hook client".into());
    }
    let python = if cfg!(target_os = "macos") {
        "/usr/bin/python3"
    } else {
        "python3"
    };
    let mut child = Command::new(python)
        .args([
            "-I",
            "-c",
            include_str!("../../scripts/install-agent-hooks.py"),
            tool,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Python 3.8+ is required: {e}"))?;
    let sent = child
        .stdin
        .take()
        .unwrap()
        .write_all(include_bytes!("../../scripts/agent-status"));
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr)
            .lines()
            .last()
            .unwrap_or("Check Python 3.8+")
            .into());
    }
    sent.map_err(|e| e.to_string())?;
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

pub fn ledger_hook_toggle_path() -> PathBuf {
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("ronin").join("ledger-status-hook")
}

pub fn get_ledger_hook_enabled() -> bool {
    match fs::read_to_string(ledger_hook_toggle_path()) {
        Ok(raw) => !matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no" | "disabled"
        ),
        Err(_) => true,
    }
}

pub fn set_ledger_hook_enabled(enabled: bool) -> Result<bool, String> {
    let path = ledger_hook_toggle_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {e}"))?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let content = if enabled { "on\n" } else { "off\n" };
    fs::write(&tmp, content).map_err(|e| format!("Failed to write toggle file: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("Failed to save toggle file: {e}"))?;
    Ok(enabled)
}

#[cfg(target_os = "linux")]
fn read_proc_start_ticks(pid: u32) -> Option<String> {
    let raw = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rparen = raw.rfind(')')?;
    let rest = raw.get(rparen + 2..)?;
    rest.split_whitespace().nth(19).map(str::to_string)
}

fn is_pid_alive(pid: u32, expected_start: &str) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        match read_proc_start_ticks(pid) {
            Some(actual) => expected_start.is_empty() || actual == expected_start,
            None => false,
        }
    }
    #[cfg(target_os = "macos")]
    if !expected_start.is_empty() {
        return std::process::Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "lstart="])
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .output()
            .is_ok_and(|out| {
                out.status.success()
                    && String::from_utf8_lossy(&out.stdout).trim() == expected_start
            });
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let _ = expected_start;
        // SAFETY: signal 0 only checks process existence.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, expected_start);
        true
    }
}

pub fn read_agent_statuses_from(dir: &std::path::Path) -> Vec<AgentHookStatus> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut statuses = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') || !name.ends_with(".json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(rec) = serde_json::from_str::<AgentHookStatus>(&raw) else {
            continue;
        };
        if !is_pid_alive(rec.pid, &rec.pid_start) {
            continue;
        }
        statuses.push(rec);
    }
    statuses.sort_by_key(|a| a.agent.to_lowercase());
    statuses
}

pub fn read_agent_statuses() -> Vec<AgentHookStatus> {
    read_agent_statuses_from(&status_dir())
}

pub fn watch_agent_statuses(app: AppHandle) -> Option<RecommendedWatcher> {
    let dir = status_dir();
    let _ = fs::create_dir_all(&dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }

    let (tx, rx) = mpsc::channel::<()>();
    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if let Ok(ev) = res {
                let touches_json = ev.paths.iter().any(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| !n.starts_with('.') && n.ends_with(".json"))
                        .unwrap_or(false)
                });
                if touches_json {
                    let _ = tx.send(());
                }
            }
        },
        Config::default(),
    )
    .ok()?;

    if watcher.watch(&dir, RecursiveMode::NonRecursive).is_err() {
        return None;
    }

    // Debounce rapid hook bursts (e.g. PreToolUse/PostToolUse) on a quiet background thread.
    std::thread::spawn(move || {
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        while rx.recv().is_ok() {
            // Drain coalesced notifications for 60ms.
            let deadline = Instant::now() + Duration::from_millis(60);
            loop {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() || rx.recv_timeout(rem).is_err() {
                    break;
                }
            }
            if last_emit.elapsed() < Duration::from_millis(50) {
                std::thread::sleep(Duration::from_millis(50));
            }
            let list = read_agent_statuses();
            let _ = app.emit("agent:status", list);
            last_emit = Instant::now();
        }
    });

    Some(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn bundled_install_is_idempotent_and_hook_reaches_reader() {
        use std::process::Command;
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let python = if cfg!(target_os = "macos") {
            "/usr/bin/python3"
        } else {
            "python3"
        };
        let config = home.join(".codex/hooks.json");
        for _ in 0..2 {
            let result = Command::new(python)
                .args([
                    "-I",
                    "-c",
                    include_str!("../../scripts/install-agent-hooks.py"),
                    "codex",
                ])
                .env("HOME", &home)
                .env_remove("CODEX_HOME")
                .stdin(
                    std::fs::File::open(concat!(
                        env!("CARGO_MANIFEST_DIR"),
                        "/../scripts/agent-status"
                    ))
                    .unwrap(),
                )
                .output()
                .unwrap();
            assert!(result.status.success(), "{:?}", result.stderr);
            let response: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
            assert_eq!(response["codex"], "installed");
        }
        let hooks: serde_json::Value = serde_json::from_slice(&fs::read(config).unwrap()).unwrap();
        let agent = uuid::Uuid::new_v4().to_string();
        for (event, state) in [
            ("UserPromptSubmit", Some("working")),
            ("PermissionRequest", Some("waiting")),
            ("Stop", Some("done")),
            ("SessionEnd", None),
        ] {
            let groups = hooks["hooks"][event].as_array().unwrap();
            assert_eq!(groups.len(), 1);
            let command = groups[0]["hooks"][0]["command"].as_str().unwrap();
            let result = Command::new("/bin/sh")
                .args(["-c", &format!("exec {command}")])
                .env("HOME", &home)
                .env("ORRERY_AGENT", &agent)
                .output()
                .unwrap();
            assert!(result.status.success());
            let statuses = read_agent_statuses();
            let rec = statuses.iter().find(|r| r.agent == agent);
            assert_eq!(rec.map(|r| r.state.as_str()), state);
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn reads_live_status_and_skips_dead_pid() {
        let dir = std::env::temp_dir().join(format!("ronin-status-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let my_pid = std::process::id();
        let live_json = serde_json::json!({
            "agent": "Vega",
            "tool": "codex",
            "state": "working",
            "event": "PreToolUse",
            "detail": "Bash",
            "pid": my_pid,
            "pidStart": "",
            "cwd": "/tmp/agent-Vega",
            "updatedAt": 1000.0,
            "stateSince": 990.0
        });
        let dead_json = serde_json::json!({
            "agent": "Ghost",
            "tool": "codex",
            "state": "working",
            "pid": 99999999,
            "pidStart": "1",
            "cwd": "/tmp/agent-Ghost",
            "updatedAt": 1000.0,
            "stateSince": 990.0
        });
        fs::write(dir.join("vega.json"), live_json.to_string()).unwrap();
        fs::write(dir.join("ghost.json"), dead_json.to_string()).unwrap();
        fs::write(dir.join(".ledger-last.json"), "{}").unwrap();

        let list = read_agent_statuses_from(&dir);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].agent, "Vega");
        assert_eq!(list[0].state, "working");
        assert_eq!(list[0].detail, "Bash");

        let _ = fs::remove_dir_all(&dir);
    }
}
